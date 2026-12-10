import type { StartupAPIEnv } from '../StartupAPIEnv';
import { computeRedirectBase, getProvider } from './providers';
import type { ProviderConfigs } from './providers';

/**
 * Revoke a stored credential's tokens at the provider before we delete our copy, so a removed login
 * method (or a deleted user) doesn't leave a working grant behind. Best-effort: a provider without a
 * revocation endpoint, or one that fails, never blocks the deletion.
 */
export async function revokeCredentialTokens(
  env: StartupAPIEnv,
  providerConfigs: ProviderConfigs,
  origin: string,
  usersPath: string,
  providerName: string,
  subjectId: string,
): Promise<void> {
  try {
    const provider = getProvider(env, computeRedirectBase(env, origin, usersPath), providerName, providerConfigs);
    if (!provider) return;
    const credential = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName(providerName)).get(subjectId);
    // The refresh token first: revoking it ends the whole grant where the provider supports that.
    for (const token of [credential?.refresh_token, credential?.access_token]) {
      if (token) await provider.revokeToken(token);
    }
  } catch (e) {
    console.error(`[tokens] Revoking ${providerName} tokens failed`, e);
  }
}

/** Revoke the tokens of every login method a user has (before deleting the user). */
export async function revokeUserTokens(
  env: StartupAPIEnv,
  providerConfigs: ProviderConfigs,
  origin: string,
  usersPath: string,
  userId: string,
): Promise<void> {
  try {
    const credentials: { provider: string; subject_id: string }[] = await env.USER.get(env.USER.idFromString(userId)).listCredentials();
    await Promise.all(
      credentials.map((c) => revokeCredentialTokens(env, providerConfigs, origin, usersPath, c.provider, String(c.subject_id))),
    );
  } catch (e) {
    console.error("[tokens] Revoking a deleted user's tokens failed", e);
  }
}
