import type { StartupAPIEnv } from '../StartupAPIEnv';

import { CookieManager } from '../CookieManager';
import { DEFAULT_SESSION_TTL_MS } from '../schemas/config';
import { personalAccountName } from '../schemas/account';
import { CLEAR_BACKUP_SESSION_COOKIE, endSessions, getUserFromSession, sessionSetCookie, sessionsInCookies } from '../handlers/utils';
import { sha256Hex } from '../crypto/keys';
import { clearFlowCookie } from './flowCookie';
import { refreshEntitlements } from '../entitlements/service';
import { REGISTRATION_CLOSED, renderAuthError } from './errorPage';
import { fetchAvatar, processAvatar } from '../images/avatar';
import { keepsTokens } from './tokenPolicy';
import { sameOriginReturnUrl } from '../returnUrl';
import { BodyTooLargeError, readTextLimited } from '../limitedBody';
import { computeRedirectBase, createProviders } from './providers';
import type { ProviderConfigs } from './providers';
import type { AuthContext, ExchangeResult, OAuthProvider } from './OAuthProvider';

/** Build the per-request auth context shared by the auth router and provider auxiliary routes. */
function createAuthContext(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
  sessionTtlMs: number,
  params: URLSearchParams = new URLSearchParams(),
  sessionBinding: string | null = null,
  viewerName: string | null = null,
): AuthContext {
  const origin = env.AUTH_ORIGIN && env.AUTH_ORIGIN !== '' ? env.AUTH_ORIGIN : url.origin;
  // Standardize redirectBase; authPath is its path, used for internal route matching.
  const redirectBase = computeRedirectBase(env, origin, usersPath);
  const authPath = new URL(redirectBase).pathname;
  return { request, env, url, redirectBase, authPath, usersPath, origin, cookieManager, sessionTtlMs, params, sessionBinding, viewerName };
}

/** The largest flow-start form we read: it holds only a return_url and an atproto handle. */
const MAX_START_FORM_BYTES = 8 * 1024;

/** The parameters of a flow start: the POSTed form's fields over the query string's. */
async function readStartParams(request: Request, url: URL): Promise<URLSearchParams | Response> {
  const params = new URLSearchParams(url.search);
  if (request.method !== 'POST') return params;
  const type = (request.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') return new Response('Unsupported Media Type', { status: 415 });
  const declared = Number(request.headers.get('Content-Length') ?? '0');
  if (declared > MAX_START_FORM_BYTES) return new Response('Payload Too Large', { status: 413 });
  let body: string;
  try {
    body = await readTextLimited(request, MAX_START_FORM_BYTES);
  } catch (e) {
    if (e instanceof BodyTooLargeError) return new Response('Payload Too Large', { status: 413 });
    throw e;
  }
  for (const [key, value] of new URLSearchParams(body)) params.set(key, value);
  return params;
}

/** A login whose credential changed (removed, or linked to another user) while it was in flight. */
function loginChangedError(): Error & { status?: number } {
  const err = new Error('This login method changed while you were logging in. Please try again.') as Error & { status?: number };
  err.status = 409;
  return err;
}

/** A login that would create a user while `registrationClosed` is on. */
class RegistrationClosedError extends Error {
  status = 403;
  constructor() {
    super('Sign-ups are closed');
  }
}

/**
 * What a flow records about the session it was started in: a hash of the session id, or null when the
 * browser isn't logged in. The callback must see the same value, so a flow can't be finished in another
 * session (a flow cookie planted in a victim's browser, or one the victim had left from before).
 */
async function sessionBindingOf(user: { sessionId?: string } | null): Promise<string | null> {
  return user?.sessionId ? sha256Hex(`login-flow:${user.sessionId}`) : null;
}

/**
 * Provider-specific auxiliary routes that are not part of the start/callback flow and may live outside
 * `usersPath` — e.g. the atproto client-metadata document at the conventional `/oauth-client-metadata.json`.
 * Returns null when no active provider claims the request.
 */
export async function handleProviderExtraRoutes(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
  providerConfigs: ProviderConfigs = {},
  sessionTtlMs: number = DEFAULT_SESSION_TTL_MS,
): Promise<Response | null> {
  const ctx = createAuthContext(request, env, url, usersPath, cookieManager, sessionTtlMs);
  for (const provider of createProviders(env, ctx.redirectBase, providerConfigs)) {
    const res = await provider.handleExtraRoute(ctx);
    if (res) return res;
  }
  return null;
}

export async function handleAuth(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
  providerConfigs: ProviderConfigs = {},
  sessionTtlMs: number = DEFAULT_SESSION_TTL_MS,
  registrationClosed = false,
): Promise<Response> {
  const path = url.pathname;
  const baseCtx = createAuthContext(request, env, url, usersPath, cookieManager, sessionTtlMs);
  const { authPath } = baseCtx;

  // Instantiate active providers
  const activeProviders = createProviders(env, baseCtx.redirectBase, providerConfigs);

  // Handle Auth Start. Only a POST starts a login or a link: it comes from one of our own pages, since
  // the cross-origin check refuses a POST sent by any other site (including sibling subdomains). A GET
  // never starts a flow, so a link or a redirect from elsewhere can't start one in a visitor's browser.
  for (const provider of activeProviders) {
    if (provider.isMatch(path, authPath)) {
      const params = await readStartParams(request, url);
      if (params instanceof Response) return params;
      const current = await getUserFromSession(request, env, cookieManager);
      const viewerName: string | null = current ? String(current.profile?.name ?? '') : null;
      if (request.method === 'GET' || request.method === 'HEAD') {
        const ctx = createAuthContext(request, env, url, usersPath, cookieManager, sessionTtlMs, params, null, viewerName);
        const page = provider.renderStartPage(ctx);
        if (page) return page;
        // Plain providers have no start page. Logged in: the profile page, whose buttons link another
        // login method (no login happens, so return_url doesn't apply). Logged out: the login page,
        // which returns to return_url after the login.
        const noStore = { 'Cache-Control': 'private, no-store' };
        if (current) {
          return new Response(null, { status: 303, headers: { Location: `${usersPath}profile`, ...noStore } });
        }
        const login = new URL(usersPath, url);
        const returnUrl = params.get('return_url');
        if (returnUrl) login.searchParams.set('return_url', returnUrl);
        return new Response(null, { status: 303, headers: { Location: login.pathname + login.search, ...noStore } });
      }
      if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD, POST' } });
      }
      try {
        const ctx = createAuthContext(
          request,
          env,
          url,
          usersPath,
          cookieManager,
          sessionTtlMs,
          params,
          await sessionBindingOf(current),
          viewerName,
        );
        return await provider.authorize(ctx);
      } catch (e) {
        return renderAuthError(e instanceof Error ? e.message : String(e), 500, usersPath);
      }
    }
  }

  // Handle Auth Callback
  for (const provider of activeProviders) {
    if (provider.isCallback(path, authPath)) {
      console.log(`[Auth] Callback received for ${provider.name}`);
      try {
        const result = await provider.exchange(baseCtx);
        return await finishLogin(provider, result, baseCtx, keepsTokens(provider, providerConfigs), registrationClosed);
      } catch (e) {
        const status = (e as { status?: number })?.status ?? 500;
        const page =
          e instanceof RegistrationClosedError
            ? renderAuthError('', status, usersPath, REGISTRATION_CLOSED)
            : renderAuthError(e instanceof Error ? e.message : String(e), status, usersPath);
        // A failed callback ends the flow: its state must not be tried again.
        const headers = new Headers(page.headers);
        headers.append('Set-Cookie', clearFlowCookie(provider.flowCookieName()));
        return new Response(page.body, { status: page.status, headers });
      }
    }
  }

  return new Response('Auth route not found', { status: 404 });
}

/**
 * Shared post-exchange login finalization, provider-agnostic: resolve or create the user, link the
 * credential, fetch login-time entitlements, ensure a personal account exists, mint a session and set
 * the session cookie. `result.setCookies` lets a provider emit additional cookies (e.g. clearing
 * transient flow state).
 */
async function finishLogin(
  provider: OAuthProvider,
  result: ExchangeResult,
  ctx: AuthContext,
  keepTokens: boolean,
  registrationClosed = false,
): Promise<Response> {
  const { env, request, usersPath, origin, cookieManager, sessionTtlMs } = ctx;
  const { token, profile, returnUrl } = result;

  const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));

  // 0. The flow must finish in the session it was started in. Its start was a POST from our own page
  // (see handleAuth), so that session asked for this login or link. A flow cookie that came from
  // anywhere else (planted in this browser, or left from before a login or logout) is refused.
  const current = await getUserFromSession(request, env, cookieManager);
  if ((await sessionBindingOf(current)) !== result.startedBy) {
    const err = new Error('You logged in or out while this login was in progress. Please try again.') as Error & { status?: number };
    err.status = 400;
    throw err;
  }

  // 1. Try to resolve existing user by credential
  const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider.name));
  const resolveData = await credentialStub.get(profile.id);

  let userIdStr: string | null = null;

  if (resolveData) {
    // The credential's user must still exist; otherwise the credential is a leftover of a deleted user
    // and this login starts a new one (putIfOwner below takes the row over). `exists` asks for what
    // only a real user has: an empty profile row proves nothing, since a wiped object gets one again.
    const existingStub = env.USER.get(env.USER.idFromString(resolveData.user_id));
    if (await existingStub.exists()) userIdStr = resolveData.user_id;
  } else {
    // 2. A credential we haven't seen: link it to the user who is logged in on this browser, if any.
    // That session started this flow (checked above), and the session is valid (not merely a cookie
    // that decrypts), so a stolen cookie from a session that was logged out or expired can't be used.
    if (current?.impersonator) {
      const err = new Error('Stop impersonating before linking another login method.') as Error & { status?: number };
      err.status = 400;
      throw err;
    }
    if (current) userIdStr = current.id;
  }

  const isNewUser = !userIdStr;
  // Sign-up is closed: an identity that belongs to nobody creates nobody. Decided before anything is
  // written or fetched for it (no user, no credential row, no avatar copy, no account, no session).
  // Linking is not sign-up: an unknown identity in a logged-in session was given that user above.
  if (isNewUser && registrationClosed) throw new RegistrationClosedError();
  const id = userIdStr ? env.USER.idFromString(userIdStr) : env.USER.newUniqueId();
  const userStub = env.USER.get(id);
  userIdStr = id.toString();

  // Fetch and Store Avatar (Only for new users)
  const providerPicture = profile.picture;
  // The provider's picture URL is used once, here, to copy the image, and is never kept: not in the
  // profile and not with the credential. For atproto it points at a server the user chose, so a
  // stored URL would make every browser that later shows it (an admin's, a teammate's) call that
  // server. Whether a user has an avatar is what the image store says, and its URL is built from the
  // user's id where it is shown.
  delete profile.picture;
  if (isNewUser && providerPicture) {
    try {
      // The picture's bytes come from the provider (for atproto, the user's own PDS), so they go
      // through the same checks and conversion as an upload; the provider's Content-Type is ignored.
      const source = await fetchAvatar(providerPicture);
      if (source) {
        const avatar = await processAvatar(env, source);
        await userStub.storeImage('avatar', avatar.bytes, avatar.contentType);
      }
    } catch (e) {
      console.error('Failed to fetch avatar', e instanceof Error ? e.message : String(e));
    }
  }

  // Register credential in provider-specific CredentialDO. Tokens are stored (encrypted) only when
  // something will use them (see keepsTokens); otherwise they were only needed to read the profile.
  // Written only if the credential still has the owner read in step 1: a login method removed while
  // this login was in flight isn't brought back, and one linked by a concurrent flow isn't taken over.
  const expectedOwner = resolveData ? String(resolveData.user_id) : null;
  const written = await credentialStub.putIfOwner(
    {
      user_id: userIdStr,
      subject_id: profile.id,
      access_token: keepTokens ? token.access_token : null,
      refresh_token: keepTokens ? token.refresh_token : null,
      dpop_key: keepTokens ? token.dpop_key : null,
      expires_at: keepTokens && token.expires_in ? Date.now() + token.expires_in * 1000 : undefined,
      scope: token.scope,
      profile_data: profile,
    },
    expectedOwner,
  );
  if (!written.success) throw loginChangedError();

  // Register credential mapping in UserDO
  await userStub.addCredential(provider.name, profile.id);

  // Login-time entitlement fetch: providers that support entitlements (e.g. Patreon) get an
  // initial entitlement snapshot now, so gating works even when no freshness mechanism is
  // configured. Best-effort — never block or fail login on an entitlement error.
  if (provider.supportsEntitlements()) {
    try {
      await refreshEntitlements(
        env,
        provider,
        {
          subject_id: profile.id,
          user_id: userIdStr,
          access_token: token.access_token,
          refresh_token: token.refresh_token,
          expires_at: token.expires_in ? Date.now() + token.expires_in * 1000 : undefined,
          scope: typeof token.scope === 'string' ? token.scope : undefined,
          profile_data: profile,
        },
        'oauth',
      );
    } catch (e) {
      console.error('[auth] Login-time entitlement fetch failed', e);
    }
  }

  // Register User in SystemDO index (Only for new users)
  if (isNewUser) {
    await userStub.updateProfile(profile);
    await systemStub.registerUser({
      id: userIdStr,
      name: profile.name || userIdStr,
      email: profile.email,
      provider: provider.name,
    });
  }

  // Ensure user has at least one account
  if (!(await userStub.hasMemberships())) {
    // Create a personal account
    const accountId = env.ACCOUNT.newUniqueId();
    const accountStub = env.ACCOUNT.get(accountId);
    const accountIdStr = accountId.toString();

    // Initialize account info
    await accountStub.updateInfo({
      name: personalAccountName(profile.name || userIdStr),
      personal: true,
    });

    // Register Account in SystemDO
    await systemStub.registerAccount({
      id: accountIdStr,
      name: personalAccountName(profile.name || profile.id),
      status: 'active',
      plan: 'free',
    });

    // Add user as ADMIN to the account
    await accountStub.addMember(id.toString(), 1);

    // Add membership to user
    await userStub.addMembership(accountIdStr, 1, true);
  }

  // Create Session
  // The session records which login created it, so removing that login can end it (deleteCredential).
  const session = await userStub.createSession({ provider: provider.name, subject_id: String(profile.id) }, sessionTtlMs);

  // The login method may have been removed while this flow was awaiting the steps above. Removing it
  // deletes the credential first and the user's sessions after, so a session created before that
  // second step is ended by it, and one created after the credential is gone is ended here.
  const stillLinked = await credentialStub.get(profile.id);
  if (!stillLinked || String(stillLinked.user_id) !== userIdStr) {
    await userStub.deleteSession(session.sessionId);
    throw loginChangedError();
  }

  // This browser's cookies are about to be replaced, so the sessions behind them (the one this flow
  // started in and, while impersonating, the admin's own) would stay alive with no cookie pointing at
  // them. End them: a copy of an old cookie must not outlive the login that replaced it. The login
  // itself is not undone when this fails; the failure is logged.
  await endSessions(env, await sessionsInCookies(request, cookieManager));

  // Set cookie and redirect (persistent cookie so the session survives browser restarts)
  const encryptedSession = await cookieManager.encrypt(`${session.sessionId}:${userIdStr}`);
  const headers = new Headers();
  headers.set('Set-Cookie', sessionSetCookie(encryptedSession, Math.floor(sessionTtlMs / 1000)));
  // A fresh login ends any impersonation that was in progress on this browser.
  headers.append('Set-Cookie', CLEAR_BACKUP_SESSION_COOKIE);
  for (const cookie of result.setCookies ?? []) {
    headers.append('Set-Cookie', cookie);
  }

  const redirectUrl = sameOriginReturnUrl(returnUrl, origin) ?? (!isNewUser ? usersPath + 'profile' : '/');

  headers.set('Location', redirectUrl);
  return new Response(null, { status: 302, headers });
}
