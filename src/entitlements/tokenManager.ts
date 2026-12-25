import type { StartupAPIEnv } from '../StartupAPIEnv';
import { OAuthHttpError } from '../auth/OAuthProvider';
import type { OAuthProvider } from '../auth/OAuthProvider';
import { normalizeScope } from '../schemas/credential';

/** Refresh the access token this many ms before its actual expiry, to avoid edge-of-expiry failures. */
const EXPIRY_SKEW_MS = 60_000;

export interface StoredCredential {
  subject_id: string;
  user_id: string;
  access_token?: string | null;
  refresh_token?: string | null;
  expires_at?: number | null;
  scope?: string | null;
  profile_data?: Record<string, any> | null;
  created_at?: number | null;
}

/** How long to wait for a refresh another request has already started, and how often to look. */
const WAIT_FOR_OTHER_REFRESH_MS = 3_000;
const WAIT_STEP_MS = 250;

type Tokens = Pick<StoredCredential, 'access_token' | 'refresh_token' | 'expires_at'> & { dpop_key?: string | null };

/** The access token, when there is one and it is not expired or about to expire. */
function usableToken(credential: Tokens | null | undefined): string | null {
  if (!credential?.access_token) return null;
  const notExpired = !credential.expires_at || Date.now() < credential.expires_at - EXPIRY_SKEW_MS;
  return notExpired ? credential.access_token : null;
}

/**
 * Return a valid access token for a stored credential, refreshing it with the provider's refresh token
 * when it has expired (or is about to). This is the one place tokens are refreshed, for every provider
 * and every caller (login, lazy TTL refresh on a request, the cron re-sync, webhooks):
 *
 * - One refresh at a time per credential. A refresh token may only work once, so the provider's
 *   CredentialDO hands out a claim; a caller that doesn't get it waits for the holder's result.
 * - The holder reads the stored credential again before refreshing: the copy the caller passed in may
 *   predate a refresh that has just finished.
 * - Only the token columns are written back, so the stored entitlements and profile survive.
 * - When the provider refuses the refresh token itself (`invalid_grant`), the stored tokens are
 *   discarded: they can never work again, and the user gets new ones by logging in. Any other failure
 *   (network, provider outage, a wrong client secret) leaves them in place for the next attempt.
 *
 * Returns null when there is no usable token, so callers treat it as "entitlements unavailable"
 * instead of failing the request.
 */
export async function getValidAccessToken(
  env: StartupAPIEnv,
  provider: OAuthProvider,
  credential: StoredCredential,
): Promise<string | null> {
  const fresh = usableToken(credential);
  if (fresh) return fresh;

  if (!credential.refresh_token) {
    // No way to refresh; fall back to the existing token (may be stale) or give up.
    return credential.access_token ?? null;
  }

  const subjectId = credential.subject_id;
  const credentialStub = env.CREDENTIAL.get(env.CREDENTIAL.idFromName(provider.name));

  if (!(await credentialStub.claimTokenRefresh(subjectId))) {
    // Another request is refreshing this credential: use what it stores.
    for (let waited = 0; waited < WAIT_FOR_OTHER_REFRESH_MS; waited += WAIT_STEP_MS) {
      await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
      const stored = (await credentialStub.get(subjectId)) as Tokens | null;
      const token = usableToken(stored);
      if (token) return token;
      if (!stored?.refresh_token) return null; // the refresh token was refused and discarded
    }
    return null;
  }

  try {
    const stored = (await credentialStub.get(subjectId)) as Tokens | null;
    if (!stored) return null;
    const already = usableToken(stored);
    if (already) return already;
    if (!stored.refresh_token) return null;

    const refreshed = await provider.refreshToken(stored.refresh_token, { subject_id: subjectId, dpop_key: stored.dpop_key });
    if (!refreshed || !refreshed.access_token) {
      return stored.access_token ?? null;
    }

    // Refreshes come from providers too (for atproto, from a server anyone can run): same checks as at login.
    const scope = normalizeScope(refreshed.scope);
    await credentialStub.updateTokens(subjectId, {
      access_token: refreshed.access_token,
      // A provider that doesn't rotate refresh tokens sends none back: the old one stays valid.
      refresh_token: refreshed.refresh_token ?? stored.refresh_token,
      expires_at: refreshed.expires_in ? Date.now() + refreshed.expires_in * 1000 : null,
      ...(scope ? { scope } : {}),
    });

    return refreshed.access_token;
  } catch (e) {
    if (e instanceof OAuthHttpError && e.rejectsGrant) {
      console.warn(
        `[entitlements] ${provider.name} no longer accepts a stored refresh token; discarding the tokens until the user logs in again`,
      );
      await credentialStub.updateTokens(subjectId, { access_token: null, refresh_token: null, expires_at: null });
      return null;
    }
    // Never log the error itself: a provider's error body is not ours to trust with what it echoes back.
    const detail =
      e instanceof OAuthHttpError ? `HTTP ${e.status}${e.oauthError ? ` ${e.oauthError}` : ''}` : e instanceof Error ? e.name : 'error';
    console.error(`[entitlements] Token refresh failed for ${provider.name}: ${detail}`);
    return null;
  } finally {
    await credentialStub.releaseTokenRefresh(subjectId);
  }
}
