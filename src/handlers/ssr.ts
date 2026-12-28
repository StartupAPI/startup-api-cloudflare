import { escape as escapeHtml } from 'he';

import { StartupAPIEnv } from '../StartupAPIEnv';
import { ACCOUNT_NAME_MAX_LENGTH } from '../schemas/account';
import { USER_NAME_MAX_LENGTH } from '../schemas/user';
import { CookieManager } from '../CookieManager';
import { getUserFromSession, checkAndClearStaleSession, isAdmin, getActiveProviders } from './utils';
import type { ProviderConfigs } from '../auth/providers';
import { ATMOSPHERE_MARK_PATH } from '../auth/atmosphereMark';
import { Plan } from '../billing/Plan';
import { billingVisibleTo } from '../billing/visibility';
import { safeHtml, type SafeMarkup } from '../safeHtml';
import { ASSETS_USERS_DIR } from '../usersPath';
import { MAX_ASSET_PAGE_BYTES, readTextLimited } from '../limitedBody';
import { verifiedCurrentAccount } from '../accounts/membership';

export async function handleSSR(
  request: Request,
  env: StartupAPIEnv,
  url: URL,
  usersPath: string,
  cookieManager: CookieManager,
  providerConfigs: ProviderConfigs = {},
): Promise<Response> {
  const user = await getUserFromSession(request, env, cookieManager);
  if (!user) {
    return checkAndClearStaleSession(request, env, cookieManager, Response.redirect(url.origin + '/', 302));
  }

  const { id: doId, sessionId: _sessionId, profile: initialProfile, credential } = user;

  try {
    const id = env.USER.idFromString(doId);
    const userStub = env.USER.get(id);

    // Get HTML from assets
    const assetUrl = new URL(url.toString());
    assetUrl.pathname = ASSETS_USERS_DIR + url.pathname.slice(usersPath.length);
    const assetRequest = new Request(assetUrl.toString(), request);
    let assetResponse = await env.ASSETS.fetch(assetRequest);

    // Follow one level of redirect if needed (e.g. for canonical URLs)
    if (assetResponse.status === 301 || assetResponse.status === 302) {
      const location = assetResponse.headers.get('Location');
      if (location) {
        const followUrl = new URL(location, assetUrl.toString());
        const followRequest = new Request(followUrl.toString(), request);
        assetResponse = await env.ASSETS.fetch(followRequest);
      }
    }

    if (!assetResponse.ok) {
      return assetResponse;
    }

    const template = await readTextLimited(assetResponse, MAX_ASSET_PAGE_BYTES);

    const data: any = {
      valid: true,
      profile: { ...initialProfile },
      credential,
    };

    const image = await userStub.hasImage('avatar');
    if (image) {
      data.profile.picture = usersPath + 'me/avatar';
    } else {
      data.profile.picture = null;
    }

    data.is_admin = isAdmin({ id: doId, profile: data.profile, credential }, env);

    // Fetch memberships to find current account
    // Confirmed by the account: the user's own copy can still list an account they have left.
    const currentMembership = await verifiedCurrentAccount(env, doId);

    // Fetch credentials
    const credentials = await userStub.listCredentials();

    let account = null;
    let accountMembers = null;
    // Only the account's admins (and system admins) get the member list. Anyone else gets the names
    // of the admins, as people to ask, and nothing more about the other members: not in the markup,
    // not in a data attribute, not hidden with CSS.
    let adminNames: string[] = [];
    const seesMembers = !!currentMembership && (currentMembership.role === 1 || data.is_admin);
    if (currentMembership) {
      const accountId = env.ACCOUNT.idFromString(currentMembership.account_id);
      const accountStub = env.ACCOUNT.get(accountId);
      const accountInfo = await accountStub.getInfo();
      // Billing status is for the account's admins too; other members get the plan only.
      const billing = billingVisibleTo(await accountStub.getBillingInfo(), seesMembers);
      account = {
        ...accountInfo,
        billing,
        id: currentMembership.account_id,
        role: currentMembership.role,
      };
      // Fetch members only if it's the accounts page or if needed
      if (url.pathname.endsWith('/accounts.html') || url.pathname.endsWith('/accounts')) {
        if (seesMembers) accountMembers = await accountStub.getMembers(usersPath);
        else adminNames = await accountStub.getAdminNames();
      }
    }

    // Prepare SSR values
    const replacements: Record<string, string> = {
      plans_json: JSON.stringify(Plan.getAll()),
      users_path: usersPath,
      providers: getActiveProviders(env, providerConfigs).join(','),
      profile_json: JSON.stringify(data),
      credentials_json: JSON.stringify(credentials),
      profile_name: data.profile.name || 'Anonymous',
      profile_name_max_length: String(USER_NAME_MAX_LENGTH),
      account_name_max_length: String(ACCOUNT_NAME_MAX_LENGTH),
      profile_id: doId,
      profile_email: data.profile.email || '',
      profile_picture: data.profile.picture || '',
      profile_picture_display: data.profile.picture ? 'display: block;' : 'display: none;',
      profile_placeholder_display: data.profile.picture ? 'display: none;' : 'display: flex;',
      profile_remove_btn_display: data.profile.picture ? 'display: flex;' : 'display: none;',
      profile_provider_label: data.profile.provider
        ? `(from ${data.profile.provider.charAt(0).toUpperCase() + data.profile.provider.slice(1)})`
        : '',
      nav_account_display: account && (account.role === 1 || data.is_admin) ? 'display: block;' : 'display: none;',
      credentials_list_html: String(renderCredentialsList(credentials, data.credential)),
      link_credentials_html: String(renderLinkCredentialsList(getActiveProviders(env, providerConfigs), usersPath, url.href)),
    };

    if (account) {
      replacements['account_json'] = JSON.stringify(account);
      replacements['account_name'] = account.name || 'Account';
      replacements['account_id'] = account.id;

      const allPlans = Plan.getAll();
      if (allPlans.length <= 1) {
        replacements['account_plan_name'] = '';
      } else {
        replacements['account_plan_name'] = account.billing?.plan_details?.name || account.billing?.state?.plan_slug || 'free';
      }

      const accountAvatar = await env.ACCOUNT.get(env.ACCOUNT.idFromString(account.id)).getImage('avatar');
      const accountPicture = accountAvatar ? `${usersPath}api/me/accounts/${account.id}/avatar` : null;

      replacements['account_picture'] = accountPicture || '';
      replacements['account_picture_display'] = accountPicture ? 'display: block;' : 'display: none;';
      replacements['account_placeholder_display'] = accountPicture ? 'display: none;' : 'display: flex;';
      replacements['account_remove_btn_display'] = accountPicture ? 'display: flex;' : 'display: none;';

      const isAccountAdmin = account.role === 1 || data.is_admin;
      replacements['account_info_section_display'] = isAccountAdmin ? 'display: block;' : 'display: none;';
      replacements['account_members_section_display'] = isAccountAdmin ? 'display: block;' : 'display: none;';

      if (accountMembers) {
        replacements['account_members_json'] = JSON.stringify(accountMembers);
        replacements['account_members_list_html'] = String(renderAccountMembersList(accountMembers, doId));
      } else {
        replacements['account_members_json'] = '[]';
        replacements['account_members_list_html'] = isAccountAdmin ? String(safeHtml`<p>Loading members...</p>`) : '';
      }
      replacements['account_member_notice_html'] = isAccountAdmin ? '' : String(renderMemberNotice(adminNames));
    } else {
      replacements['account_member_notice_html'] = '';
      replacements['account_json'] = 'null';
      replacements['account_name'] = '';
      replacements['account_id'] = '';
      replacements['account_plan_name'] = '';
      replacements['account_picture'] = '';
      replacements['account_picture_display'] = 'display: none;';
      replacements['account_placeholder_display'] = 'display: flex;';
      replacements['account_remove_btn_display'] = 'display: none;';
      replacements['account_info_section_display'] = 'display: none;';
      replacements['account_members_section_display'] = 'display: none;';
      replacements['account_members_json'] = '[]';
      replacements['account_members_list_html'] = '';
    }

    return new Response(renderSSR(template, replacements), {
      headers: {
        'Content-Type': 'text/html',
      },
    });
  } catch (e) {
    console.error('[handleSSR] Error:', e instanceof Error ? e.message : String(e), e instanceof Error ? e.stack : '');
    return new Response(`Error rendering page: ${e instanceof Error ? e.message : String(e)}`, { status: 500 });
  }
}

/**
 * Fill `{{ssr:key}}` placeholders. Every value is HTML-escaped (names, emails, account names and JSON
 * blobs are user-controlled and land in text and attribute contexts) except keys ending in `_html`,
 * which are markup built by the render functions below with the auto-escaping `safeHtml` tag.
 */
export function renderSSR(template: string, replacements: Record<string, string>): string {
  return template.replace(/\{\{ssr:([a-z0-9_]+)\}\}/g, (match, key: string) => {
    const value = replacements[key];
    if (value === undefined) return match;
    return key.endsWith('_html') ? value : escapeHtml(value);
  });
}

/** Whether a listed login is the one this session was created with. */
function isCurrentLogin(c: { provider: string; subject_id: unknown }, current?: { provider?: string; subject_id?: unknown }): boolean {
  if (!current?.provider || c.provider !== current.provider) return false;
  return current.subject_id == null || String(c.subject_id) === String(current.subject_id);
}

function renderCredentialsList(credentials: any[], current?: { provider?: string; subject_id?: unknown }): SafeMarkup {
  if (!credentials || credentials.length === 0) {
    return safeHtml`<p>No credentials linked.</p>`;
  }

  return safeHtml`${credentials.map((c) => {
    const isCurrent = isCurrentLogin(c, current);
    const locked =
      isCurrent || credentials.length === 1
        ? safeHtml`disabled title="${isCurrent ? 'Cannot remove the method you are currently logged in with' : 'Cannot remove your last login method'}"`
        : '';
    return safeHtml`
      <div class="credential-item ${isCurrent ? 'active' : ''}">
        <div class="credential-info">
          <div class="provider-icon">
            ${getProviderIcon(c.provider)}
          </div>
          <div>
            <div style="font-weight: 600;">
              ${providerLabel(c.provider)}
              ${isCurrent ? safeHtml`<span class="current-badge">logged in</span>` : ''}
            </div>
            <div style="font-size: 0.8rem; color: #666;">${credentialIdentifier(c)}</div>
          </div>
        </div>
        <button class="remove-btn" data-provider="${c.provider}" data-subject-id="${c.subject_id}" data-label="${c.handle ? `@${c.handle}` : c.email || c.subject_id}" onclick="removeCredential(this.dataset)" ${locked}>
          Remove
        </button>
      </div>
    `;
  })}`;
}

/** Human-friendly provider name. atproto is branded "Atmosphere / ATproto"; others are capitalized. */
function providerLabel(provider: string): string {
  if (provider === 'atproto') return 'Atmosphere / ATproto';
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/**
 * The identifier shown under the provider name. atproto emphasizes the handle (larger, with an `@`)
 * and de-emphasizes the DID in parentheses.
 */
function credentialIdentifier(c: any): SafeMarkup {
  if (c.provider === 'atproto') {
    if (!c.handle) return safeHtml`${String(c.subject_id)}`;
    return safeHtml`<span style="font-size: 1.05rem; font-weight: 600;">@${String(c.handle)}</span> <span style="opacity: 0.6;">(${String(c.subject_id)})</span>`;
  }
  return safeHtml`${String(c.email || c.subject_id)}`;
}

/** The provider's logo, `size` pixels square, or nothing for a provider without one. */
function getProviderIcon(provider: string, size = 24): SafeMarkup | '' {
  if (provider === 'google') {
    return safeHtml`<svg viewBox="0 0 24 24" width="${size}" height="${size}"><path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" fill="#4285F4"/><path d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" fill="#34A853"/><path d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z" fill="#FBBC05"/><path d="M12 5.38c1.62 0 3.06.56 4.21 1.66l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" fill="#EA4335"/></svg>`;
  } else if (provider === 'twitch') {
    return safeHtml`<svg viewBox="0 0 24 24" width="${size}" height="${size}" class="twitch-icon"><path d="M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714z" fill="currentColor"/></svg>`;
  } else if (provider === 'patreon') {
    return safeHtml`<svg viewBox="0 0 24 24" width="${size}" height="${size}" class="patreon-icon"><path d="M14.82 2.41c3.96 0 7.18 3.24 7.18 7.21 0 3.96-3.22 7.18-7.18 7.18-3.97 0-7.21-3.22-7.21-7.18 0-3.97 3.24-7.21 7.21-7.21M2 21.6h3.5V2.41H2V21.6z" fill="currentColor"/></svg>`;
  } else if (provider === 'atproto') {
    return safeHtml`<svg viewBox="0 0 32 32" width="${size}" height="${size}" class="atproto-icon"><path fill-rule="evenodd" clip-rule="evenodd" d="${ATMOSPHERE_MARK_PATH}" fill="#4a8ad4"/></svg>`;
  }
  return '';
}

/**
 * The buttons that link another login method. Each is a form, not a link: a link starts only with a
 * POST from our own page (see handleAuth). atproto's start page is its handle form, which posts itself.
 */
function renderLinkCredentialsList(providers: string[], usersPath: string, returnUrl?: string): SafeMarkup {
  if (providers.length === 0) {
    return safeHtml``;
  }

  return safeHtml`${providers.map((provider) => {
    const label = safeHtml`${getProviderIcon(provider, 20)}
        ${provider.charAt(0).toUpperCase() + provider.slice(1)}`;
    if (provider === 'atproto') {
      const query = returnUrl ? `?return_url=${encodeURIComponent(returnUrl)}` : '';
      return safeHtml`
      <a href="${`${usersPath}auth/${provider}${query}`}" class="link-account-btn ${provider}">
        ${label}
      </a>
    `;
    }
    return safeHtml`
      <form method="POST" action="${`${usersPath}auth/${provider}`}" class="link-account-form">
        ${returnUrl ? safeHtml`<input type="hidden" name="return_url" value="${returnUrl}" />` : ''}
        <button type="submit" class="link-account-btn ${provider}">
          ${label}
        </button>
      </form>
    `;
  })}`;
}

/** What a member who is not an admin sees in place of the member list: who to ask, by name only. */
function renderMemberNotice(adminNames: string[]): SafeMarkup {
  return safeHtml`<section id="member-notice">
          <h2>Team Members</h2>
          <p>Only this account's admins can see the list of members and manage the account.</p>
          ${
            adminNames.length > 0
              ? safeHtml`<p>To change something, ask an admin:</p>
          <ul class="admin-contacts">${adminNames.map((name) => safeHtml`<li>${name}</li>`)}</ul>`
              : safeHtml`<p>To change something, ask one of the account's admins.</p>`
          }
        </section>`;
}

function renderAccountMembersList(members: any[], currentUserId: string): SafeMarkup {
  if (!members || members.length === 0) {
    return safeHtml`<p>No members found.</p>`;
  }

  return safeHtml`${members.map((m) => {
    const isSelf = m.user_id === currentUserId;
    const name = String(m.name ?? '');
    const userId = String(m.user_id);
    const avatarContent = m.picture
      ? safeHtml`<img src="${String(m.picture)}" class="member-avatar" alt="${name}" />`
      : safeHtml`<div class="member-avatar">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"></path>
                <circle cx="12" cy="7" r="4"></circle>
            </svg>
           </div>`;

    return safeHtml`
      <div class="member-item">
        <div class="member-info">
          ${avatarContent}
          <div class="member-details">
            <div class="member-name" title="${name}${isSelf ? ' (You)' : ''}"><span class="member-name-text">${name} ${isSelf ? '(You)' : ''}</span>${m.role === 1 ? safeHtml`<span class="admin-badge">admin</span>` : ''}</div>
            ${
              // Your own role can't be changed, and for an admin the badge already says it: no control.
              isSelf && m.role === 1
                ? ''
                : safeHtml`<div class="member-role">
              <select data-user-id="${userId}" onchange="updateRole(this.dataset.userId, this.value)" ${isSelf ? safeHtml`disabled title="You cannot change your own role"` : ''} class="role-select">
                <option value="0" ${m.role === 0 ? 'selected' : ''}>Member</option>
                <option value="1" ${m.role === 1 ? 'selected' : ''}>Admin</option>
              </select>
            </div>`
            }
          </div>
        </div>
        <button class="remove-btn" data-user-id="${userId}" onclick="removeMember(this.dataset.userId)" ${isSelf ? safeHtml`disabled title="You cannot remove yourself"` : ''}>
          Remove
        </button>
      </div>
    `;
  })}`;
}
