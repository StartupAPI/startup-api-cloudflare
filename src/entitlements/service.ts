import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { OAuthProvider } from '../auth/OAuthProvider';
import type { Entitlements, EntitlementSource } from './types';
import { getValidAccessToken } from './tokenManager';
import type { StoredCredential } from './tokenManager';
import { OAuthHttpError } from '../auth/OAuthProvider';
import { noteProviderFailure, noteProviderSuccess, providerPaused } from './backoff';

/**
 * Fetch fresh entitlements for a credential and persist them to both the source of truth
 * (CredentialDO) and the hot-path cache (UserDO). Returns null when the provider has no entitlements,
 * the token can't be refreshed, or the provider call fails. Shared by login, lazy TTL, cron, webhook.
 */
export async function refreshEntitlements(
  env: StartupAPIEnv,
  provider: OAuthProvider,
  credential: StoredCredential,
  source: EntitlementSource,
): Promise<Entitlements | null> {
  if (!provider.supportsEntitlements()) return null;

  const token = await getValidAccessToken(env, provider, credential);
  if (!token) return null;

  // When the provider is asked, not when it answers: the stores keep the answer to the latest
  // question, so a slow refresh can't overwrite what a later one (the webhook, say) already stored.
  const askedAt = Date.now();
  const partial = await provider.fetchEntitlements(token);
  if (!partial) return null;

  const entitlements: Entitlements = {
    provider: provider.name,
    checked_at: askedAt,
    source,
    ...partial,
  };

  // Source of truth + write-through hot-path cache.
  const credStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider.name));
  await credStub.putEntitlements(credential.subject_id, entitlements as unknown as Record<string, any>);
  const userStub = env.USER.get(env.USER.idFromString(credential.user_id));
  const { written } = await userStub.setEntitlements(
    provider.name,
    credential.subject_id,
    entitlements as unknown as Record<string, any>,
    entitlements.checked_at,
  );
  if (!written) {
    // A later question was answered first. That answer is the current one; this one is out of date.
    const newer = await userStub.getEntitlements(provider.name, credential.subject_id);
    return usable(newer?.data);
  }

  return entitlements;
}

/** A provider answer that is about this user's grant, not about whether the provider is up. */
function isUserSpecificFailure(e: unknown): boolean {
  return e instanceof OAuthHttpError && (e.status === 400 || e.status === 401 || e.status === 403);
}

/**
 * Resolve the entitlements that apply to the current request. Reads the UserDO hot-path cache first.
 *
 * - Fresh (within the TTL, or with the TTL off, within the honored period): the cached value.
 * - Stale but still honored (the paid period plus grace is not over): the cached value at once, and a
 *   refresh in the background (`waitUntil`), so a slow or failing provider never holds up the page.
 * - Nothing usable (never checked, or the honored period is over): access is withheld, and the
 *   provider is asked on this request, so the answer applies right away when it comes.
 *
 * A refresh is attempted only when the user's retry schedule says one is due (a minute after a
 * failure, doubling up to an hour; see `backoff.ts`) and the provider is not paused. A user who
 * revoked the app, or whose provider is down, is therefore asked about at most once per period, on
 * any number of page loads, and gets access back by themselves once a refresh works again.
 */
export async function loadEntitlements(opts: {
  env: StartupAPIEnv;
  provider: OAuthProvider;
  // DurableObjectStub for the current user's UserDO (already opened by the proxy).
  userStub: {
    getEntitlements: (
      provider: string,
      subjectId: string,
    ) => Promise<{ data: any; checked_at: number; retry_at?: number | null; retry_count?: number } | null>;
    claimEntitlementRefresh: (provider: string, subjectId: string, now?: number) => Promise<{ claimed: boolean }>;
  };
  userId: string;
  subjectId: string;
  ttlEnabled: boolean;
  ttlMs: number;
  /** How long past `paid_through` (or past the last check, without one) a cached value that can't be refreshed is honored. */
  graceMs: number;
  /** Keeps a background refresh alive after the response is sent. Without it every refresh is awaited. */
  waitUntil?: (promise: Promise<unknown>) => void;
}): Promise<Entitlements | null> {
  const { env, provider, userStub, userId, subjectId, ttlEnabled, ttlMs, graceMs, waitUntil } = opts;
  if (!provider.supportsEntitlements()) return null;

  const now = Date.now();
  const row = await userStub.getEntitlements(provider.name, subjectId);
  // A row can exist with no answer in it: only the retry schedule of a refresh that never worked.
  const cached = row && row.data ? row : null;
  const honoredUntil = cached ? cachedEntitlementsHonoredUntil(cached, graceMs) : 0;
  // With the TTL off (webhook-only), the cache is trusted until it would lapse, then re-checked.
  const isFresh = cached && (ttlEnabled ? now - cached.checked_at < ttlMs : now < honoredUntil);
  if (isFresh) return usable(cached!.data);

  // Missing or stale. If no refresh works, the cached value is honored only up to the end of the paid
  // period plus the grace period: a user who revoked the app, so it can no longer check, must not
  // keep a lapsed membership's perks forever.
  const fallback = cached && now < honoredUntil ? usable(cached.data) : null;

  // Not this user's turn yet (checked without a write), or the provider is failing for everyone.
  if (row?.retry_at && now < row.retry_at) return fallback;
  if (providerPaused(provider.name, now)) return fallback;
  let claimed = false;
  try {
    ({ claimed } = await userStub.claimEntitlementRefresh(provider.name, subjectId, now));
  } catch (e) {
    console.error('[entitlements] could not take a refresh turn', e instanceof Error ? e.message : String(e));
  }
  if (!claimed) return fallback;

  const refresh = async (): Promise<Entitlements | null> => {
    try {
      const credStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider.name));
      const cred = await credStub.get(subjectId);
      if (!cred) return null;
      const refreshed = await refreshEntitlements(env, provider, { ...cred, user_id: cred.user_id ?? userId }, 'oauth');
      // An answer, or no usable token for this user: either way the provider itself is reachable
      // (or was not asked), so this says nothing against it.
      if (refreshed) noteProviderSuccess(provider.name);
      return refreshed;
    } catch (e) {
      console.error('[entitlements] refresh failed', e instanceof Error ? e.message : String(e));
      if (!isUserSpecificFailure(e)) noteProviderFailure(provider.name, subjectId, Date.now());
      return null;
    }
  };

  // Still honored: answer now with what we have, and let the refresh finish after the response.
  if (fallback && waitUntil) {
    waitUntil(refresh());
    return fallback;
  }
  return (await refresh()) ?? fallback;
}

/** A cached value as entitlements, or null when it records that they lapsed. */
function usable(data: any): Entitlements | null {
  return data && !data.lapsed ? (data as Entitlements) : null;
}

function hasPaidThrough(cached: { data: any }): boolean {
  return typeof cached.data?.paid_through === 'number' && Number.isFinite(cached.data.paid_through);
}

/**
 * Until when a cached value is honored without a successful refresh: the end of the paid period the
 * provider reported plus the grace period, or, when it reported none, the last successful check plus
 * the grace period.
 */
export function cachedEntitlementsHonoredUntil(cached: { data: any; checked_at: number }, graceMs: number): number {
  const anchor = hasPaidThrough(cached) ? Math.max(cached.data.paid_through, cached.checked_at) : cached.checked_at;
  return anchor + graceMs;
}

/**
 * Build the entitlement-related headers forwarded to the origin app. Always includes the
 * authenticated flag; adds the login provider and a compact JSON entitlement summary when present,
 * plus provider-namespaced convenience headers for Patreon.
 */
export function entitlementHeaders(authenticated: boolean, provider?: string, entitlements?: Entitlements | null): Record<string, string> {
  const headers: Record<string, string> = { 'X-StartupAPI-Authenticated': String(authenticated) };
  if (provider) headers['X-StartupAPI-Login-Provider'] = provider;
  if (entitlements) {
    headers['X-StartupAPI-Entitlements'] = JSON.stringify(entitlements);
    if (entitlements.patreon) {
      headers['X-StartupAPI-Patreon-Active'] = String(entitlements.patreon.is_active_patron);
      if (entitlements.patreon.entitled_tier_ids.length) {
        headers['X-StartupAPI-Patreon-Tiers'] = entitlements.patreon.entitled_tier_ids.join(',');
      }
      if (entitlements.patreon.entitled_benefit_ids.length) {
        headers['X-StartupAPI-Patreon-Benefits'] = entitlements.patreon.entitled_benefit_ids.join(',');
      }
    }
  }
  return headers;
}
