import { z } from 'zod';

import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { CookieManager } from '../CookieManager';
import type { ProviderConfigs } from '../auth/providers';
import { AccountDO } from '../storage/AccountDO';
import { memberRole } from '../accounts/membership';
import { Plan } from '../billing/Plan';
import { USER_NAME_MAX_LENGTH } from '../schemas/user';
import { safeHtml } from '../safeHtml';
import { getUserFromSession, isAdmin } from './utils';
import { MAX_API_BODY_BYTES, readTextLimited } from '../limitedBody';

/** How long an invitation link stays valid. */
export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Longest email address that can be delivered to (RFC 5321). */
export const INVITEE_EMAIL_MAX_LENGTH = 254;

const CreateInvitationSchema = z
  .object({
    role: z.union([z.literal(AccountDO.ROLE_USER), z.literal(AccountDO.ROLE_ADMIN)]).default(AccountDO.ROLE_USER),
    // Who the link is for, as the inviting admin knows them. Both are optional notes for the admin's
    // own list: they are not checked against whoever accepts, and no mail is sent to the address.
    name: z
      .string()
      .trim()
      .max(USER_NAME_MAX_LENGTH, 'Name is too long')
      .nullish()
      .transform((value) => value || null),
    email: z
      .union([z.literal(''), z.string().trim().max(INVITEE_EMAIL_MAX_LENGTH).email('Email is not valid')])
      .nullish()
      .transform((value) => value || null),
  })
  .strict();

/** The account's plan limits. Read in the worker, where the configured plans live. */
async function planLimitsFor(env: StartupAPIEnv, accountId: string): Promise<{ maxMembers: number; maxOpenInvitations: number }> {
  const { plan } = await env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId)).getFeatureContext();
  const configured = plan ? Plan.get(plan) : undefined;
  return { maxMembers: configured?.max_members ?? 1, maxOpenInvitations: configured?.max_open_invitations ?? 1 };
}

/** Most members the account's plan allows. */
async function maxMembersFor(env: StartupAPIEnv, accountId: string): Promise<number> {
  return (await planLimitsFor(env, accountId)).maxMembers;
}

function inviteUrl(env: StartupAPIEnv, url: URL, usersPath: string, accountId: string, token: string): string {
  const origin = env.AUTH_ORIGIN ? new URL(env.AUTH_ORIGIN).origin : url.origin;
  return new URL(`${usersPath}invite/${accountId}/${token}`, origin).toString();
}

/**
 * Account invitation API (account admins and system admins):
 *   GET    /api/me/accounts/:id/invitations        every invitation with its status (no secrets)
 *   POST   /api/me/accounts/:id/invitations        { name?, email?, role? } → { id, url, name, email, role, expires_at }
 *   DELETE /api/me/accounts/:id/invitations/:inviteId   revoke a pending one (it stays in the list as revoked)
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

  if ((await memberRole(env, accountId, user.id)) !== AccountDO.ROLE_ADMIN && !isAdmin(user, env)) {
    return new Response('Forbidden', { status: 403 });
  }

  const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));

  if (rest.length === 0 && request.method === 'GET') {
    return Response.json(await accountStub.listInvitations());
  }

  if (rest.length === 0 && request.method === 'POST') {
    let input: z.infer<typeof CreateInvitationSchema>;
    try {
      const text = await readTextLimited(request, MAX_API_BODY_BYTES);
      input = CreateInvitationSchema.parse(text ? JSON.parse(text) : {});
    } catch (e) {
      const message = e instanceof z.ZodError ? e.issues.map((issue) => issue.message).join('; ') : 'Invalid request';
      return new Response(message, { status: 400 });
    }
    const limits = await planLimitsFor(env, accountId);
    if (limits.maxMembers <= 1) {
      return new Response("This account's plan doesn't allow additional members", { status: 403 });
    }
    // The count and the insert happen together in the account, so parallel requests can't pass the limit.
    const invite = await accountStub.createInvitation(
      input.role,
      user.id,
      INVITATION_TTL_MS,
      { name: input.name, email: input.email },
      limits.maxOpenInvitations,
    );
    if ('limit' in invite) {
      return new Response(
        `This account already has ${invite.open} open invitations, the most its plan allows (${invite.limit}). ` +
          'Revoke one, or wait for one to be accepted or to expire.',
        { status: 409 },
      );
    }
    return Response.json(
      {
        id: invite.id,
        name: input.name,
        email: input.email,
        role: invite.role,
        expires_at: invite.expires_at,
        url: inviteUrl(env, url, usersPath, accountId, invite.token),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  if (rest.length === 1 && request.method === 'DELETE') {
    // Only a pending invitation can be revoked, and nothing is ever deleted: the list is a log.
    const result = await accountStub.revokeInvitation(rest[0], user.id);
    return result.success ? Response.json(result) : new Response('This invitation is not pending', { status: 409 });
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
  _providerConfigs: ProviderConfigs,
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
    // The framework's own login page: a login starts only with a POST from one of its buttons.
    const target = `${usersPath}?return_url=${ret}`;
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
  return invitePage(usersPath, `Join ${accountName}?`, `You've been invited to join ${accountName} as ${role}.`, url.pathname, 200, {
    name: String(user.profile?.name || 'Anonymous'),
    email: user.profile?.email ? String(user.profile.email) : null,
    provider: user.credential?.provider ? String(user.credential.provider) : null,
  });
}

/** The user the invitation would be accepted as, shown on the confirmation page. */
type InviteViewer = { name: string; email: string | null; provider: string | null };

/**
 * A small standalone page: the confirmation form when `action` is set, otherwise a message.
 * The confirmation names the logged-in user (`viewer`), so a link meant for one user isn't accepted
 * by another who happens to be logged in on this browser, and offers to log out and come back.
 */
function invitePage(
  usersPath: string,
  title: string,
  message: string,
  action: string | null,
  status: number,
  viewer?: InviteViewer,
): Response {
  const provider = viewer?.provider ? viewer.provider.charAt(0).toUpperCase() + viewer.provider.slice(1) : '';
  const viewerDetails = viewer ? [viewer.email, provider].filter(Boolean).join(' · ') : '';
  const viewerBox = viewer
    ? safeHtml`<div class="viewer">
         <span class="viewer-label">You are logged in as</span>
         <strong>${viewer.name}</strong>
         ${viewerDetails ? safeHtml`<span>${viewerDetails}</span>` : ''}
       </div>`
    : '';
  // Logging out is a POST (CSRF-checked like the join); it comes back to this link, which then asks to log in.
  const switchUser =
    action && viewer
      ? safeHtml`<form method="POST" action="${`${usersPath}logout?return_url=${encodeURIComponent(action)}`}">
           <button type="submit" class="secondary">Not you? Log in as someone else</button>
         </form>`
      : '';
  const form = action
    ? safeHtml`${viewerBox}
       <form method="POST" action="${action}"><button type="submit">${viewer ? `Join as ${viewer.name}` : 'Join'}</button></form>
       ${switchUser}
       <p class="muted"><a href="/">Not now</a></p>`
    : safeHtml`<p class="muted"><a href="/">Go to the home page</a></p>`;
  const page = safeHtml`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<link rel="stylesheet" href="${usersPath}style.css" />
<style>
  body { margin: 0; padding: 1rem; box-sizing: border-box; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: var(--bg); color: var(--text); }
  .card { background: var(--surface); border: 1px solid var(--border); padding: 2rem; border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,0.08); width: 360px; max-width: 100%; box-sizing: border-box; }
  .card h1 { font-size: 1.15rem; margin: 0 0 0.75rem; overflow-wrap: anywhere; }
  .card p { font-size: 0.9rem; color: var(--text-secondary); margin: 0 0 1rem; line-height: 1.45; overflow-wrap: anywhere; }
  .card .muted { margin: 0.6rem 0 0; }
  .card form + form { margin-top: 0.6rem; }
  .card .viewer { display: flex; flex-direction: column; gap: 0.15rem; margin: 0 0 1rem; padding: 0.7rem 0.85rem; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-alt); font-size: 0.85rem; color: var(--text-secondary); overflow-wrap: anywhere; }
  .card .viewer strong { font-size: 1rem; color: var(--text); }
  .card .viewer-label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.04em; }
  /* The secondary action: a quiet button the same size as Join, never the browser's link colours. */
  .card a, .card a:visited { display: block; padding: 0.65rem; border: 1px solid var(--border); border-radius: 8px; box-sizing: border-box; color: var(--text-secondary); font-size: 0.95rem; line-height: 1.2; text-align: center; text-decoration: none; }
  .card a:hover, .card a:focus-visible { background: var(--hover-bg); }
  .card button.secondary { background: transparent; border-color: var(--border); color: var(--text-secondary); }
  .card button.secondary:hover, .card button.secondary:focus-visible { background: var(--hover-bg); }
  .card button { width: 100%; padding: 0.65rem; border: 1px solid transparent; border-radius: 8px; box-sizing: border-box; background: #4a8ad4; color: #fff; font: inherit; font-size: 0.95rem; line-height: 1.2; overflow-wrap: anywhere; cursor: pointer; }
</style>
</head>
<body>
  <main class="card">
    <h1>${title}</h1>
    <p>${message}</p>
    ${form}
  </main>
</body>
</html>`;
  return new Response(String(page), {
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
