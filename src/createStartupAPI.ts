import { fetchOrigin, isAllowedOriginUrl } from './externalFetch';
import { withoutOwnCookies } from './cookies';
import { ASSETS_USERS_DIR, resolveUsersPath } from './usersPath';
import { handleAuth, handleProviderExtraRoutes } from './auth/index';
import { injectPowerStrip } from './PowerStrip';
import { UserDO } from './storage/UserDO';
import { AccountDO } from './storage/AccountDO';
import { SystemDO } from './storage/SystemDO';
import { CredentialDO } from './storage/CredentialDO';
import { CookieManager } from './CookieManager';
import { initPlans } from './billing/plansConfig';
import { Plan } from './billing/Plan';
import {
  getActiveProviders,
  parseCookies,
  SESSION_COOKIE,
  CLEAR_SESSION_COOKIE,
  LEGACY_SESSION_COOKIES,
  clearCookie,
  getUserFromSession,
  isAdmin,
  applySessionRenewal,
  sessionSetCookie,
  BACKUP_SESSION_COOKIE,
  CLEAR_BACKUP_SESSION_COOKIE,
} from './handlers/utils';
import { handleAdmin } from './handlers/admin';
import {
  handleMe,
  handleUpdateProfile,
  handleListCredentials,
  handleDeleteCredential,
  handleMeImage,
  handleUserImage,
} from './handlers/user';
import { handleMyAccounts, handleSwitchAccount, handleAccountDetails, handleAccountImage, handleAccountMembers } from './handlers/account';
import { handleSSR } from './handlers/ssr';
import { rejectCrossOrigin, isCrossOrigin, isExemptPath, crossOriginRefused } from './handlers/csrf';
import { handleLogoutRoute } from './handlers/logoutPage';
import { handleUsersHome } from './handlers/home';
import { handleAccountInvitations, handleInvitePage } from './handlers/invitations';

import type { StartupAPIEnv } from './StartupAPIEnv';
import { StartupAPIConfigSchema, CsrfConfigSchema, DEFAULT_SESSION_TTL_MS, durationToMs } from './schemas/config';
import type { StartupAPIConfig, ProviderOptions, ResolvedFreshness, OriginResolver } from './schemas/config';
import type { AccessPolicyConfig, PageSource } from './schemas/policy';
import { AccessPolicy, evaluateAccess, unmatchablePattern } from './policy/accessPolicy';
import type { PolicyDecision } from './policy/accessPolicy';
import { loadEntitlements, entitlementHeaders } from './entitlements/service';
import type { Entitlements } from './entitlements/types';
import { computeRedirectBase, getProvider } from './auth/providers';
import { restoreCookieNames, usesInsecureLoopbackCookies, withInsecureCookies } from './loopbackCookies';
import { applyTokenPolicies } from './auth/tokenPolicy';
import { MIN_SECRET_LENGTH, sha256Hex } from './crypto/keys';
import { runEntitlementResync } from './entitlements/cron';
import { handlePatreonWebhook } from './webhooks/patreon';
import { Feature } from './features/Feature';
import { resolveUserFeatures, resolveAnonymousFeatures, enabledIds, deltaTokens } from './features/resolve';
import { FeatureDeliverySchema } from './schemas/feature';
import { verifiedCurrentAccount } from './accounts/membership';
import { withFrameProtection } from './frameProtection';
import { checkRequiredConfiguration, notConfiguredResponse } from './configCheck';

const DEFAULT_CRON_SCHEDULE = '0 */6 * * *';
const DEFAULT_ENTITLEMENT_TTL_MS = 15 * 60 * 1000;
// Patreon memberships change slowly (pledges are monthly) and real-time changes are already covered by
// the webhook, so a per-request re-check every 15 min is wasteful. Default Patreon's TTL to 1 day; it
// acts as a backstop for missed webhooks rather than the primary freshness mechanism.
const DEFAULT_PATREON_ENTITLEMENT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_ENTITLEMENT_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** Provider-specific default entitlement TTL, used when `entitlementTtl` is on but no interval is given. */
function defaultEntitlementTtlMs(providerName?: string): number {
  return providerName === 'patreon' ? DEFAULT_PATREON_ENTITLEMENT_TTL_MS : DEFAULT_ENTITLEMENT_TTL_MS;
}

// Requests to the origin go through the ORIGIN service binding, otherwise the global fetch (see
// fetchOrigin in src/externalFetch.ts, the one file that may call the global fetch).
const originFetch = (env: StartupAPIEnv, request: Request): Promise<Response> =>
  env.ORIGIN ? env.ORIGIN.fetch(request) : fetchOrigin(request);

/** Whether the request carries a cookie of this name at all (even more than once, which parseCookies drops). */
const legacyCookieSent = (request: Request, name: string): boolean =>
  (request.headers.get('Cookie') ?? '').split(';').some((part) => part.split('=')[0].trim() === name);

/** True when an origin is configured: an `origin` resolver, a service binding, an ORIGIN_URL, or a mix. */
const hasOrigin = (env: StartupAPIEnv, resolver?: OriginResolver): boolean => !!resolver || !!env.ORIGIN || !!env.ORIGIN_URL;

/**
 * True for any header name that an origin could read as one of the `X-StartupAPI-*` headers.
 *
 * Origins don't agree on how header names compare: CGI-style stacks (PHP, WSGI, Rack) turn `-` and `_`
 * alike into `HTTP_X_STARTUPAPI_USER_ID`, and other servers and frameworks fold more punctuation, or
 * drop it, when they map names to variables. So the check ignores case and every character that is not
 * a letter or a digit: `X-StartupAPI-User-Id`, `X_StartupAPI_User_Id`, `X.StartupAPI.User.Id` and
 * `XStartupAPIUserId` all match. Matching too much only drops a header no real client sends.
 */
export function isStartupAPIHeaderName(name: string): boolean {
  return foldHeaderName(name).startsWith('xstartupapi');
}

/**
 * Headers that some servers and frameworks let a request use to name another path, method or host than
 * the one it was sent to (IIS URL Rewrite and PHP frameworks read `X-Original-URL` / `X-Rewrite-URL`;
 * Envoy, Spring and others the rest; many frameworks honor a method override). The access policy and
 * the cross-origin check decide on the request's own path, method and host, so an origin that took
 * them from one of these could serve a gated page, or treat a GET as a POST, behind a rule that
 * allowed something else. Compared like isStartupAPIHeaderName: case and punctuation ignored.
 */
const REQUEST_OVERRIDE_HEADERS = new Set(
  [
    'X-Original-URL',
    'X-Original-URI',
    'X-Rewrite-URL',
    'X-Override-URL',
    'X-Forwarded-Path',
    'X-Forwarded-Prefix',
    'X-Forwarded-URI',
    'X-Envoy-Original-Path',
    'X-HTTP-Method-Override',
    'X-HTTP-Method',
    'X-Method-Override',
    'X-Forwarded-Host',
    'X-Forwarded-Server',
    'X-Host',
  ].map(foldHeaderName),
);

function foldHeaderName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** True for a header name an origin could read as a request path, method or host override. */
export function isRequestOverrideHeaderName(name: string): boolean {
  return REQUEST_OVERRIDE_HEADERS.has(foldHeaderName(name));
}

/**
 * Remove the headers a visitor must not be able to send to the origin:
 * - every header the origin could read as an `X-StartupAPI-*` header (isStartupAPIHeaderName). The
 *   origin trusts these for identity, so it must only ever see the ones this worker sets; a
 *   client-supplied `X-StartupAPI-User-Id` would otherwise reach it unchanged whenever the worker
 *   doesn't overwrite it (logged out, no current account, bypass paths).
 * - every path, method or host override (isRequestOverrideHeaderName), which would let the origin
 *   serve something other than what the access policy decided on.
 * - the worker's own cookies (withoutOwnCookies): the session, the impersonation backup and the login
 *   flow cookies. An origin that kept one could use it against the worker as that visitor.
 */
function stripStartupAPIHeaders(headers: Headers): void {
  for (const name of [...headers.keys()]) {
    if (isStartupAPIHeaderName(name) || isRequestOverrideHeaderName(name)) headers.delete(name);
  }
  const cookie = headers.get('Cookie');
  if (cookie !== null) {
    const kept = withoutOwnCookies(cookie);
    if (kept === null) headers.delete('Cookie');
    else if (kept !== cookie) headers.set('Cookie', kept);
  }
}

/**
 * Mark an origin request as coming from this worker when ORIGIN_SECRET is set, so an origin with a
 * public URL can refuse any request without it. Always called after stripStartupAPIHeaders, so a
 * visitor can neither forge the header nor see its value.
 */
function setOriginSecret(headers: Headers, env: StartupAPIEnv): void {
  if (env.ORIGIN_SECRET) headers.set('X-StartupAPI-Origin-Secret', env.ORIGIN_SECRET);
}

function isCronEnabled(options: ProviderOptions): boolean {
  const cron = options.entitlementCron;
  return cron === true || (typeof cron === 'object' && cron !== null);
}

/** Resolve a provider's entitlement freshness config into concrete flags/values. */
function resolveFreshness(options: ProviderOptions | undefined, providerName?: string): ResolvedFreshness {
  // entitlementTtl is ON by default; only an explicit `false` disables it. A provided Duration sets the
  // interval, otherwise fall back to the provider default (1 day for Patreon, 15 min otherwise).
  const ttlRaw = options?.entitlementTtl;
  const ttlEnabled = ttlRaw !== false;
  const ttlFromConfig = ttlRaw !== undefined && ttlRaw !== false ? durationToMs(ttlRaw) : 0;
  const ttlMs = ttlFromConfig > 0 ? ttlFromConfig : defaultEntitlementTtlMs(providerName);
  const cron = options?.entitlementCron;
  const cronEnabled = isCronEnabled(options ?? {});
  const cronSchedule = typeof cron === 'object' && cron?.schedule ? cron.schedule : DEFAULT_CRON_SCHEDULE;
  const graceFromConfig = options?.entitlementGrace !== undefined ? durationToMs(options.entitlementGrace) : -1;
  return {
    ttl: { enabled: ttlEnabled, ms: ttlMs },
    graceMs: graceFromConfig >= 0 ? graceFromConfig : DEFAULT_ENTITLEMENT_GRACE_MS,
    cron: { enabled: cronEnabled, schedule: cronSchedule },
    webhook: { enabled: options?.entitlementWebhook === true },
  };
}

/** Resolve the login session lifetime (rolling window, ms) from factory config, else the 30-day default. */
function resolveSessionTtlMs(session: StartupAPIConfig['session']): number {
  const ttl = session?.ttl;
  if (ttl !== undefined) {
    const ms = durationToMs(ttl);
    if (ms > 0) return ms;
  }
  return DEFAULT_SESSION_TTL_MS;
}

/** Fail fast when a plan grants a feature that is not defined (e.g. a typo in a plan's `features`). */
function validatePlanFeatures(): void {
  for (const plan of Plan.getAll()) {
    for (const featureId of plan.features) {
      if (!Feature.get(featureId)) {
        throw new Error(`Plan '${plan.slug}' references unknown feature '${featureId}'`);
      }
    }
  }
}

/** Resolve the access policy from factory config, else a backward-compatible all-public default. */
function resolveAccessPolicy(configPolicy: AccessPolicyConfig | undefined): AccessPolicyConfig {
  // No policy configured → preserve legacy behavior: allow everything, still forward identity headers.
  return configPolicy ?? { default: { mode: 'public' } };
}

/**
 * A Patreon entitlement rule means "a member of MY campaign". Without `providers.patreon.campaignId`
 * the worker can't tell campaigns apart, and an active pledge to any creator on Patreon would open the
 * rule. So a policy with such a rule and no campaign id is refused when the worker is created, where
 * the deploy fails, instead of quietly gating on the wrong thing.
 */
function requirePatreonCampaign(policy: AccessPolicyConfig | undefined, providerConfigs: Record<string, ProviderOptions>): void {
  if (!policy || providerConfigs.patreon?.campaignId?.trim()) return;
  const requirements = [...(policy.rules ?? []).map((rule) => ({ where: `rule '${rule.pattern}'`, requirement: rule.requirement }))];
  if (policy.default) requirements.push({ where: 'the default', requirement: policy.default });
  const gated = requirements.find(({ requirement }) => requirement.mode === 'entitlement' && requirement.provider === 'patreon');
  if (gated) {
    throw new Error(
      `The access policy requires a Patreon entitlement (${gated.where}), but providers.patreon.campaignId is not set. ` +
        'Without it a pledge to any Patreon creator would satisfy the rule. Set campaignId to your campaign id: ' +
        'see "Finding your Patreon campaign id" in the README.',
    );
  }
}

/**
 * Serve a gate page body in place (no redirect), sourced from either the ASSETS binding (a local file)
 * or a path proxied from the origin. The configured status is re-stamped onto the response so e.g. a
 * 200 asset can be served as a 403 gate.
 */
async function serveGatePage(
  source: PageSource,
  status: number,
  request: Request,
  env: StartupAPIEnv,
  reqUrl: URL,
  originBase: URL | null,
): Promise<Response> {
  let res: Response;
  if ('asset' in source) {
    // Serve a local file from ASSETS, mirroring the existing user-asset path.
    const assetReq = new Request(new URL(source.asset, reqUrl).toString(), { method: 'GET' });
    res = await env.ASSETS.fetch(assetReq);
  } else {
    // Proxy a path from the origin (swap host, set Host), like the main origin proxy. With only a
    // service binding and no origin URL, the request keeps its own host.
    const target = new URL(source.origin, originBase ?? reqUrl);
    const proxied = new Request(target.toString(), request);
    proxied.headers.set('Host', target.host);
    stripStartupAPIHeaders(proxied.headers);
    setOriginSecret(proxied.headers, env);
    res = await originFetch(env, proxied);
  }
  // Re-stamp the status (e.g. a 200 asset can be served as the configured gate status).
  return new Response(res.body, { status, headers: res.headers });
}

/** Build a deny response (login redirect / 403 / upgrade redirect / in-place gate page) for an unmet access requirement. */
function denyResponse(
  decision: Extract<PolicyDecision, { allow: false }>,
  ctx: {
    usersPath: string;
    returnUrl: string;
    authenticated: boolean;
    request: Request;
    env: StartupAPIEnv;
    url: URL;
    originBase: URL | null;
  },
): Response | Promise<Response> {
  if (decision.action === 'gate' && decision.gate) {
    // Serve an explainer page in place: anonymous variant for logged-out visitors, unentitled variant
    // (falling back to anonymous) for logged-in visitors who fail the requirement. No redirect.
    const source = ctx.authenticated ? (decision.gate.unentitled ?? decision.gate.anonymous) : decision.gate.anonymous;
    return serveGatePage(source, decision.gate.status ?? 200, ctx.request, ctx.env, ctx.url, ctx.originBase);
  }
  // A logged-in visitor who fails a requirement gains nothing from logging in again: sending them to
  // a login page would bounce them straight back here, in a loop. Refuse instead.
  if (decision.action === 'forbidden' || (decision.action === 'login' && ctx.authenticated)) {
    return new Response('Forbidden', { status: 403 });
  }
  if (decision.action === 'upgrade' && decision.upgrade_url) {
    return new Response(null, { status: 302, headers: { Location: decision.upgrade_url } });
  }
  // 'login' (default): send the user to authenticate, preserving where they were going.
  const ret = encodeURIComponent(ctx.returnUrl);
  // The framework's own login page: a login starts only with a POST from one of its buttons.
  return new Response(null, { status: 302, headers: { Location: `${ctx.usersPath}?return_url=${ret}` } });
}

/**
 * End an admin impersonation and restore the admin's own session. Only works from a live impersonation
 * session, and only back to the exact admin session that started it (recorded server-side in the
 * impersonation session and matched against the backup cookie), which must itself still be valid. The
 * impersonation session is deleted either way.
 */
async function handleStopImpersonation(
  request: Request,
  env: StartupAPIEnv,
  cookieManager: CookieManager,
  sessionTtlMs: number,
): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user?.impersonator) {
    return new Response('No impersonation session found', { status: 400, headers: { 'Set-Cookie': CLEAR_BACKUP_SESSION_COOKIE } });
  }

  // The impersonation session ends no matter what happens next.
  await env.USER.get(env.USER.idFromString(user.id)).deleteSession(user.sessionId);

  const backupEncrypted = parseCookies(request.headers.get('Cookie') || '')[BACKUP_SESSION_COOKIE];
  const backup = backupEncrypted ? await cookieManager.decrypt(backupEncrypted) : null;
  const [backupSessionId, backupUserId] = backup?.split(':') ?? [];
  let restored = false;
  if (backupUserId === user.impersonator && backupSessionId && (await sha256Hex(backupSessionId)) === user.impersonatorSessionHash) {
    try {
      const adminStub = env.USER.get(env.USER.idFromString(backupUserId));
      restored = (await adminStub.validateSession(backupSessionId)).valid;
    } catch (_e) {
      restored = false;
    }
  }

  const headers = new Headers();
  headers.append('Set-Cookie', CLEAR_BACKUP_SESSION_COOKIE);
  if (!restored) {
    // Nothing safe to return to: log out completely.
    headers.append('Set-Cookie', sessionSetCookie('', 0));
    return new Response('Your admin session has ended. Please log in again.', { status: 401, headers });
  }
  headers.append(
    'Set-Cookie',
    sessionSetCookie(await cookieManager.encrypt(`${backupSessionId}:${backupUserId}`), Math.floor(sessionTtlMs / 1000)),
  );
  return Response.json({ success: true }, { headers });
}

/**
 * Build a configured StartupAPI instance: the Worker handler ({ fetch, scheduled? }) plus the Durable
 * Object classes for re-export. `scheduled` is attached ONLY when at least one provider enables cron.
 *
 * All config is optional and falls back to env-derived defaults, so `createStartupAPI()` behaves like
 * the previous package (login-only entitlements, no scheduled handler, all-public access policy).
 */
export function createStartupAPI(config: StartupAPIConfig = {}) {
  const parsed = StartupAPIConfigSchema.parse(config);
  const providerConfigs = parsed.providers ?? {};
  const sessionTtlMs = resolveSessionTtlMs(parsed.session);
  const featureDelivery = FeatureDeliverySchema.parse(parsed.featureDelivery ?? {});
  const csrf = CsrfConfigSchema.parse(parsed.csrf ?? {});
  const ambiguousPaths = parsed.accessPolicy?.ambiguous_paths ?? {};
  for (const pattern of csrf.exempt_paths) {
    const problem = unmatchablePattern(pattern, ambiguousPaths);
    if (problem) throw new Error(`csrf.exempt_paths pattern '${pattern}' can never match: it ${problem}`);
  }
  requirePatreonCampaign(parsed.accessPolicy, providerConfigs);
  const cronProviders = Object.entries(providerConfigs)
    .filter(([, options]) => isCronEnabled(options))
    .map(([name]) => name);
  const anyCron = cronProviders.length > 0;
  const patreonWebhookEnabled = providerConfigs.patreon?.entitlementWebhook === true;
  // Taken from the raw config: a function passes through zod's custom check unchanged.
  const originResolver = config.origin;
  // Once per isolate: bring stored provider tokens in line with which providers keep them.
  let tokenPoliciesStarted = false;
  let weakSecretWarned = false;
  let notConfiguredLogged = false;
  let insecureOriginLogged = false;

  const handle = async (request: Request, env: StartupAPIEnv, ctx: ExecutionContext): Promise<Response> => {
    // Features first: plans and the access policy are validated against them.
    if (!Feature.isInitialized()) {
      Feature.init(parsed.features ?? []);
    }
    if (!Plan.isInitialized()) {
      if (parsed.plans) Plan.init(parsed.plans as any);
      else initPlans();
      validatePlanFeatures();
    }
    if (!AccessPolicy.isInitialized()) {
      AccessPolicy.init(resolveAccessPolicy(parsed.accessPolicy));
    }

    // Nothing below runs until every required setting and binding is there. A missing one would
    // otherwise fail somewhere inside a handler, or (as it used to) serve the raw page templates.
    const required = checkRequiredConfiguration(env, !!originResolver);
    if (required.some((item) => !item.ok)) {
      if (!notConfiguredLogged) {
        notConfiguredLogged = true;
        console.error(
          `[config] Not fully configured, answering every request with 500. Missing: ${required
            .filter((item) => !item.ok)
            .map((item) => item.setting)
            .join('; ')}`,
        );
      }
      return notConfiguredResponse(required);
    }

    const url = new URL(request.url);
    const usersPath = resolveUsersPath(env);

    const cookieManager = new CookieManager(env.SESSION_SECRET);

    if (!weakSecretWarned && env.SESSION_SECRET.length < MIN_SECRET_LENGTH) {
      weakSecretWarned = true;
      console.warn(
        `[security] SESSION_SECRET is shorter than ${MIN_SECRET_LENGTH} characters; cookies encrypted with it can be brute-forced. ` +
          'Set a long random value, e.g. `openssl rand -base64 32`.',
      );
    }
    if (!tokenPoliciesStarted) {
      tokenPoliciesStarted = true;
      ctx.waitUntil(
        applyTokenPolicies(env, computeRedirectBase(env, url.origin, usersPath), providerConfigs).catch((e) => {
          tokenPoliciesStarted = false; // retry on a later request
          console.error('[tokens] Applying the token storage policy failed', e);
        }),
      );
    }

    // Provider auxiliary documents that may live outside USERS_PATH (e.g. the atproto client-metadata
    // document at the conventional /oauth-client-metadata.json root path). Checked first so a provider
    // can claim its exact path; everything else falls through unchanged.
    const extraRouteRes = await handleProviderExtraRoutes(request, env, url, usersPath, cookieManager, providerConfigs, sessionTtlMs);
    if (extraRouteRes) return extraRouteRes;

    // SSR Routes
    if (url.pathname === usersPath.slice(0, -1)) {
      return Response.redirect(new URL(usersPath + url.search, url).toString(), 301);
    }
    if (url.pathname.startsWith(usersPath)) {
      const subPath = url.pathname.slice(usersPath.length);
      // The framework's own front door: a login page, or on to the right place when logged in.
      if (subPath === '' || subPath === 'index.html') {
        return handleUsersHome(request, env, url, usersPath, cookieManager, providerConfigs, parsed.registrationClosed === true);
      }
      const isProfile = subPath === 'profile.html' || subPath === 'profile';
      const isAccounts = subPath === 'accounts.html' || subPath === 'accounts';

      if (isProfile || isAccounts) {
        return handleSSR(request, env, url, usersPath, cookieManager, providerConfigs);
      }
    }

    // Patreon webhook (only mounted when configured)
    if (patreonWebhookEnabled && url.pathname === usersPath + 'webhooks/patreon') {
      return handlePatreonWebhook(request, env, ctx, providerConfigs);
    }

    // Every other state-changing framework route must come from our own pages (CSRF). The webhook above
    // is server-to-server and authenticated by its signature instead.
    if (url.pathname.startsWith(usersPath)) {
      // csrf.trusted_origins is deliberately not passed: those origins may act as the visitor against
      // the origin, not against accounts, login methods and the admin API.
      const crossOrigin = rejectCrossOrigin(request, url, env);
      if (crossOrigin) return crossOrigin;
    }

    // Handle OAuth Routes
    if (url.pathname.startsWith(usersPath + 'auth/')) {
      return handleAuth(request, env, url, usersPath, cookieManager, providerConfigs, sessionTtlMs, parsed.registrationClosed === true);
    }

    if (url.pathname === usersPath + 'me/avatar') {
      return handleMeImage(request, env, 'avatar', cookieManager);
    }

    // Handle API Routes
    if (url.pathname.startsWith(usersPath + 'api/')) {
      const apiPath = url.pathname.replace(usersPath + 'api/', '/');

      if (apiPath === '/me') {
        return handleMe(request, env, cookieManager);
      }

      if (apiPath === '/me/profile' && request.method === 'POST') {
        return handleUpdateProfile(request, env, cookieManager);
      }

      if (apiPath === '/me/credentials') {
        if (request.method === 'GET') {
          return handleListCredentials(request, env, cookieManager);
        } else if (request.method === 'DELETE') {
          return handleDeleteCredential(request, env, cookieManager, providerConfigs, usersPath);
        }
      }

      if (apiPath === '/stop-impersonation' && request.method === 'POST') {
        return handleStopImpersonation(request, env, cookieManager, sessionTtlMs);
      }

      if (apiPath === '/me/accounts') {
        return handleMyAccounts(request, env, cookieManager);
      }

      if (apiPath === '/me/accounts/switch' && request.method === 'POST') {
        return handleSwitchAccount(request, env, cookieManager);
      }

      if (apiPath.startsWith('/me/accounts/')) {
        const parts = apiPath.split('/');
        if (parts.length === 4) {
          return handleAccountDetails(request, env, parts[3], cookieManager);
        }
        if (parts.length === 5 && parts[4] === 'avatar') {
          return handleAccountImage(request, env, parts[3], 'avatar', cookieManager);
        }
        if (parts.length >= 5 && parts[4] === 'members') {
          return handleAccountMembers(request, env, parts[3], parts.slice(5), cookieManager);
        }
        if (parts.length >= 5 && parts[4] === 'invitations') {
          return handleAccountInvitations(
            request,
            env,
            url,
            usersPath,
            parts[3],
            parts.slice(5),
            cookieManager,
            parsed.invitations?.log_size,
          );
        }
      }

      {
        // /api/users/<id>/avatar: a user's public avatar.
        const parts = apiPath.split('/');
        if (parts.length === 4 && parts[1] === 'users' && parts[3] === 'avatar') {
          return handleUserImage(request, env, parts[2], 'avatar', cookieManager);
        }
      }
    }

    if (url.pathname.startsWith(usersPath + 'invite/')) {
      return handleInvitePage(request, env, url, usersPath, cookieManager, providerConfigs);
    }

    if (url.pathname === usersPath + 'logout') {
      return handleLogoutRoute(request, env, url, usersPath, cookieManager);
    }

    // Admin Routes
    if (url.pathname.startsWith(usersPath + 'admin/')) {
      return handleAdmin(request, env, usersPath, cookieManager, providerConfigs, sessionTtlMs);
    }

    // Intercept requests to usersPath and serve them from the public/users directory.
    if (url.pathname.startsWith(usersPath)) {
      url.pathname = ASSETS_USERS_DIR + url.pathname.slice(usersPath.length);
      const newRequest = new Request(url.toString(), request);
      return env.ASSETS.fetch(newRequest);
    }

    if (hasOrigin(env, originResolver)) {
      // Where this request goes: the `origin` resolver's answer, otherwise ORIGIN_URL. Null with no
      // resolver means a service binding alone, which keeps the request's own URL.
      let originBase: URL | null = env.ORIGIN_URL ? new URL(env.ORIGIN_URL) : null;
      if (originResolver) {
        const resolved = await originResolver({ request, url: new URL(url), env });
        if (!resolved) return new Response('Not Found', { status: 404 });
        originBase = new URL(resolved);
        // Checked here because the URL is only known now; ORIGIN_URL is checked with the rest of the
        // required configuration. Through a service binding nothing travels over the network.
        // The option is the app's own code, so this is not the "not fully configured" page: the
        // request is refused, and the log says why. What the option throws is the app's to handle.
        if (!env.ORIGIN && !isAllowedOriginUrl(originBase)) {
          if (!insecureOriginLogged) {
            insecureOriginLogged = true;
            console.error('[origin] The origin option returned a URL that is not https:. Refusing to send requests to it.');
          }
          return new Response('Bad Gateway', { status: 502 });
        }
      }

      // Evaluate the access policy BEFORE any identity work, so bypass paths are a raw proxy. A path
      // the origin might read differently from us is refused outright, never forwarded.
      const resolvedPolicy = AccessPolicy.resolve(url.pathname);
      if (!resolvedPolicy.ok) {
        return new Response(`Bad Request: ambiguous URL path (${resolvedPolicy.reason})`, { status: 400 });
      }
      // Every rule the path must satisfy: its spelling's and, when different, its alias's.
      const rules = resolvedPolicy.rules;
      const requestOrigin = env.AUTH_ORIGIN && env.AUTH_ORIGIN !== '' ? env.AUTH_ORIGIN : url.origin;
      const returnUrl = url.pathname + url.search;
      // `url` is pointed at the origin below; keep the URL the visitor actually requested.
      const requestUrl = new URL(url);

      // Point the request at the origin URL when there is one. With only a service binding, the origin
      // receives the request at its public URL (the binding decides where it goes, not the host).
      if (originBase) {
        url.protocol = originBase.protocol;
        url.host = originBase.host;
        url.port = originBase.port;
      }

      const newRequest = new Request(url.toString(), request);
      newRequest.headers.set('Host', url.host);
      // Never forward client-supplied identity, entitlement or feature headers, on any path; the ones
      // the origin should see are set below from the resolved session.
      stripStartupAPIHeaders(newRequest.headers);
      setOriginSecret(newRequest.headers, env);

      if (rules.every((r) => r.requirement.mode === 'bypass')) {
        // Pure pass-through: no identity resolution, no headers, no power-strip injection.
        return originFetch(env, newRequest);
      }

      const user = await getUserFromSession(request, env, cookieManager, sessionTtlMs);

      // The origin is about to receive this request with the visitor's identity headers. A page on
      // another origin must not be able to trigger that for a state change (CSRF). Without a session
      // nothing is attached, so the request goes through as before.
      if (
        user &&
        csrf.protect_origin &&
        isCrossOrigin(request, requestUrl, env, csrf.trusted_origins) &&
        !isExemptPath(requestUrl.pathname, csrf.exempt_paths, ambiguousPaths)
      ) {
        return crossOriginRefused();
      }

      const authenticated = !!user;
      const userIsAdmin = user ? isAdmin(user, env) : false;
      let entitlements: Entitlements | null = null;
      let loginProvider: string | undefined;
      let currentAccount: { account_id: string; role: number } | null = null;

      if (user) {
        newRequest.headers.set('X-StartupAPI-User-Id', user.id);
        const userStub = env.USER.get(env.USER.idFromString(user.id));
        // Confirmed by the account, so the origin is never told about an account the user has left.
        currentAccount = await verifiedCurrentAccount(env, user.id);
        if (currentAccount) {
          newRequest.headers.set('X-StartupAPI-Account-Id', currentAccount.account_id);
        }

        loginProvider = user.credential?.provider;
        const subjectId = user.credential?.subject_id;
        if (loginProvider && subjectId) {
          const provider = getProvider(env, computeRedirectBase(env, requestOrigin, usersPath), loginProvider, providerConfigs);
          if (provider && provider.supportsEntitlements()) {
            const fr = resolveFreshness(providerConfigs[loginProvider], loginProvider);
            entitlements = await loadEntitlements({
              env,
              provider,
              userStub,
              userId: user.id,
              subjectId,
              ttlEnabled: fr.ttl.enabled,
              ttlMs: fr.ttl.ms,
              graceMs: fr.graceMs,
              waitUntil: (promise) => ctx.waitUntil(promise),
            });
          }
        }
      }

      // Forward login + entitlement info to the origin (skipped for bypass above).
      for (const [key, value] of Object.entries(entitlementHeaders(authenticated, loginProvider, entitlements))) {
        newRequest.headers.set(key, value);
      }

      // Feature flags. Rolled-out/disabled features resolve from config; DOs are only read for the rest.
      let features: Set<string> | undefined;
      let htmlFeatures: { tokens: string[]; states: Map<string, boolean> } | undefined;
      const allFeatures = Feature.getAll();
      if (allFeatures.length > 0) {
        const resolutions = user
          ? await resolveUserFeatures(env, user.id, allFeatures, currentAccount?.account_id ?? null)
          : resolveAnonymousFeatures(allFeatures);
        features = new Set(enabledIds(resolutions));
        const tokens = deltaTokens(allFeatures, resolutions);
        if (featureDelivery.header === 'delta') {
          newRequest.headers.set('X-StartupAPI-Features', tokens.join(','));
        } else if (featureDelivery.header === 'enabled') {
          newRequest.headers.set('X-StartupAPI-Features', [...features].join(','));
        }
        if (featureDelivery.html) {
          htmlFeatures = { tokens, states: new Map(resolutions.map((r) => [r.id, r.enabled])) };
        }
      }

      // Enforce the requirement. Admins bypass the gate (identity/headers above still apply).
      const accessContext = { authenticated, entitlements, isAdmin: userIsAdmin, features };
      const decision = rules.map((r) => evaluateAccess(r, accessContext)).find((d) => !d.allow) ?? { allow: true as const };
      if (!decision.allow) {
        return denyResponse(decision, {
          usersPath,
          returnUrl,
          authenticated,
          request,
          env,
          url,
          originBase,
        });
      }

      const response = await originFetch(env, newRequest);
      const providers = getActiveProviders(env, providerConfigs);
      // Refresh the persistent session cookie's Max-Age when the DO extended the session (sliding renewal).
      const decorated = await injectPowerStrip(response, usersPath, providers, { authenticated, features: htmlFeatures });
      return applySessionRenewal(decorated, user?.renew);
    }

    // do not modify the request as it will loop through the same worker again
    return env.ASSETS.fetch(request);
  };

  const fetch = async (request: Request, env: StartupAPIEnv, ctx: ExecutionContext): Promise<Response> => {
    // Opt-in for testing in Safari on the local dev server; see src/loopbackCookies.ts.
    const response = usesInsecureLoopbackCookies(request, env)
      ? withInsecureCookies(await fetchWithCookieCleanup(restoreCookieNames(request), env, ctx))
      : await fetchWithCookieCleanup(request, env, ctx);
    // The framework's own pages and API are never framed (src/frameProtection.ts).
    const usersPath = resolveUsersPath(env);
    const pathname = new URL(request.url).pathname;
    const framework = pathname.startsWith(usersPath) || pathname === usersPath.slice(0, -1);
    return framework ? withFrameProtection(response) : response;
  };

  /**
   * Run the request, then tell the browser to drop a session cookie that can't be decrypted: one from
   * before per-purpose cookie keys, or from another SESSION_SECRET. It could never log anyone in again,
   * and it would otherwise be sent (and kept in the browser) until it expires.
   */
  const fetchWithCookieCleanup = async (request: Request, env: StartupAPIEnv, ctx: ExecutionContext): Promise<Response> => {
    const response = await handle(request, env, ctx);
    if (!env.SESSION_SECRET || response.status === 101) return response;
    const cookies = parseCookies(request.headers.get('Cookie') || '');
    const cookieManager = new CookieManager(env.SESSION_SECRET);
    const dead: string[] = [];
    if (cookies[SESSION_COOKIE] && !(await cookieManager.decrypt(cookies[SESSION_COOKIE]))) {
      dead.push(CLEAR_SESSION_COOKIE);
    }
    // Session cookies from before the __Host- prefix are never read again; tell the browser to drop them.
    for (const legacy of LEGACY_SESSION_COOKIES) {
      if (legacyCookieSent(request, legacy)) dead.push(clearCookie(legacy));
    }
    if (cookies[BACKUP_SESSION_COOKIE] && !(await cookieManager.decrypt(cookies[BACKUP_SESSION_COOKIE]))) {
      dead.push(CLEAR_BACKUP_SESSION_COOKIE);
    }
    // Never undo a cookie this very response sets (a login that replaces the dead cookie).
    const setNow = response.headers.getSetCookie().map((c) => c.split('=')[0]);
    const clear = dead.filter((c) => !setNow.includes(c.split('=')[0]));
    if (clear.length === 0) return response;
    const headers = new Headers(response.headers);
    for (const c of clear) headers.append('Set-Cookie', c);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };

  const handler: ExportedHandler<StartupAPIEnv> = { fetch };

  if (anyCron) {
    handler.scheduled = async (_event: ScheduledController, env: StartupAPIEnv, ctx: ExecutionContext): Promise<void> => {
      ctx.waitUntil(runEntitlementResync(env, cronProviders, providerConfigs));
    };
  }

  return { default: handler, fetch: handler.fetch!, scheduled: handler.scheduled, UserDO, AccountDO, SystemDO, CredentialDO };
}
