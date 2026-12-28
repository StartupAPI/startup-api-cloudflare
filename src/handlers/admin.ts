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
import { ACCOUNT_NAME_MAX_LENGTH, SystemAccountSchema, MemberAddSchema, MemberRoleUpdateSchema } from '../schemas/account';
import { ImpersonateSchema } from '../schemas/admin';
import { ASSETS_USERS_DIR } from '../usersPath';
import { renderSSR } from './ssr';
import { MAX_API_BODY_BYTES, MAX_ASSET_PAGE_BYTES, readJsonLimited, readTextLimited } from '../limitedBody';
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

/** Detail pages served by the dashboard page: /users/<id> and /accounts/<id>. */
const ADMIN_PAGE_PATH = /^\/(users|accounts)\/[^/]+\/?$/;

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

  // The dashboard and the user / account pages share one page; its script picks the view from the
  // path, so these URLs survive a reload and can be shared.
  if (path === '/' || path === '' || ADMIN_PAGE_PATH.test(path)) {
    url.pathname = ASSETS_USERS_DIR + 'admin/';
    const newRequest = new Request(url.toString(), request);
    const response = await env.ASSETS.fetch(newRequest);
    if (!response.ok) return response;

    // renderSSR escapes every value, like the other pages.
    const html = renderSSR(await readTextLimited(response, MAX_ASSET_PAGE_BYTES), {
      users_path: usersPath,
      plans_json: JSON.stringify(Plan.getAll()),
      providers: getActiveProviders(env, providerConfigs).join(','),
      profile_name_max_length: String(USER_NAME_MAX_LENGTH),
      account_name_max_length: String(ACCOUNT_NAME_MAX_LENGTH),
    });

    return new Response(html, {
      headers: { 'Content-Type': 'text/html' },
    });
  }

  const systemStub = env.SYSTEM.get(env.SYSTEM.idFromName('global'));

  if (path.startsWith('/api/')) {
    try {
      const apiPath = path.replace('/api/', '');
      const parts = apiPath.split('/');

      if (parts[0] === 'features' && parts.length === 1 && request.method === 'GET') {
        const [counts, totals] = await Promise.all([systemStub.getFeatureCounts(), systemStub.getTotals()]);
        return Response.json({
          total_users: totals.users,
          total_accounts: totals.accounts,
          features: Feature.getAll().map((f) => ({
            ...featureDefinition(f),
            user_count: counts[f.id]?.users ?? 0,
            account_count: counts[f.id]?.accounts ?? 0,
          })),
        });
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
            // The index row (provider, created_at, is_admin), the profile, and the credentials.
            const userStub = env.USER.get(env.USER.idFromString(userId));
            const [[row], profile, credentials, hasAvatar] = await Promise.all([
              systemStub.getUsersByIds([userId]),
              systemStub.getUser(userId),
              userStub.listCredentials(),
              userStub.hasImage('avatar'),
            ]);
            if (!row) return new Response('Not Found', { status: 404 });
            // The profile is the fresher source, but only for the fields it actually has.
            const setFields = Object.fromEntries(Object.entries(profile ?? {}).filter(([, v]) => v !== null && v !== undefined));
            // This user's avatar, by their id: never a stored URL, and never "the viewer's own".
            const picture = hasAvatar ? `${usersPath}api/users/${userId}/avatar` : null;
            return Response.json({ ...row, ...setFields, id: userId, credentials, picture });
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
          const userId = parts[1];
          // Each membership with its account's name and plan, for the user page.
          const memberships = await verifiedMemberships(env, userId);
          const accounts = await systemStub.getAccountsByIds(memberships.map((m: any) => m.account_id));
          return Response.json(memberships.map((m: any) => ({ ...m, account: accounts.find((a: any) => a.id === m.account_id) ?? null })));
        }
      } else if (parts[0] === 'accounts') {
        if (parts.length === 1) {
          if (request.method === 'GET') return Response.json(await systemStub.listAccounts(url.searchParams.get('q') || undefined));
          if (request.method === 'POST') {
            const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
            const validatedData = SystemAccountSchema.pick({ name: true, plan: true, ownerId: true }).strict().parse(data);
            return Response.json(await systemStub.registerAccount(validatedData));
          }
        }
        if (parts.length === 2) {
          const accountId = parts[1];
          if (request.method === 'GET') {
            const [[row], account] = await Promise.all([systemStub.getAccountsByIds([accountId]), systemStub.getAccount(accountId)]);
            if (!row) return new Response('Not Found', { status: 404 });
            return Response.json({ ...row, ...account, id: accountId });
          }
          if (request.method === 'PUT') {
            const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
            const validatedData = SystemAccountSchema.pick({ name: true, plan: true }).partial().strict().parse(data);
            return Response.json(await systemStub.updateAccount(accountId, validatedData));
          }
          if (request.method === 'DELETE') return Response.json(await systemStub.deleteAccount(accountId));
        }
        if (parts.length >= 3 && parts[2] === 'members') {
          const accountId = parts[1];
          const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
          if (parts.length === 3) {
            if (request.method === 'GET') {
              // Each member with their name, email and picture, for the account page.
              const members = await accountStub.getMembers(usersPath);
              const users = await systemStub.getUsersByIds(members.map((m: any) => m.user_id));
              return Response.json(members.map((m: any) => ({ ...m, user: users.find((u: any) => u.id === m.user_id) ?? null })));
            }
            if (request.method === 'POST') {
              const data = await readJsonLimited(request, MAX_API_BODY_BYTES);
              const { user_id, role } = MemberAddSchema.parse(data);
              return Response.json(await accountStub.addMember(user_id, role));
            }
          } else if (parts.length === 4 && request.method === 'DELETE') {
            return Response.json(await accountStub.removeMember(parts[3]));
          } else if (parts.length === 4 && request.method === 'PATCH') {
            const { role } = MemberRoleUpdateSchema.parse(await readJsonLimited(request, MAX_API_BODY_BYTES));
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
