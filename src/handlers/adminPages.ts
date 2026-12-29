import { safeHtml, type SafeMarkup } from '../safeHtml';
import { EMAIL_MAX_LENGTH } from '../schemas/user';

/**
 * The system admin dashboard's pages, rendered on the server.
 *
 * Each function takes the data of one page and returns the whole document, so the first response
 * already holds everything the admin sees: no page asks an API for its content after loading. The
 * admin API (`<usersPath>admin/api/`) is for changes only; `admin.js` sends them and reloads the
 * page, so the server renders the new state.
 *
 * Every value is escaped by `safeHtml`. The pages carry no inline script and no `on*` attribute,
 * which the Content-Security-Policy below enforces (`script-src 'self'`).
 */

/** No inline script, no other origin: a value that escaped its escaping still could not run. */
export const ADMIN_PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const DAY_MS = 86_400_000;

export interface AdminShell {
  usersPath: string;
  /** Active login providers, for the power strip. */
  providers: string[];
  /** When the page is rendered; "3 days ago" is counted from it. */
  now: number;
}

export interface PlanView {
  slug: string;
  name: string;
}

export interface FeatureView {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  rolled_out_to_all_users: boolean;
  emergency_shutdown: boolean;
}

export interface FeatureOverview extends FeatureView {
  user_count: number;
  account_count: number;
}

/** A feature as it applies to one user or account. */
export interface EntityFeatureView extends FeatureView {
  /** Whether this user or account has an override. */
  override: boolean;
  /** Accounts: the plan that grants the feature, if one does. */
  plan?: PlanView | null;
  /** Users: their accounts that have the feature. */
  accounts?: { id: string; name: string | null }[];
}

export interface UserRow {
  id: string;
  name?: string | null;
  email?: string | null;
  provider?: string | null;
  created_at?: number | null;
  is_admin?: boolean;
}

export interface AccountRow {
  id: string;
  name?: string | null;
  plan?: string | null;
  member_count?: number | null;
  created_at?: number | null;
}

export interface DashboardView {
  /** One page of each list, newest first. */
  users: UserRow[];
  accounts: AccountRow[];
  /** Which page each list shows (from 1), and whether another follows. */
  userPage: number;
  accountPage: number;
  moreUsers: boolean;
  moreAccounts: boolean;
  /** Users the owner picker starts with, and whether there are more to search for. */
  candidates: UserRow[];
  moreCandidates: boolean;
  userQuery: string;
  accountQuery: string;
  plans: PlanView[];
  accountNameMaxLength: number;
  features: FeatureOverview[];
  totalUsers: number;
  totalAccounts: number;
}

export interface CredentialView {
  provider: string;
  subject_id: string;
  handle?: string | null;
  email?: string | null;
  created_at?: number | null;
}

export interface UserPageView {
  user: UserRow & { picture: string | null; credentials: CredentialView[] };
  /** The admin looking at the page. */
  viewerId: string;
  memberships: { account_id: string; role: number; is_current?: unknown; account: AccountRow | null }[];
  plans: PlanView[];
  nameMaxLength: number;
  features: EntityFeatureView[];
}

export interface AccountPageView {
  account: AccountRow;
  members: { user_id: string; role: number; joined_at?: number | null; picture?: string | null; user: UserRow | null }[];
  /** Users "Add a user" starts with, and whether there are more to search for. */
  candidates: UserRow[];
  moreCandidates: boolean;
  plans: PlanView[];
  nameMaxLength: number;
  features: EntityFeatureView[];
}

const adminUrl = (shell: AdminShell) => `${shell.usersPath}admin/`;
const userUrl = (shell: AdminShell, id: string) => `${adminUrl(shell)}users/${encodeURIComponent(id)}`;
const accountUrl = (shell: AdminShell, id: string) => `${adminUrl(shell)}accounts/${encodeURIComponent(id)}`;

const isoDate = (ms: number) => new Date(ms).toISOString();

/** A date the script may show in the admin's own time zone; without script it reads as UTC. */
function date(ms: number | null | undefined): SafeMarkup {
  if (!ms) return safeHtml`-`;
  return safeHtml`<time datetime="${isoDate(ms)}" data-format="date">${isoDate(ms).slice(0, 10)}</time>`;
}

function dateTime(ms: number): SafeMarkup {
  const iso = isoDate(ms);
  return safeHtml`<time datetime="${iso}" data-format="datetime">${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC</time>`;
}

function daysAgo(ms: number, now: number): string {
  const days = Math.max(0, Math.floor((now - ms) / DAY_MS));
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

function planName(plans: PlanView[], slug: string | null | undefined): string {
  return plans.find((p) => p.slug === slug)?.name ?? slug ?? '';
}

function planBadge(plans: PlanView[], slug: string | null | undefined): SafeMarkup {
  return slug
    ? safeHtml`<span class="label label-plan">${planName(plans, slug)}</span>`
    : safeHtml`<span class="label label-admin">NO PLAN</span>`;
}

function roleBadge(role: number): SafeMarkup {
  return role === 1 ? safeHtml`<span class="label label-admin">admin</span>` : safeHtml`<span class="label">user</span>`;
}

/**
 * The plan picker. With a single plan there is nothing to pick, so it is sent as a hidden field.
 *
 * When `selected` is not a configured plan (the account's plan was removed from the configuration),
 * nothing is chosen for the admin: the picker starts empty and is required, so saving the form can
 * never move the account to whichever plan happens to be first in the list.
 */
function planField(plans: PlanView[], id: string, label: string, selected: string): SafeMarkup {
  if (plans.length === 0) return safeHtml``;
  const known = plans.some((p) => p.slug === selected);
  if (known && plans.length === 1) return safeHtml`<input type="hidden" id="${id}" name="plan" value="${plans[0].slug}" />`;
  return safeHtml`
          <div class="form-group">
            <label for="${id}">${label}</label>
            <select id="${id}" name="plan" required>
              ${known ? '' : safeHtml`<option value="" selected disabled>Pick a plan ("${selected}" is not configured)</option>`}
              ${plans.map((p) => safeHtml`<option value="${p.slug}" ${p.slug === selected ? safeHtml`selected` : ''}>${p.name}</option>`)}
            </select>
          </div>`;
}

/**
 * A user picker: a list that starts with the newest users, and a search box. The list is rendered
 * here; when there are more users than it holds, `admin.js` asks the admin API for the ones that
 * match what is typed, and for the next part of a long result. Without script the list still works.
 */
function userPicker(
  options: { id: string; name: string; label: string; empty: string; required: boolean },
  users: UserRow[],
  more: boolean,
) {
  return safeHtml`
          <div class="form-group user-picker" data-user-picker>
            <label for="${options.id}">${options.label}</label>
            <input type="search" id="${options.id}-search" placeholder="Search users by name or email..." aria-label="Search users" autocomplete="off" data-picker-search />
            <select id="${options.id}" name="${options.name}" ${options.required ? safeHtml`required` : ''}>
              <option value="">${options.empty}</option>
              ${users.map((u) => safeHtml`<option value="${u.id}">${u.name || u.id} (${u.email || 'no email'})</option>`)}
            </select>
            <p class="picker-status muted" data-picker-status>${more ? `The ${users.length} newest users. Search to find others.` : ''}</p>
            <button type="button" class="secondary-btn" data-picker-more hidden>Load more</button>
          </div>`;
}

/** "Newer" and "Older" links under a list that is shown a page at a time. */
function pager(base: string, view: DashboardView, list: 'user' | 'account'): SafeMarkup {
  const page = list === 'user' ? view.userPage : view.accountPage;
  const more = list === 'user' ? view.moreUsers : view.moreAccounts;
  if (page === 1 && !more) return safeHtml``;
  const link = (to: number) => {
    const query = new URLSearchParams();
    if (view.userQuery) query.set('user_q', view.userQuery);
    if (view.accountQuery) query.set('account_q', view.accountQuery);
    const userPage = list === 'user' ? to : view.userPage;
    const accountPage = list === 'account' ? to : view.accountPage;
    if (userPage > 1) query.set('user_page', String(userPage));
    if (accountPage > 1) query.set('account_page', String(accountPage));
    const search = query.toString();
    return `${base}${search ? `?${search}` : ''}#${list}s-section`;
  };
  return safeHtml`
        <nav class="pager" id="${list}s-pager" aria-label="${list === 'user' ? 'Users' : 'Accounts'} pages">
          ${page > 1 ? safeHtml`<a rel="prev" href="${link(page - 1)}">&larr; Newer</a>` : safeHtml`<span class="muted">&larr; Newer</span>`}
          <span>Page ${page}</span>
          ${more ? safeHtml`<a rel="next" href="${link(page + 1)}">Older &rarr;</a>` : safeHtml`<span class="muted">Older &rarr;</span>`}
        </nav>`;
}

interface ApiFormOptions {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path under the admin API, built by the server. */
  path: string;
  success: string;
  failure: string;
  /** Asked before sending. */
  confirm?: string;
  /** Where to go afterwards; the page reloads when not set. */
  next?: string;
  /** Go to this prefix plus the `id` in the API's answer (a created account's page). */
  nextFromId?: string;
  className?: string;
}

/**
 * A form whose change `admin.js` sends to the admin API as JSON. The path and the messages are data
 * attributes: nothing here is script. Without script the form posts to the page, which answers 405.
 */
function apiForm(options: ApiFormOptions, body: SafeMarkup): SafeMarkup {
  return safeHtml`<form class="api-form ${options.className ?? ''}" method="post" data-method="${options.method}" data-path="${options.path}" data-success="${options.success}" data-failure="${options.failure}"${
    options.confirm ? safeHtml` data-confirm="${options.confirm}"` : ''
  }${options.next ? safeHtml` data-next="${options.next}"` : ''}${
    options.nextFromId ? safeHtml` data-next-from-id="${options.nextFromId}"` : ''
  }>${body}</form>`;
}

function featureStatusLabel(f: FeatureView): SafeMarkup {
  if (f.emergency_shutdown) return safeHtml`<span class="label label-down">down</span>`;
  if (f.rolled_out_to_all_users) return safeHtml`<span class="label label-all-users">all users</span>`;
  if (f.enabled) return safeHtml`<span class="label label-on">on</span>`;
  return safeHtml`<span class="label">off</span>`;
}

function featureDescription(f: FeatureView): SafeMarkup | '' {
  return f.description ? safeHtml`<span class="feature-description">${f.description}</span>` : '';
}

function percentOf(count: number, total: number): number {
  return total ? Math.floor((count * 10000) / total) / 100 : 0;
}

/** The whole document around a page's content. */
function adminDocument(shell: AdminShell, title: string, content: SafeMarkup): string {
  const base = adminUrl(shell);
  return String(safeHtml`<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${title}</title>
    <link rel="stylesheet" href="${base}admin.css" />
    <script src="${base}admin.js" defer></script>
    <script type="module" src="${shell.usersPath}power-strip.js" async></script>
  </head>
  <body data-users-path="${shell.usersPath}" data-api="${base}api/">
    <power-strip class="admin-power-strip" providers="${shell.providers.join(',')}">
      <svg viewBox="0 0 24 24" class="admin-power-strip-icon"><path d="M7 2v11h3v9l7-12h-4l4-8z" fill="#ffcc00" /></svg>
    </power-strip>

    <h1><a class="home-link" href="${base}">StartupAPI Admin</a></h1>
${content}
    <div id="toast" role="status"></div>
  </body>
</html>
`);
}

function featuresOverview(view: DashboardView): SafeMarkup | '' {
  if (view.features.length === 0) return '';
  return safeHtml`
      <section id="features-section">
        <h2>Features</h2>
        <table>
          <thead>
            <tr>
              <th>Enabled</th>
              <th>Feature</th>
              <th colspan="2">Rolled-out to</th>
            </tr>
          </thead>
          <tbody id="features-table">
            ${view.features.map((f) => {
              const allUsers = f.rolled_out_to_all_users;
              const userPercent = percentOf(f.user_count, view.totalUsers);
              const accountPercent = percentOf(f.account_count, view.totalAccounts);
              return safeHtml`
            <tr class="${f.enabled ? 'feature-enabled' : 'feature-disabled'}">
              <td>${featureStatusLabel(f)}</td>
              <td>${f.name}${featureDescription(f)}</td>
              <td${allUsers ? safeHtml` colspan="2"` : ''}>
                <label><input type="checkbox"${allUsers ? safeHtml` checked` : ''} disabled /> All users</label>
              </td>
              ${
                allUsers
                  ? ''
                  : safeHtml`<td>
                <div class="rollout">
                  <progress max="100" value="${userPercent}"></progress>
                  <span>${f.user_count} users (${userPercent}%)</span>
                  <progress max="100" value="${accountPercent}"></progress>
                  <span>${f.account_count} accounts (${accountPercent}%)</span>
                </div>
              </td>`
              }
            </tr>`;
            })}
          </tbody>
        </table>
      </section>`;
}

/** The dashboard: users, accounts and features. Rows link to the user and account pages. */
export function dashboardPage(shell: AdminShell, view: DashboardView): string {
  const base = adminUrl(shell);
  const defaultPlan = view.plans.some((p) => p.slug === 'free') ? 'free' : (view.plans[0]?.slug ?? '');
  const content = safeHtml`
    <div id="list-view">
      <section id="users-section">
        <h2>Users</h2>
        <form class="search-bar" method="get" action="${base}">
          <input type="text" id="user-search" name="user_q" value="${view.userQuery}" placeholder="Search users by name or email..." />
          <input type="hidden" name="account_q" value="${view.accountQuery}" />
          <button type="submit">Search</button>
        </form>
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>Name</th>
              <th>Email</th>
              <th>Provider</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody id="users-table">
            ${
              view.users.length
                ? view.users.map(
                    (u) => safeHtml`
            <tr>
              <td>${u.id.substring(0, 8)}...</td>
              <td>
                <div class="name-cell">
                  <a href="${userUrl(shell, u.id)}">${u.name || u.email || u.id}</a>
                  ${u.is_admin ? safeHtml`<span class="label label-admin">Admin</span>` : ''}
                </div>
              </td>
              <td>${u.email || '-'}</td>
              <td>${u.provider || '-'}</td>
              <td>${date(u.created_at)}</td>
            </tr>`,
                  )
                : safeHtml`<tr class="empty"><td colspan="5" class="muted">No users found</td></tr>`
            }
          </tbody>
        </table>
        ${pager(base, view, 'user')}
      </section>

      <section id="accounts-section">
        <div class="section-header">
          <h2>Accounts</h2>
          <button type="button" data-opens="create-account-modal">Create Account</button>
        </div>
        <form class="search-bar" method="get" action="${base}">
          <input type="hidden" name="user_q" value="${view.userQuery}" />
          <input type="text" id="account-search" name="account_q" value="${view.accountQuery}" placeholder="Search accounts by name..." />
          <button type="submit">Search</button>
        </form>
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>Name</th>
              <th>Plan</th>
              <th>Members</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody id="accounts-table">
            ${
              view.accounts.length
                ? view.accounts.map(
                    (a) => safeHtml`
            <tr>
              <td>${a.id.substring(0, 8)}...</td>
              <td><a href="${accountUrl(shell, a.id)}">${a.name || a.id}</a></td>
              <td>${planName(view.plans, a.plan) || '-'}</td>
              <td>${a.member_count || 0}</td>
              <td>${date(a.created_at)}</td>
            </tr>`,
                  )
                : safeHtml`<tr class="empty"><td colspan="5" class="muted">No accounts found</td></tr>`
            }
          </tbody>
        </table>
        ${pager(base, view, 'account')}
      </section>
${featuresOverview(view)}
    </div>

    <dialog id="create-account-modal">
      <h3>Create New Account</h3>
      ${apiForm(
        { method: 'POST', path: 'accounts', success: 'Account created', failure: 'Creation failed', nextFromId: `${base}accounts/` },
        safeHtml`
        <div class="form-group">
          <label for="create-account-name">Account Name</label>
          <input type="text" id="create-account-name" name="name" required placeholder="e.g. Acme Corp" maxlength="${view.accountNameMaxLength}" />
        </div>
        ${userPicker(
          { id: 'create-account-owner', name: 'ownerId', label: 'Initial Owner (Optional)', empty: '-- No Owner --', required: false },
          view.candidates,
          view.moreCandidates,
        )}
        ${planField(view.plans, 'create-account-plan', 'Initial Plan', defaultPlan)}
        <div class="modal-actions">
          <button type="button" class="secondary-btn" data-closes="create-account-modal">Cancel</button>
          <button type="submit">Create</button>
        </div>`,
      )}
    </dialog>`;
  return adminDocument(shell, 'Admin Dashboard', content);
}

/** Whether an override can change the feature: not when it is shut down, disabled, rolled out, or granted by the plan. */
function isFeatureEditable(f: EntityFeatureView, kind: 'user' | 'account'): boolean {
  if (f.emergency_shutdown || !f.enabled || f.rolled_out_to_all_users) return false;
  return !(kind === 'account' && f.plan);
}

function entityFeatures(shell: AdminShell, kind: 'user' | 'account', id: string, features: EntityFeatureView[]): SafeMarkup | '' {
  if (features.length === 0) return '';
  const intro =
    kind === 'user'
      ? safeHtml`
        <p>You can enable or remove particular features for this user.</p>
        <p class="muted">
          Keep in mind that if set for a user, it overrides account feature settings, so most of the time you might want to control features
          on the account level instead.
        </p>`
      : '';
  const items = features.map((f) => {
    const editable = isFeatureEditable(f, kind);
    const checked = f.rolled_out_to_all_users || f.override || (kind === 'account' && !!f.plan);
    let itemClass = '';
    let title = '';
    if (f.emergency_shutdown) {
      itemClass = 'shut-down';
      title = 'Feature is shut down due to emergency';
    } else if (!f.enabled) {
      itemClass = 'disabled';
      title = 'Feature is disabled';
    }

    let note: SafeMarkup | string = '';
    if (f.enabled && f.rolled_out_to_all_users) {
      note = '(Rolled out to all users)';
    } else if (f.enabled && kind === 'account' && f.plan) {
      note = safeHtml`(Enabled by subscription plan: ${f.plan.name})`;
    } else if (f.enabled && kind === 'user' && f.accounts && f.accounts.length > 0) {
      note = safeHtml`(Enabled in accounts: ${f.accounts.map((a, i) => safeHtml`${i > 0 ? ', ' : ''}<a href="${accountUrl(shell, a.id)}">${a.name || a.id}</a>`)})`;
    }

    return safeHtml`
          <div class="feature-item ${itemClass}" title="${title}">
            <label>
              <input type="checkbox" name="feature" value="${f.id}" data-override="${f.override ? '1' : '0'}"${checked ? safeHtml` checked` : ''}${
                editable ? '' : safeHtml` disabled`
              } />
              <span>${f.name} <span class="muted">${note}</span>${featureDescription(f)}</span>
            </label>
          </div>`;
  });
  const anyEditable = features.some((f) => isFeatureEditable(f, kind));
  return safeHtml`
      <section id="${kind}-features-section">
        <h3>Features</h3>${intro}
        <form class="features-form" method="post" data-path="${kind}s/${encodeURIComponent(id)}/features" data-success="Features updated" data-failure="Failed to update some features">
          <div id="${kind}-features-list">${items}</div>
          <button type="submit" class="save-features"${anyEditable ? '' : safeHtml` disabled`}>Update features</button>
        </form>
      </section>`;
}

/** A user's page, laid out like the PHP StartupAPI admin's user.php. */
export function userPage(shell: AdminShell, view: UserPageView): string {
  const { user } = view;
  const base = adminUrl(shell);
  const displayName = user.name || user.email || user.id;
  const apiPath = `users/${encodeURIComponent(user.id)}`;
  const isSelf = user.id === view.viewerId;
  const content = safeHtml`
    <div id="user-view">
      <a class="back-link" href="${base}">&larr; All users</a>
      <section>
        <div class="entity-header">
          <h2 id="user-title">
            ${user.picture ? safeHtml`<img class="avatar" src="${user.picture}" alt="" />` : ''}
            ${displayName}
            <span class="entity-id">(ID: ${user.id})</span>
            ${user.is_admin ? safeHtml`<span class="label label-admin">system admin</span>` : ''}
          </h2>
          <div class="entity-actions">
            ${apiForm(
              {
                method: 'POST',
                path: 'impersonate',
                success: 'Logged in as this user',
                failure: 'Impersonation failed',
                confirm: 'Are you sure you want to log in as this user?',
                next: '/',
              },
              safeHtml`<input type="hidden" name="user_id" value="${user.id}" /><button type="submit" id="user-impersonate"${
                isSelf ? safeHtml` disabled title="You are logged in as this user"` : ''
              }>Impersonate</button>`,
            )}
            ${apiForm(
              {
                method: 'DELETE',
                path: apiPath,
                success: 'User deleted',
                failure: 'Deletion failed',
                confirm: 'Are you sure you want to PERMANENTLY delete this user? All data will be lost.',
                next: base,
              },
              safeHtml`<button type="submit" class="danger-btn">Delete</button>`,
            )}
          </div>
        </div>
        <p id="user-email">${
          user.email ? safeHtml`&#9993; <a href="mailto:${user.email}">${user.email}</a>` : safeHtml`<span class="muted">No email</span>`
        }</p>
        <p id="user-registered">${
          user.created_at
            ? safeHtml`<b>Registered:</b> ${dateTime(user.created_at)} <span class="label">${daysAgo(user.created_at, shell.now)}</span>`
            : ''
        }</p>
        <p id="user-provider">${user.provider ? safeHtml`<b>Signed up with:</b> ${user.provider}` : ''}</p>
      </section>

      <section>
        <h3>Profile</h3>
        ${apiForm(
          { method: 'PUT', path: apiPath, success: 'User updated', failure: 'Update failed', className: 'inline-form' },
          safeHtml`
          <div class="form-group">
            <label for="edit-user-name">Name</label>
            <input type="text" id="edit-user-name" name="name" value="${user.name ?? ''}" maxlength="${view.nameMaxLength}" />
          </div>
          <div class="form-group">
            <label for="edit-user-email">Email</label>
            <input type="email" id="edit-user-email" name="email" value="${user.email ?? ''}" maxlength="${EMAIL_MAX_LENGTH}" />
          </div>
          <button type="submit">Save</button>`,
        )}
      </section>

      <section>
        <h3>Authentication Credentials</h3>
        <ul class="credentials" id="user-credentials">
          ${
            user.credentials.length
              ? user.credentials.map(
                  (c) =>
                    safeHtml`<li><b>${c.provider}:</b> ${c.handle || c.email || c.subject_id}${
                      c.created_at ? safeHtml` <span class="muted">(added ${date(c.created_at)})</span>` : ''
                    }</li>`,
                )
              : safeHtml`<li class="muted">None</li>`
          }
        </ul>
      </section>

      <section>
        <h3>Accounts</h3>
        <table>
          <thead>
            <tr>
              <th>Account</th>
              <th>Role</th>
              <th>Plan</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="user-accounts-table">
            ${
              view.memberships.length
                ? view.memberships.map(
                    (m) => safeHtml`
            <tr>
              <td><a href="${accountUrl(shell, m.account_id)}">${m.account?.name || m.account_id}</a></td>
              <td>${roleBadge(m.role)} ${m.is_current ? safeHtml`<span class="label label-current">current</span>` : ''}</td>
              <td>${planBadge(view.plans, m.account?.plan)}</td>
              <td>
                <div class="row-actions">
                  ${apiForm(
                    {
                      method: 'DELETE',
                      path: `accounts/${encodeURIComponent(m.account_id)}/members/${encodeURIComponent(user.id)}`,
                      success: 'Removed from the account',
                      failure: 'Failed to remove from the account',
                      confirm: 'Are you sure you want to remove this user from the account?',
                    },
                    safeHtml`<button type="submit" class="secondary-btn">Remove</button>`,
                  )}
                </div>
              </td>
            </tr>`,
                  )
                : safeHtml`<tr class="empty"><td colspan="4" class="muted">Not a member of any account</td></tr>`
            }
          </tbody>
        </table>
      </section>
${entityFeatures(shell, 'user', user.id, view.features)}
    </div>`;
  return adminDocument(shell, `${displayName} – Admin`, content);
}

/** An account's page, laid out like the PHP StartupAPI admin's account.php. */
export function accountPage(shell: AdminShell, view: AccountPageView): string {
  const { account } = view;
  const base = adminUrl(shell);
  const displayName = account.name || account.id;
  const apiPath = `accounts/${encodeURIComponent(account.id)}`;
  const content = safeHtml`
    <div id="account-view">
      <a class="back-link" href="${base}">&larr; All accounts</a>
      <section>
        <div class="entity-header">
          <h2 id="account-title">
            Account: ${displayName}
            <span class="entity-id">(ID: ${account.id})</span>
          </h2>
          <div class="entity-actions">
            ${apiForm(
              {
                method: 'DELETE',
                path: apiPath,
                success: 'Account deleted',
                failure: 'Deletion failed',
                confirm: 'Are you sure you want to PERMANENTLY delete this account? All data will be lost.',
                next: base,
              },
              safeHtml`<button type="submit" class="danger-btn">Delete</button>`,
            )}
          </div>
        </div>
        <p id="account-plan"><b>Current plan:</b> ${planBadge(view.plans, account.plan)}</p>
        <p id="account-created">${
          account.created_at
            ? safeHtml`<b>Created:</b> ${dateTime(account.created_at)} <span class="label">${daysAgo(account.created_at, shell.now)}</span>`
            : ''
        }</p>
      </section>

      <section>
        <h3>Edit Account</h3>
        ${apiForm(
          { method: 'PUT', path: apiPath, success: 'Account updated', failure: 'Update failed', className: 'inline-form' },
          safeHtml`
          <div class="form-group">
            <label for="edit-account-name">Name</label>
            <input type="text" id="edit-account-name" name="name" value="${account.name ?? ''}" maxlength="${view.nameMaxLength}" />
          </div>
          ${planField(view.plans, 'edit-account-plan', 'Plan', account.plan || 'free')}
          <button type="submit">Save</button>`,
        )}
      </section>

      <section>
        <h3>Account Users</h3>
        <table>
          <thead>
            <tr>
              <th>User</th>
              <th>Role</th>
              <th>Joined</th>
              <th></th>
            </tr>
          </thead>
          <tbody id="account-members-table">
            ${
              view.members.length
                ? view.members.map((m) => {
                    const name = m.user ? m.user.name || m.user.email || m.user_id : m.user_id;
                    const nextRole = m.role === 1 ? 0 : 1;
                    const memberPath = `${apiPath}/members/${encodeURIComponent(m.user_id)}`;
                    return safeHtml`
            <tr>
              <td>
                <div class="name-cell">
                  ${m.picture ? safeHtml`<img class="avatar" src="${m.picture}" alt="" loading="lazy" />` : ''}
                  <a href="${userUrl(shell, m.user_id)}">${name}</a>
                </div>
              </td>
              <td>${roleBadge(m.role)}</td>
              <td>${date(m.joined_at)}</td>
              <td>
                <div class="row-actions">
                  ${apiForm(
                    { method: 'PATCH', path: memberPath, success: 'Role updated', failure: 'Failed to update the role' },
                    safeHtml`<input type="hidden" name="role" value="${nextRole}" data-number /><button type="submit" class="secondary-btn">${
                      nextRole === 1 ? 'Make admin' : 'Make user'
                    }</button>`,
                  )}
                  ${apiForm(
                    {
                      method: 'DELETE',
                      path: memberPath,
                      success: 'Removed from the account',
                      failure: 'Failed to remove from the account',
                      confirm: 'Are you sure you want to remove this user from the account?',
                    },
                    safeHtml`<button type="submit" class="secondary-btn">Remove</button>`,
                  )}
                </div>
              </td>
            </tr>`;
                  })
                : safeHtml`<tr class="empty"><td colspan="4" class="muted">No users in this account</td></tr>`
            }
          </tbody>
        </table>
        <h4>Add a user</h4>
        ${apiForm(
          {
            method: 'POST',
            path: `${apiPath}/members`,
            success: 'User added',
            failure: 'Failed to add the user',
            className: 'inline-form',
          },
          safeHtml`
          ${userPicker(
            { id: 'add-member-user', name: 'user_id', label: 'User', empty: '-- Select User --', required: true },
            view.candidates,
            view.moreCandidates,
          )}
          <div class="form-group narrow">
            <label for="add-member-role">Role</label>
            <select id="add-member-role" name="role" data-number>
              <option value="0">User</option>
              <option value="1">Admin</option>
            </select>
          </div>
          <button type="submit">Add</button>`,
        )}
      </section>
${entityFeatures(shell, 'account', account.id, view.features)}
    </div>`;
  return adminDocument(shell, `${displayName} – Admin`, content);
}

/** Shown with status 404 for an id that names no user or account, or is not an id at all. */
export function notFoundPage(shell: AdminShell, kind: 'user' | 'account'): string {
  const base = adminUrl(shell);
  const content =
    kind === 'user'
      ? safeHtml`
    <div id="user-view">
      <a class="back-link" href="${base}">&larr; All users</a>
      <section><h2 id="user-title">User not found</h2></section>
    </div>`
      : safeHtml`
    <div id="account-view">
      <a class="back-link" href="${base}">&larr; All accounts</a>
      <section><h2 id="account-title">Account not found</h2></section>
    </div>`;
  return adminDocument(shell, 'Not found – Admin', content);
}
