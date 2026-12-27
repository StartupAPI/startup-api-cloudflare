import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Page, Route } from '@playwright/test';
import { ORIGIN } from './harness';
import {
  ADMIN_PAGE_CSP,
  accountPage,
  dashboardPage,
  notFoundPage,
  userPage,
  type AdminShell,
  type EntityFeatureView,
} from '../../src/handlers/adminPages';

// The admin dashboard as the worker renders it (src/handlers/adminPages.ts), sent with its real
// Content-Security-Policy, with the admin API mocked. A change goes to the mocked API and the page
// reloads, so every page here is rendered again from the state the API left.

const ADMIN_SCRIPT = readFileSync(resolve(__dirname, '../../public/users/admin/admin.js'), 'utf8');
const ADMIN_STYLES = readFileSync(resolve(__dirname, '../../public/users/admin/admin.css'), 'utf8');

export const definition = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  enabled: true,
  rolled_out_to_all_users: false,
  emergency_shutdown: false,
  state: 'contextual',
  ...extra,
});

export const FEATURES = [
  definition('reports', 'Reports', { rolled_out_to_all_users: true, state: 'on' }),
  definition('legacy', 'Legacy export', { enabled: false, state: 'off' }),
  definition('chat', 'Chat', { emergency_shutdown: true, state: 'off' }),
  definition('pro_reports', 'Pro reports'),
  definition('beta', 'Beta <b>'),
];

export const PLANS = [
  { slug: 'free', name: 'Free' },
  { slug: 'pro', name: 'Pro' },
];

const DAY = 86_400_000;

export const USERS = [
  { id: 'user-1111', name: 'Jane Doe', email: 'jane@example.test', provider: 'google', created_at: Date.now() - 3 * DAY, is_admin: false },
  { id: 'user-3333', name: 'Bob <i>', email: 'bob@example.test', provider: 'patreon', created_at: Date.now() - DAY, is_admin: true },
];
export const ACCOUNTS = [{ id: 'acct-2222', name: 'Acme', plan: 'pro', member_count: 2, created_at: Date.now() - 10 * DAY }];

/** More users than a picker lists: the two above are the newest, then these. */
export const MORE_USERS = Array.from({ length: 120 }, (_, i) => ({
  id: `user-more-${i}`,
  name: i === 77 ? 'Zed <b>Needle</b>' : `Crowd ${i}`,
  email: `crowd${i}@example.test`,
  provider: 'google',
  created_at: Date.now() - (5 + i) * DAY,
  is_admin: false,
}));

export interface MountOptions {
  features?: typeof FEATURES;
  /** Serve a site with more users than the pickers list at once. */
  manyUsers?: boolean;
  /** The plan the account is on (default `pro`); one that is not in PLANS is a removed plan. */
  accountPlan?: string;
  /** The admin path to open, e.g. `users/user-1111`. */
  path?: string;
}

/** Serve the admin page with a mocked admin API. State (overrides, members) is kept per mount. */
export async function mountAdmin(page: Page, { features = FEATURES, path = '', manyUsers = false, accountPlan }: MountOptions = {}) {
  const allUsers = manyUsers ? [...USERS, ...MORE_USERS] : USERS;
  const PAGE = 50;
  const candidates = { candidates: allUsers.slice(0, PAGE), moreCandidates: allUsers.length > PAGE };
  const accounts = accountPlan ? ACCOUNTS.map((a) => ({ ...a, plan: accountPlan })) : ACCOUNTS;
  /** Requests the page's script made to read from the API. */
  const reads: string[] = [];
  const overrides = new Set<string>(['acct-2222/beta']);
  const members = new Map<string, { user_id: string; role: number; joined_at: number }>([
    ['user-1111', { user_id: 'user-1111', role: 1, joined_at: Date.now() - 2 * DAY }],
    ['user-3333', { user_id: 'user-3333', role: 0, joined_at: Date.now() - DAY }],
  ]);
  const calls: string[] = [];
  const entityFeatures = (kind: 'user' | 'account', id: string) =>
    features.map((f) => {
      const override = overrides.has(`${id}/${f.id}`);
      const plan = kind === 'account' && f.id === 'pro_reports' ? { slug: 'pro', name: 'Pro' } : null;
      return {
        ...f,
        active: f.state === 'on' || (f.state === 'contextual' && (override || !!plan)),
        override,
        ...(kind === 'account' ? { plan } : { accounts: f.id === 'pro_reports' ? [{ id: 'acct-2222', name: 'Acme' }] : [] }),
      } as EntityFeatureView;
    });

  const shell = (): AdminShell => ({ usersPath: '/users/', providers: ['google'], now: Date.now() });
  const count = (prefix: string, f: { id: string }) => [...overrides].filter((o) => o.startsWith(prefix) && o.endsWith(`/${f.id}`)).length;

  /** What the worker would send for this admin page, from the current state. */
  function render(pathname: string): { status: number; body: string } {
    const entity = pathname.match(/^\/users\/admin\/(users|accounts)\/([^/]+)$/);
    if (!entity) {
      const body = dashboardPage(shell(), {
        users: USERS,
        accounts,
        userPage: 1,
        accountPage: 1,
        moreUsers: false,
        moreAccounts: false,
        ...candidates,
        userQuery: '',
        accountQuery: '',
        plans: PLANS,
        accountNameMaxLength: 100,
        features: features.map((f) => ({ ...f, user_count: count('user-', f), account_count: count('acct-', f) })),
        totalUsers: 4,
        totalAccounts: 8,
      });
      return { status: 200, body };
    }
    if (entity[1] === 'users') {
      const found = USERS.find((u) => u.id === entity[2]);
      if (!found) return { status: 404, body: notFoundPage(shell(), 'user') };
      const body = userPage(shell(), {
        user: {
          ...found,
          picture: null,
          credentials: [{ provider: found.provider, subject_id: 's-1', email: found.email, created_at: found.created_at }],
        },
        viewerId: 'user-admin',
        memberships: members.has(found.id)
          ? [{ account_id: 'acct-2222', role: members.get(found.id)!.role, is_current: 1, account: ACCOUNTS[0] }]
          : [],
        plans: PLANS,
        nameMaxLength: 100,
        features: entityFeatures('user', found.id),
      });
      return { status: 200, body };
    }
    const found = accounts.find((a) => a.id === entity[2]);
    if (!found) return { status: 404, body: notFoundPage(shell(), 'account') };
    const body = accountPage(shell(), {
      account: found,
      members: [...members.values()].map((m) => ({ ...m, user: USERS.find((u) => u.id === m.user_id) ?? null })),
      ...candidates,
      plans: PLANS,
      nameMaxLength: 100,
      features: entityFeatures('account', found.id),
    });
    return { status: 200, body };
  }

  await page.route(`${ORIGIN}/**`, async (route: Route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const apiPath = url.pathname.replace('/users/admin/api/', '');
    if (url.pathname === '/users/admin/' || /^\/users\/admin\/(users|accounts)\/[^/]+$/.test(url.pathname)) {
      const { status, body } = render(url.pathname);
      return route.fulfill({ status, contentType: 'text/html', headers: { 'Content-Security-Policy': ADMIN_PAGE_CSP }, body });
    }
    if (url.pathname === '/users/admin/admin.js') return route.fulfill({ contentType: 'text/javascript', body: ADMIN_SCRIPT });
    if (url.pathname === '/users/admin/admin.css') return route.fulfill({ contentType: 'text/css', body: ADMIN_STYLES });
    if (url.pathname === '/users/power-strip.js') return route.fulfill({ contentType: 'text/javascript', body: '' });
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: 'home' });
    if (!url.pathname.startsWith('/users/admin/api/')) return route.fulfill({ status: 404, body: 'Not found' });

    if (method !== 'GET') calls.push(`${method} ${apiPath}${route.request().postData() ? ' ' + route.request().postData() : ''}`);

    // The one thing a page reads from the API: more users for a picker, a part at a time.
    if (method === 'GET' && apiPath === 'users') {
      reads.push(`GET users${url.search}`);
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('limit') ?? PAGE);
      const matches = allUsers.filter((u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q));
      return route.fulfill({
        json: matches.slice(offset, offset + limit),
        headers: { 'X-Has-More': String(matches.length > offset + limit) },
      });
    }
    // Pages are rendered above; the API is asked for nothing else.
    if (method === 'GET') return route.fulfill({ status: 500, body: `A page asked the API for its content: ${apiPath}` });
    if (apiPath === 'users') return route.fulfill({ json: USERS });
    if (apiPath === 'accounts') return route.fulfill({ json: method === 'POST' ? { success: true, id: 'acct-2222' } : ACCOUNTS });
    if (apiPath === 'impersonate') return route.fulfill({ json: { success: true } });

    const user = apiPath.match(/^users\/([^/]+)$/);
    if (user) {
      const found = USERS.find((u) => u.id === user[1]);
      if (!found) return route.fulfill({ status: 404, body: 'Not Found' });
      if (method === 'GET') {
        return route.fulfill({
          json: {
            ...found,
            credentials: [{ provider: found.provider, subject_id: 's-1', email: found.email, created_at: found.created_at }],
          },
        });
      }
      return route.fulfill({ json: { success: true } });
    }
    const memberships = apiPath.match(/^users\/([^/]+)\/memberships$/);
    if (memberships) {
      return route.fulfill({
        json: members.has(memberships[1])
          ? [{ account_id: 'acct-2222', role: members.get(memberships[1])!.role, is_current: 1, account: ACCOUNTS[0] }]
          : [],
      });
    }
    const account = apiPath.match(/^accounts\/([^/]+)$/);
    if (account) {
      const found = ACCOUNTS.find((a) => a.id === account[1]);
      if (!found) return route.fulfill({ status: 404, body: 'Not Found' });
      return route.fulfill({ json: method === 'GET' ? found : { success: true } });
    }
    const memberList = apiPath.match(/^accounts\/([^/]+)\/members$/);
    if (memberList) {
      if (method === 'POST') {
        const { user_id, role } = route.request().postDataJSON();
        members.set(user_id, { user_id, role, joined_at: Date.now() });
        return route.fulfill({ json: { success: true } });
      }
      return route.fulfill({ json: [...members.values()].map((m) => ({ ...m, user: USERS.find((u) => u.id === m.user_id) ?? null })) });
    }
    const member = apiPath.match(/^accounts\/([^/]+)\/members\/([^/]+)$/);
    if (member) {
      if (method === 'DELETE') members.delete(member[2]);
      if (method === 'PATCH') members.get(member[2])!.role = route.request().postDataJSON().role;
      return route.fulfill({ json: { success: true } });
    }
    const list = apiPath.match(/^(users|accounts)\/([^/]+)\/features$/);
    if (list) return route.fulfill({ json: entityFeatures(list[1] === 'users' ? 'user' : 'account', list[2]) });
    const override = apiPath.match(/^(?:users|accounts)\/([^/]+)\/features\/(.+)$/);
    if (override && (method === 'PUT' || method === 'DELETE')) {
      if (method === 'PUT') overrides.add(`${override[1]}/${override[2]}`);
      else overrides.delete(`${override[1]}/${override[2]}`);
      return route.fulfill({ json: { success: true } });
    }
    return route.fulfill({ status: 404, body: 'Not found' });
  });

  const violations: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy|Content-Security-Policy/.test(message.text())) violations.push(message.text());
  });
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto(`${ORIGIN}/users/admin/${path}`);
  return { calls, violations, reads };
}
