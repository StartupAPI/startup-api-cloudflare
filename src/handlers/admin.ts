import { StartupAPIEnv } from '../StartupAPIEnv';
import { CookieManager } from '../CookieManager';
import { revokeUserTokens } from '../auth/revoke';
import { sha256Hex } from '../crypto/keys';
import {
  getUserFromSession,
  checkAndClearStaleSession,
  isAdmin,
  getActiveProviders,
  sessionSetCookie,
  BACKUP_SESSION_COOKIE,
  IMPERSONATION_TTL_MS,
} from './utils';
import type { ProviderConfigs } from '../auth/providers';
import { DEFAULT_SESSION_TTL_MS } from '../schemas/config';
import { Plan } from '../billing/Plan';
import { AdminUserUpdateSchema, USER_NAME_MAX_LENGTH } from '../schemas/user';
import { ACCOUNT_NAME_MAX_LENGTH, SystemAccountSchema, MemberSchema } from '../schemas/account';
import { ImpersonateSchema } from '../schemas/admin';
import { ASSETS_USERS_DIR } from '../usersPath';
import { MAX_API_BODY_BYTES, readJsonLimited } from '../limitedBody';
import { ADMIN_PAGE_CSP, accountPage, dashboardPage, notFoundPage, userPage, type AdminShell } from './adminPages';
import { Feature } from '../features/Feature';
import { resolveAccountFeatures, resolveUserFeatures } from '../features/resolve';
import { verifiedMemberships } from '../accounts/membership';

/** Feature definition fields shared by the admin feature responses. */
function featureDefinition(feature: Feature) {
  return {
    id: feature.id,
    name: feature.name,
    description: feature.description,
    enabled: feature.enabled,
    rolled_out_to_all_users: feature.rolled_out_to_all_users,
    emergency_shutdown: feature.emergency_shutdown,
    state: feature.staticState(),
  };
}

/**
 * Admin view of an account's features: `active` is the resolved state, `override` whether the account
 * has an override, and `plan` the account's plan when that plan grants the feature.
 */
async function accountFeatures(env: StartupAPIEnv, accountId: string) {
  const features = Feature.getAll();
  const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
  const [resolutions, context] = await Promise.all([resolveAccountFeatures(env, accountId, features), accountStub.getFeatureContext()]);
  const plan = context.plan ? Plan.get(context.plan) : undefined;
  return features.map((feature, i) => ({
    ...featureDefinition(feature),
    active: resolutions[i].enabled,
    override: context.features.includes(feature.id),
    plan: resolutions[i].source === 'plan' && plan ? { slug: plan.slug, name: plan.name } : null,
  }));
}

/**
 * Admin view of a user's features: `active` is the resolved state (through the current account),
 * `override` whether the user has an override, and `accounts` the user's accounts that have the
 * feature (any membership, not only the current account).
 */
async function userFeatures(env: StartupAPIEnv, userId: string) {
  const features = Feature.getAll();
  const userStub = env.USER.get(env.USER.idFromString(userId));
  const [resolutions, overrides, memberships] = await Promise.all([
    resolveUserFeatures(env, userId, features),
    userStub.getFeatureOverrides(),
    verifiedMemberships(env, userId),
  ]);
  const contextual = features.filter((f) => f.staticState() === 'contextual');
  const accounts: { id: string; name: string | null; features: string[] }[] = await Promise.all(
    memberships.map(async (m: any) => {
      const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(m.account_id));
      const info = await accountStub.getInfo();
      const resolved = await resolveAccountFeatures(env, m.account_id, contextual);
      return { id: m.account_id as string, name: info.name ?? null, features: resolved.filter((r) => r.enabled).map((r) => r.id) };
    }),
  );
  return features.map((feature, i) => ({
    ...featureDefinition(feature),
    active: resolutions[i].enabled,
    override: overrides.includes(feature.id),
    accounts: accounts.filter((a) => a.features.includes(feature.id)).map(({ id, name }) => ({ id, name })),
  }));
}

/**
 * Admin feature routes for one account or user: `GET .../features` lists features with their state
 * for that account or user, `PUT|DELETE .../features/:featureId` enables or removes an override.
 * `rest` is the path after the id.
 */
async function handleEntityFeatures(
  request: Request,
  env: StartupAPIEnv,
  kind: 'account' | 'user',
  entityId: string,
  rest: string[],
): Promise<Response | null> {
  if (rest[0] !== 'features') return null;
  if (rest.length === 1 && request.method === 'GET') {
    return Response.json(kind === 'account' ? await accountFeatures(env, entityId) : await userFeatures(env, entityId));
  }
  if (rest.length === 2 && (request.method === 'PUT' || request.method === 'DELETE')) {
    const feature = Feature.get(rest[1]);
    if (!feature) return new Response('Unknown feature', { status: 404 });
    const enable = request.method === 'PUT';
    if (kind === 'account') {
      await (enable ? feature.enableForAccount(env, entityId) : feature.removeForAccount(env, entityId));
    } else {
      await (enable ? feature.enableForUser(env, entityId) : feature.removeForUser(env, entityId));
    }
    return Response.json({ success: true });
  }
  return null;
}

/** Refuse a plan that is not configured: an account on one has no limits, features or price to read. */
function requireKnownPlan(plan: string | undefined): void {
  if (plan !== undefined && !Plan.get(plan)) throw new Error('Unknown plan');
}

/** The user and account pages: /users/<id> and /accounts/<id>. */
const ADMIN_PAGE_PATH = /^\/(users|accounts)\/([^/]+)\/?$/;

/** What a user or account id looks like (a Durable Object id). Anything else names nothing. */
const ENTITY_ID = /^[0-9a-f]{64}$/;

type SystemStub = ReturnType<StartupAPIEnv['SYSTEM']['get']>;

/** The features with how many users and accounts have each, for the dashboard. */
async function loadFeaturesOverview(systemStub: SystemStub) {
  const [counts, totals] = await Promise.all([systemStub.getFeatureCounts(), systemStub.getTotals()]);
  return {
    total_users: totals.users,
    total_accounts: totals.accounts,
    features: Feature.getAll().map((f) => ({
      ...featureDefinition(f),
      user_count: counts[f.id]?.users ?? 0,
      account_count: counts[f.id]?.accounts ?? 0,
    })),
  };
}

/** A user's index row (provider, created_at, is_admin), profile, credentials and avatar; null when there is no such user. */
async function loadUser(env: StartupAPIEnv, systemStub: SystemStub, usersPath: string, userId: string) {
  // The index first: an id that is not a user's (an account's id, say) names no user, and must not
  // reach a Durable Object.
  const [row] = await systemStub.getUsersByIds([userId]);
  if (!row) return null;
  const userStub = env.USER.get(env.USER.idFromString(userId));
  const [profile, credentials, hasAvatar] = await Promise.all([
    systemStub.getUser(userId),
    userStub.listCredentials(),
    userStub.hasImage('avatar'),
  ]);
  // The profile is the fresher source, but only for the fields it actually has.
  const setFields = Object.fromEntries(Object.entries(profile ?? {}).filter(([, v]) => v !== null && v !== undefined));
  // This user's avatar, by their id: never a stored URL, and never "the viewer's own".
  const picture = hasAvatar ? `${usersPath}api/users/${userId}/avatar` : null;
  return { ...row, ...setFields, id: userId, credentials, picture };
}

/** Each of a user's memberships with its account's name and plan. */
async function loadMemberships(env: StartupAPIEnv, systemStub: SystemStub, userId: string) {
  const memberships = await verifiedMemberships(env, userId);
  const accounts = await systemStub.getAccountsByIds(memberships.map((m: any) => m.account_id));
  return memberships.map((m: any) => ({ ...m, account: accounts.find((a: any) => a.id === m.account_id) ?? null }));
}

/** An account's index row and its own record; null when there is no such account. */
async function loadAccount(systemStub: SystemStub, accountId: string) {
  const [row] = await systemStub.getAccountsByIds([accountId]);
  if (!row) return null;
  const account = await systemStub.getAccount(accountId);
  return { ...row, ...account, id: accountId };
}

/** Each member of an account with their name, email and picture. */
async function loadMembers(env: StartupAPIEnv, systemStub: SystemStub, usersPath: string, accountId: string) {
  const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
  const members = await accountStub.getMembers(usersPath);
  const users = await systemStub.getUsersByIds(members.map((m: any) => m.user_id));
  return members.map((m: any) => ({ ...m, user: users.find((u: any) => u.id === m.user_id) ?? null }));
}

function pageResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': ADMIN_PAGE_CSP, 'Cache-Control': 'no-store' },
  });
}

/**
 * The admin pages, rendered here from the data: the response is the page, with nothing left for the
 * browser to fetch and fill in. The id comes from the path and is used only on the server, after it
 * is checked to be an id.
 */
async function renderAdminPage(
  env: StartupAPIEnv,
  systemStub: SystemStub,
  shell: AdminShell,
  viewerId: string,
  path: string,
  query: URLSearchParams,
): Promise<Response> {
  const plans = Plan.getAll().map((p) => ({ slug: p.slug, name: p.name }));
  const entity = ADMIN_PAGE_PATH.exec(path);
  if (!entity) {
    const userQuery = query.get('user_q') ?? '';
    const accountQuery = query.get('account_q') ?? '';
    const [users, accounts, overview] = await Promise.all([
      systemStub.listUsers(userQuery || undefined),
      systemStub.listAccounts(accountQuery || undefined),
      loadFeaturesOverview(systemStub),
    ]);
    return pageResponse(
      dashboardPage(shell, {
        users,
        accounts,
        userQuery,
        accountQuery,
        plans,
        accountNameMaxLength: ACCOUNT_NAME_MAX_LENGTH,
        features: overview.features,
        totalUsers: overview.total_users,
        totalAccounts: overview.total_accounts,
      }),
    );
  }

  const kind = entity[1] === 'users' ? 'user' : 'account';
  const id = entity[2];
  if (!ENTITY_ID.test(id)) return pageResponse(notFoundPage(shell, kind), 404);

  if (kind === 'user') {
    const user = await loadUser(env, systemStub, shell.usersPath, id);
    if (!user) return pageResponse(notFoundPage(shell, 'user'), 404);
    const [memberships, features] = await Promise.all([loadMemberships(env, systemStub, id), userFeatures(env, id)]);
    return pageResponse(userPage(shell, { user, viewerId, memberships, plans, nameMaxLength: USER_NAME_MAX_LENGTH, features }));
  }

  const account = await loadAccount(systemStub, id);
  if (!account) return pageResponse(notFoundPage(shell, 'account'), 404);
  const [members, candidates, features] = await Promise.all([
    loadMembers(env, systemStub, shell.usersPath, id),
    systemStub.listUsers(),
    accountFeatures(env, id),
  ]);
  return pageResponse(accountPage(shell, { account, members, candidates, plans, nameMaxLength: ACCOUNT_NAME_MAX_LENGTH, features }));
}

export async function handleAdmin(
  request: Request,
  env: StartupAPIEnv,
  usersPath: string,
  cookieManager: CookieManager,
  providerConfigs: ProviderConfigs = {},
  // Kept for signature compatibility; impersonation sessions use IMPERSONATION_TTL_MS instead.
  _sessionTtlMs: number = DEFAULT_SESSION_TTL_MS,
): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user || !isAdmin(user, env)) {
    return checkAndClearStaleSession(request, env, cookieManager, new Response('Forbidden', { status: 403 }));
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(usersPath + 'admin', '');

  const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));

  if (path === '/' || path === '' || ADMIN_PAGE_PATH.test(path)) {
    // A page only shows; changes go to the API below.
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('This form needs JavaScript: changes are sent to the admin API.', {
        status: 405,
        headers: { Allow: 'GET, HEAD' },
      });
    }
    const shell: AdminShell = { usersPath, providers: getActiveProviders(env, providerConfigs), now: Date.now() };
    try {
      return await renderAdminPage(env, systemStub, shell, user.id, path, url.searchParams);
    } catch (e) {
      console.error('Admin page failed to render:', e instanceof Error ? e.message : String(e));
      return new Response('The admin page could not be loaded.', { status: 500 });
    }
  }

  if (path.startsWith('/api/')) {
    try {
      const apiPath = path.replace('/api/', '');
      const parts = apiPath.split('/');

      if (parts[0] === 'features' && parts.length === 1 && request.method === 'GET') {
        return Response.json(await loadFeaturesOverview(systemStub));
      }

      if ((parts[0] === 'users' || parts[0] === 'accounts') && parts.length >= 3) {
        const featuresRes = await handleEntityFeatures(request, env, parts[0] === 'users' ? 'user' : 'account', parts[1], parts.slice(2));
        if (featuresRes) return featuresRes;
      }

      if (parts[0] === 'users') {
        if (parts.length === 1 && request.method === 'GET') {
          return Response.json(await systemStub.listUsers(url.searchParams.get('q') || undefined));
        }
        if (parts.length === 2) {
          const userId = parts[1];
          if (request.method === 'GET') {
            const found = await loadUser(env, systemStub, usersPath, userId);
            return found ? Response.json(found) : new Response('Not Found', { status: 404 });
          }
          if (request.method === 'DELETE') {
            const origin = env.AUTH_ORIGIN ? new URL(env.AUTH_ORIGIN).origin : new URL(request.url).origin;
            await revokeUserTokens(env, providerConfigs, origin, usersPath, userId);
            return Response.json(await systemStub.deleteUser(userId));
          }
          if (request.method === 'PATCH' || request.method === 'PUT') {
            const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
            const validatedData = AdminUserUpdateSchema.parse(data);
            return Response.json(await systemStub.updateUser(userId, validatedData));
          }
        }
        if (parts.length === 3 && parts[2] === 'memberships' && request.method === 'GET') {
          return Response.json(await loadMemberships(env, systemStub, parts[1]));
        }
      } else if (parts[0] === 'accounts') {
        if (parts.length === 1) {
          if (request.method === 'GET') return Response.json(await systemStub.listAccounts(url.searchParams.get('q') || undefined));
          if (request.method === 'POST') {
            const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
            const validatedData = SystemAccountSchema.pick({ name: true, plan: true, ownerId: true }).strict().parse(data);
            requireKnownPlan(validatedData.plan);
            return Response.json(await systemStub.registerAccount(validatedData));
          }
        }
        if (parts.length === 2) {
          const accountId = parts[1];
          if (request.method === 'GET') {
            const found = await loadAccount(systemStub, accountId);
            return found ? Response.json(found) : new Response('Not Found', { status: 404 });
          }
          if (request.method === 'PUT') {
            const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
            const validatedData = SystemAccountSchema.pick({ name: true, plan: true }).partial().strict().parse(data);
            requireKnownPlan(validatedData.plan);
            return Response.json(await systemStub.updateAccount(accountId, validatedData));
          }
          if (request.method === 'DELETE') return Response.json(await systemStub.deleteAccount(accountId));
        }
        if (parts.length >= 3 && parts[2] === 'members') {
          const accountId = parts[1];
          const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
          if (parts.length === 3) {
            if (request.method === 'GET') return Response.json(await loadMembers(env, systemStub, usersPath, accountId));
            if (request.method === 'POST') {
              const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
              const { user_id, role } = MemberSchema.parse(data);
              return Response.json(await accountStub.addMember(user_id, role));
            }
          } else if (parts.length === 4 && request.method === 'DELETE') {
            return Response.json(await accountStub.removeMember(parts[3]));
          } else if (parts.length === 4 && request.method === 'PATCH') {
            const { role } = MemberSchema.pick({ role: true }).parse(await readJsonLimited(request, MAX_API_BODY_BYTES));
            return Response.json(await accountStub.updateMemberRole(parts[3], role));
          }
        }
      } else if (parts[0] === 'impersonate' && request.method === 'POST') {
        const body = await readJsonLimited(request, MAX_API_BODY_BYTES);
        const data = ImpersonateSchema.parse(body);
        const user_id = data.user_id || data.userId;
        if (!user_id) return new Response('Missing user_id', { status: 400 });

        if (user_id === user.id) {
          return new Response('Cannot impersonate yourself', { status: 400 });
        }
        // One level only: the backup cookie must always hold the admin's own session.
        if (user.impersonator) {
          return new Response('Stop impersonating before impersonating someone else', { status: 400 });
        }

        const userDOId = env.USER.idFromString(user_id);
        const userStub = env.USER.get(userDOId);
        // A short, non-renewing session that records which admin session to return to: as a hash, so
        // the impersonated user's storage never holds a usable admin session id.
        const session = await userStub.createSession(
          { provider: 'admin-impersonation', impersonator: user.id, impersonator_session_hash: await sha256Hex(user.sessionId) },
          IMPERSONATION_TTL_MS,
        );

        const maxAge = Math.floor(IMPERSONATION_TTL_MS / 1000);
        const headers = new Headers();
        const newSessionIdEncrypted = await cookieManager.encrypt(`${session.sessionId}:${user_id}`);
        headers.set('Set-Cookie', sessionSetCookie(newSessionIdEncrypted, maxAge));
        const backupSessionEncrypted = await cookieManager.encrypt(`${user.sessionId}:${user.id}`);
        headers.append(
          'Set-Cookie',
          `${BACKUP_SESSION_COOKIE}=${backupSessionEncrypted}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`,
        );

        return Response.json({ success: true }, { headers });
      }

      return new Response('Not Found', { status: 404 });
    } catch (e) {
      return new Response(e instanceof Error ? e.message : String(e), { status: 400 });
    }
  }

  url.pathname = ASSETS_USERS_DIR + 'admin' + path;
  const newRequest = new Request(url.toString(), request);
  return env.ASSETS.fetch(newRequest);
}
