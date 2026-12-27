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
  await revokeTokens(env, providerConfigs, origin, usersPath, providerName, await readCredentialTokens(env, providerName, subjectId));
}

/**
 * The tokens stored for a credential, the refresh token first (revoking it ends the whole grant where
 * the provider supports that). For a caller that must revoke only after the credential is gone: read
 * them, remove the credential, then pass them to {@link revokeTokens}. Never log or return them.
 */
export async function readCredentialTokens(env: StartupAPIEnv, providerName: string, subjectId: string): Promise<string[]> {
  try {
    const credential = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName(providerName)).get(subjectId);
    return [credential?.refresh_token, credential?.access_token].filter((token): token is string => !!token);
  } catch (e) {
    console.error(`[tokens] Reading ${providerName} tokens to revoke failed`, e instanceof Error ? e.message : 'unknown error');
    return [];
  }
}

/** Revoke tokens at their provider. Best-effort, like {@link revokeCredentialTokens}. */
export async function revokeTokens(
  env: StartupAPIEnv,
  providerConfigs: ProviderConfigs,
  origin: string,
  usersPath: string,
  providerName: string,
  tokens: string[],
): Promise<void> {
  try {
    const provider = getProvider(env, computeRedirectBase(env, origin, usersPath), providerName, providerConfigs);
    if (!provider) return;
    for (const token of tokens) await provider.revokeToken(token);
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
