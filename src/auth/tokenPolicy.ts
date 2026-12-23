import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { OAuthProvider } from './OAuthProvider';
import { createProviders } from './providers';
import type { ProviderConfigs } from './providers';

/**
 * Whether a provider's OAuth tokens are stored after login. Only when something will use them: the
 * provider's entitlements (refreshed with its tokens), or the app opting in with `apiAccess` to call the
 * provider's API on users' behalf. Everyone else's tokens are used once, to read the profile at login,
 * and never stored, so there is nothing to steal from storage or logs.
 */
export function keepsTokens(provider: OAuthProvider, providerConfigs: ProviderConfigs = {}): boolean {
  return provider.supportsEntitlements() || providerConfigs[provider.name]?.apiAccess === true;
}

/** Every provider StartupAPI knows, configured or not: a provider that isn't configured still has its stored tokens encrypted. */
export const KNOWN_PROVIDERS = ['google', 'twitch', 'patreon', 'atproto'];

/**
 * Tell each provider's CredentialDO whether it keeps tokens, so rows written before this policy (or
 * before a config change) are brought in line: plaintext tokens encrypted where they're kept or where the
 * provider isn't configured, cleared for configured providers that don't keep them. Cheap after the first run (a marker per CredentialDO); called once per isolate.
 */
export async function applyTokenPolicies(env: StartupAPIEnv, redirectBase: string, providerConfigs: ProviderConfigs = {}): Promise<void> {
  const providers = createProviders(env, redirectBase, providerConfigs);
  await Promise.all(
    KNOWN_PROVIDERS.map(async (name) => {
      const provider = providers.find((p) => p.name === name);
      // Not configured in this deployment: encrypt what is stored but delete nothing. A missing secret
      // or a config mistake must not wipe every user's tokens for good; only a configured provider
      // that doesn't keep tokens has them cleared.
      const keep = provider ? keepsTokens(provider, providerConfigs) : true;
      const { changed } = await env.CREDENTIAL.get(env.CREDENTIAL.idFromName(name)).applyTokenPolicy(keep);
      if (changed) console.log(`[tokens] ${name}: ${keep ? 'encrypted' : 'cleared'} stored tokens on ${changed} credentials`);
    }),
  );
}
