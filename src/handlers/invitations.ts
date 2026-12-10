import { escape as escapeHtml } from 'he';
import { z } from 'zod';

import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { CookieManager } from '../CookieManager';
import type { ProviderConfigs } from '../auth/providers';
import { AccountDO } from '../storage/AccountDO';
import { Plan } from '../billing/Plan';
import { getActiveProviders, getUserFromSession, isAdmin } from './utils';

/** How long an invitation link stays valid. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const CreateInvitationSchema = z
  .object({
    role: z.union([z.literal(AccountDO.ROLE_USER), z.literal(AccountDO.ROLE_ADMIN)]).default(AccountDO.ROLE_USER),
  })
  .strict();

/** Most members the account's plan allows. Read in the worker, where the configured plans live. */
async function maxMembersFor(env: StartupAPIEnv, accountId: string): Promise<number> {
  const { plan } = await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getFeatureContext();
  return (plan ? Plan.get(plan)?.max_members : undefined) ?? 1;
}

function inviteUrl(env: StartupAPIEnv, url: URL, usersPath: string, accountId: string, token: string): string {
  const origin = env.AUTH_ORIGIN ? new URL(env.AUTH_ORIGIN).origin : url.origin;
  return new URL(`${usersPath}invite/${accountId}/${token}`, origin).toString();
}

/**
 * Account invitation API (account admins and system admins):
 *   GET    /api/me/accounts/:id/invitations        pending invitations (no secrets)
 *   POST   /api/me/accounts/:id/invitations        { role? } → { id, url, role, expires_at }
 *   DELETE /api/me/accounts/:id/invitations/:inviteId
 * Creating one requires a plan that allows more than one member.
 */
export async function handleAccountInvitations(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  accountId: string,
  rest: string[],
  cookieManager: CookieManager,
): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) return new Response('Unauthorized', { status: 401 });

  const memberships = await env.USER.get(env.USER.idFromString(user.id)).getMemberships();
  const membership = memberships.find((m: any) => m.account_id === accountId);
  if (membership?.role !== AccountDO.ROLE_ADMIN && !isAdmin(user, env)) {
    return new Response('Forbidden', { status: 403 });
  }

  const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));

  if (rest.length === 0 && request.method === 'GET') {
    return Response.json(await accountStub.listInvitations());
  }

  if (rest.length === 0 && request.method === 'POST') {
    let role: number;
    try {
      const text = await request.text();
      ({ role } = CreateInvitationSchema.parse(text ? JSON.parse(text) : {}));
    } catch (e) {
      return new Response(e instanceof Error ? e.message : String(e), { status: 400 });
    }
    if ((await maxMembersFor(env, accountId)) <= 1) {
      return new Response("This account's plan doesn't allow additional members", { status: 403 });
    }
    const invite = await accountStub.createInvitation(role, user.id, INVITATION_TTL_MS);
    return Response.json(
      { id: invite.id, role: invite.role, expires_at: invite.expires_at, url: inviteUrl(env, url, usersPath, accountId, invite.token) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (rest.length === 1 && request.method === 'DELETE') {
    return Response.json(await accountStub.revokeInvitation(rest[0]));
  }

  return new Response('Not Found', { status: 404 });
}

/**
 * The invitation link, `/invite/:accountId/:token`.
 *   GET  → logged out: log in first and come back. Logged in: a confirmation page naming the account.
 *   POST → join the account (the page's button; CSRF-checked like every framework POST), switch to it,
 *          and go to the accounts page.
 * Joining needs the user's explicit click: following a link alone never adds anyone to an account.
 */
export async function handleInvitePage(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
  providerConfigs: ProviderConfigs,
): Promise<Response> {
  const [accountId, token] = url.pathname.slice(`${usersPath}invite/`.length).split('/');
  let accountStub;
  try {
    accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
  } catch {
    return invitePage(usersPath, 'Invitation not valid', 'This invitation link is not valid.', null, 404);
  }
  if (!token) return invitePage(usersPath, 'Invitation not valid', 'This invitation link is not valid.', null, 404);

  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) {
    if (request.method !== 'GET') return new Response('Unauthorized', { status: 401 });
    const ret = encodeURIComponent(url.pathname);
    const providers = getActiveProviders(env, providerConfigs);
    // One login method: straight to it. Several: the framework's own login page lists them.
    const target = providers.length === 1 ? `${usersPath}auth/${providers[0]}?return_url=${ret}` : `${usersPath}?return_url=${ret}`;
    return new Response(null, { status: 302, headers: { Location: target, 'Referrer-Policy': 'no-referrer' } });
  }

  const info = await accountStub.getInfo();
  const accountName = info.name || 'an account';

  if (request.method === 'POST') {
    const result = await accountStub.acceptInvitation(token, user.id, await maxMembersFor(env, accountId));
    if (result.status === 'invalid') {
      return invitePage(usersPath, 'Invitation not valid', 'This invitation has expired, was revoked, or was already used.', null, 410);
    }
    if (result.status === 'full') {
      return invitePage(usersPath, 'Account is full', `${accountName} has reached the number of members its plan allows.`, null, 409);
    }
    await env.USER.get(env.USER.idFromString(user.id)).switchAccount(accountId);
    return new Response(null, { status: 303, headers: { Location: `${usersPath}accounts` } });
  }

  if (request.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });

  const invite = await accountStub.getInvitation(token);
  if (!invite) {
    return invitePage(usersPath, 'Invitation not valid', 'This invitation has expired, was revoked, or was already used.', null, 410);
  }
  const role = invite.role === AccountDO.ROLE_ADMIN ? 'an admin' : 'a member';
  return invitePage(usersPath, `Join ${accountName}?`, `You've been invited to join ${accountName} as ${role}.`, url.pathname, 200);
}

/** A small standalone page: the confirmation form when `action` is set, otherwise a message. */
function invitePage(usersPath: string, title: string, message: string, action: string | null, status: number): Response {
  const form = action
    ? `<form method="POST" action="${escapeHtml(action)}"><button type="submit">Join</button></form>
       <p class="muted"><a href="/">Not now</a></p>`
    : `<p class="muted"><a href="/">Go to the home page</a></p>`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<link rel="stylesheet" href="${escapeHtml(usersPath)}style.css" />
<style>
  body { margin: 0; padding: 1rem; box-sizing: border-box; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg); color: var(--text); }
  .card { background: var(--surface); border: 1px solid var(--border); padding: 2rem; border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,0.08); width: 360px; max-width: 100%; box-sizing: border-box; }
  .card h1 { font-size: 1.15rem; margin: 0 0 0.75rem; overflow-wrap: anywhere; }
  .card p { font-size: 0.9rem; color: var(--text-secondary); margin: 0 0 1rem; line-height: 1.45; overflow-wrap: anywhere; }
  .card .muted { font-size: 0.85rem; margin: 0.75rem 0 0; }
  .card button { width: 100%; padding: 0.65rem; border: 0; border-radius: 8px; background: #4a8ad4; color: #fff; font-size: 0.95rem; cursor: pointer; }
</style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    ${form}
  </main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // No scripts; never framed (the Join button must not be clickjackable); the token in the URL is
      // not leaked through Referer; never cached.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'self' 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cache-Control': 'no-store',
    },
  });
}
