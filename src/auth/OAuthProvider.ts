export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string | string[];
  token_type?: string;
  id_token?: string;
  /** atproto only: the DPoP private key (JWK JSON) the tokens are bound to. Stored only with apiAccess. */
  dpop_key?: string;
}

export interface UserProfile {
  id: string;
  email?: string;
  name?: string;
  picture?: string;
  verified_email?: boolean;
  /** atproto only: the user's handle (e.g. `alice.bsky.social`), distinct from the `id` (a DID). */
  handle?: string;
}

import type { Entitlements } from '../entitlements/types';
import type { StartupAPIEnv } from '../StartupAPIEnv';
import type { CookieManager } from '../CookieManager';
import { clearFlowCookie, flowExpired, readCookie, setFlowCookie } from './flowCookie';
import { fetchExternal } from '../externalFetch';
import { readJsonLimited, readTextPreview } from '../limitedBody';

/** Largest token or profile response we read from a login provider (Patreon's identity with its memberships is the biggest). */
const MAX_PROVIDER_RESPONSE_BYTES = 1024 * 1024;

/**
 * Per-request context handed to a provider's flow hooks. Carries everything needed to run an
 * authorization start or callback without the provider reaching back into the router.
 */
export interface AuthContext {
  request: Request;
  env: StartupAPIEnv;
  url: URL;
  /** Base URL provider redirect/callback URIs are built from, e.g. `https://host/users/auth`. */
  redirectBase: string;
  /** Pathname of `redirectBase`, e.g. `/users/auth`. */
  authPath: string;
  /** Configured users path, e.g. `/users/`. */
  usersPath: string;
  /** Effective origin (AUTH_ORIGIN override or request origin). */
  origin: string;
  cookieManager: CookieManager;
  /** Login session lifetime in ms, resolved from factory config. */
  sessionTtlMs: number;
  /**
   * The parameters of a flow start (`return_url`, atproto's `handle`): the fields of the POSTed form,
   * over the query string. Empty on other routes.
   */
  params: URLSearchParams;
  /**
   * A hash of the session this browser is logged in with, or null when it isn't. A flow records it at
   * the start, and the callback is accepted only in that same session (see `finishLogin`).
   */
  sessionBinding: string | null;
  /**
   * On a flow start: the name of the user this browser is logged in as (empty when the profile has
   * none), or null when it isn't. A start page uses it to say that continuing adds a login method.
   */
  viewerName: string | null;
}

/**
 * Result of a successful callback exchange: the token, the resolved user profile, where to send the
 * user next, and any extra cookies to emit (e.g. clearing transient flow state).
 */
export interface ExchangeResult {
  token: OAuthTokenResponse;
  profile: UserProfile;
  returnUrl: string | null;
  setCookies?: string[];
  /** The {@link AuthContext.sessionBinding} recorded when the flow started. */
  startedBy: string | null;
}

/** What a provider may need to know about the stored credential whose tokens it refreshes. */
export interface RefreshContext {
  /** The provider's id for the user (for atproto, the DID). */
  subject_id: string;
  /** The DPoP private key (JWK JSON) the tokens are bound to, when the provider binds them. */
  dpop_key?: string | null;
}

/** A provider endpoint answered with an HTTP error. */
export class OAuthHttpError extends Error {
  /** The OAuth error code from the response body (`invalid_grant`, `invalid_client`, ...), when there is one. */
  readonly oauthError: string | null;

  constructor(
    message: string,
    readonly status: number,
    body: string,
  ) {
    super(message);
    this.name = 'OAuthHttpError';
    let code: unknown = null;
    try {
      code = (JSON.parse(body) as { error?: unknown }).error;
    } catch {
      // Not JSON: no error code.
    }
    this.oauthError = typeof code === 'string' ? code : null;
  }

  /**
   * The provider refused the grant itself: the refresh token was revoked, expired or already used
   * (RFC 6749 section 5.2). Any other error, such as `invalid_client` after a mistyped client secret,
   * says nothing about the token, so it must not make us discard it.
   */
  get rejectsGrant(): boolean {
    return this.oauthError === 'invalid_grant';
  }
}

/** Prefix of the cookie holding the encrypted, browser-bound state of the classic OAuth2 flow (one per provider). */
export const STATE_COOKIE = '__Host-oauth_state';

/** Encrypted contents of the state cookie: which flow it belongs to, who started it, and where to go afterwards. */
interface OAuthStateCookie {
  provider: string;
  state: string;
  returnUrl: string | null;
  /** When the flow started (ms). */
  issuedAt: number;
  /** The session the flow was started in, see {@link AuthContext.sessionBinding}. */
  startedBy: string | null;
  /** PKCE code verifier, for providers that use PKCE. Never leaves this cookie until the code is redeemed. */
  verifier?: string;
}

/** The PKCE parameters a provider adds to its authorization URL (RFC 7636, always S256). */
export interface PkceChallenge {
  code_challenge: string;
  code_challenge_method: 'S256';
}

/** A fresh PKCE verifier and its S256 challenge. */
async function generatePkce(): Promise<{ verifier: string; challenge: PkceChallenge }> {
  const verifier = randomState(32);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const code_challenge = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return { verifier, challenge: { code_challenge, code_challenge_method: 'S256' } };
}

/** Cryptographically random base64url token. */
function randomState(byteLength = 32): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** Constant-time string comparison. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Parse the decrypted state cookie, or null when it is missing or malformed. */
function parseStateCookie(decrypted: string | null): OAuthStateCookie | null {
  if (!decrypted) return null;
  try {
    return JSON.parse(decrypted) as OAuthStateCookie;
  } catch {
    return null;
  }
}

/** An Error carrying an HTTP status for the auth error page. */
function httpError(message: string, status: number): Error & { status: number } {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

export abstract class OAuthProvider {
  protected clientId: string;
  protected clientSecret: string;
  protected redirectUri: string;
  public name: string;
  protected additionalScopes: string[];

  constructor(clientId: string, clientSecret: string, redirectUri: string, name: string, additionalScopes: string | string[] = []) {
    this.clientId = clientId.trim();
    this.clientSecret = clientSecret.trim();
    this.redirectUri = redirectUri.trim();
    this.name = name.trim();
    // Accept a single scope string or a list; buildScope() trims and dedupes.
    this.additionalScopes = Array.isArray(additionalScopes) ? additionalScopes : [additionalScopes];
  }

  /**
   * Merge a provider's required base scopes with the configured additional scopes,
   * preserving order and removing duplicates.
   */
  protected buildScope(defaultScopes: string[], separator = ' '): string {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const scope of [...defaultScopes, ...this.additionalScopes]) {
      const trimmed = scope.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        merged.push(trimmed);
      }
    }
    return merged.join(separator);
  }

  isMatch(path: string, authBasePath: string): boolean {
    return path === `${authBasePath}/${this.name}`;
  }

  isCallback(path: string, authBasePath: string): boolean {
    return path === `${authBasePath}/${this.name}/callback`;
  }

  abstract getIcon(): string;

  /**
   * Simple OAuth2 hooks used by the default {@link authorize}/{@link exchange}. Providers whose flow
   * fits the classic "redirect → code → token → profile" shape implement these. Providers with a
   * heavier flow (e.g. atproto's PKCE/DPoP/PAR) instead override {@link authorize}/{@link exchange}
   * and may leave these as the throwing defaults.
   */
  getAuthUrl(_state: string, _pkce?: PkceChallenge): string {
    throw new Error(`${this.name}: getAuthUrl is not implemented`);
  }

  /**
   * Whether the classic flow uses PKCE. True for a provider whose authorization server supports it:
   * the provider then puts the challenge it is given into {@link getAuthUrl} and the verifier into
   * {@link getToken}. With it, an authorization code is only worth something to the browser that
   * started the flow, so a code that leaks or is planted can't be redeemed.
   */
  protected usesPkce = false;

  async getToken(_code: string, _codeVerifier?: string): Promise<OAuthTokenResponse> {
    throw new Error(`${this.name}: getToken is not implemented`);
  }

  async getUserProfile(_token: string): Promise<UserProfile> {
    throw new Error(`${this.name}: getUserProfile is not implemented`);
  }

  /** Name of the cookie holding this provider's flow state. */
  flowCookieName(): string {
    return `${STATE_COOKIE}_${this.name}`;
  }

  /**
   * The page a GET to the start route shows, or null to send the browser to the login page. A GET
   * never starts a flow: only a POST from our own pages does (it passes the cross-origin check), so
   * another site can't start a login or a link in a visitor's browser.
   */
  renderStartPage(_ctx: AuthContext): Response | null {
    return null;
  }

  /**
   * Begin the authorization flow. Default: generate a random `state`, bind it to this browser in an
   * encrypted, HttpOnly cookie (together with the return_url), and redirect to {@link getAuthUrl}. The
   * callback only completes when the `state` it receives matches the cookie, so an attacker cannot make
   * a victim's browser complete a login (or link a credential) with the attacker's authorization code.
   * Providers needing async setup or custom request shapes override this and return their own Response.
   */
  async authorize(ctx: AuthContext): Promise<Response> {
    const state = randomState();
    const pkce = this.usesPkce ? await generatePkce() : null;
    const cookie: OAuthStateCookie = {
      provider: this.name,
      state,
      returnUrl: ctx.params.get('return_url'),
      issuedAt: Date.now(),
      startedBy: ctx.sessionBinding,
      ...(pkce ? { verifier: pkce.verifier } : {}),
    };
    const encrypted = await ctx.cookieManager.forPurpose('oauth-state').encrypt(JSON.stringify(cookie));
    const headers = new Headers({ Location: this.getAuthUrl(state, pkce?.challenge) });
    headers.append('Set-Cookie', setFlowCookie(this.flowCookieName(), encrypted));
    // 303: the browser follows a POST's redirect with a GET.
    return new Response(null, { status: 303, headers });
  }

  /**
   * Exchange a callback for a token and resolved profile. Default: verify `state` against the cookie set
   * by {@link authorize}, then {@link getToken} + {@link getUserProfile}. The return_url comes from the
   * cookie, never from the query string. Providers override this for custom token exchanges.
   */
  async exchange(ctx: AuthContext): Promise<ExchangeResult> {
    const code = ctx.url.searchParams.get('code');
    if (!code) throw httpError('Missing code', 400);

    const stateParam = ctx.url.searchParams.get('state');
    const encrypted = readCookie(ctx.request.headers.get('Cookie'), this.flowCookieName());
    const decrypted = encrypted ? await ctx.cookieManager.forPurpose('oauth-state').decrypt(encrypted) : null;
    const saved = parseStateCookie(decrypted);
    if (
      !stateParam ||
      !saved ||
      saved.provider !== this.name ||
      typeof saved.state !== 'string' ||
      !timingSafeEqual(saved.state, stateParam) ||
      flowExpired(saved.issuedAt)
    ) {
      throw httpError('Login could not be verified (state mismatch or expired). Please try logging in again.', 400);
    }

    // A PKCE provider's flow always carries a verifier: a cookie without one did not start here.
    if (this.usesPkce && (typeof saved.verifier !== 'string' || saved.verifier === '')) {
      throw httpError('Login could not be verified (state mismatch or expired). Please try logging in again.', 400);
    }

    const token = await this.getToken(code, this.usesPkce ? saved.verifier : undefined);
    const profile = await this.getUserProfile(token.access_token);
    return {
      token,
      profile,
      returnUrl: saved.returnUrl ?? null,
      setCookies: [clearFlowCookie(this.flowCookieName())],
      startedBy: saved.startedBy ?? null,
    };
  }

  /**
   * Serve any provider-specific auxiliary GET routes mounted under the auth base path (e.g. the atproto
   * client-metadata document). Default: not a provider route → null, so the router moves on.
   */
  async handleExtraRoute(_ctx: AuthContext): Promise<Response | null> {
    return null;
  }

  /**
   * Whether this provider produces entitlements (memberships / perks). Providers that gate access on
   * provider-specific conditions (e.g. Patreon) override this to return true. Default: false.
   */
  supportsEntitlements(): boolean {
    return false;
  }

  /**
   * Fetch the user's current entitlements using a valid access token. Returns the provider-specific
   * portion of the {@link Entitlements} shape (without `checked_at`/`source`, which the caller stamps).
   * Default: null (provider has no entitlements).
   */
  async fetchEntitlements(_accessToken: string): Promise<Partial<Entitlements> | null> {
    return null;
  }

  /**
   * Exchange a refresh token for a fresh access token. Providers that issue refresh tokens override
   * this. Default: null (no refresh support).
   */
  /**
   * Revoke a token at the provider (best-effort), so a token we delete stops working there too. Default:
   * nothing to call. Providers with a revocation endpoint override this.
   */
  async revokeToken(_token: string): Promise<void> {}

  /**
   * The provider's token endpoint for the refresh grant, or null when this provider's tokens are not
   * refreshed. Implementing this is all a classic provider needs: `refreshToken` below does the rest.
   */
  protected refreshEndpoint(): string | null {
    return null;
  }

  /**
   * Exchange a refresh token for a new token set (RFC 6749 section 6), the same request for every
   * provider. Returns null when the provider has no refresh support. Throws `OAuthHttpError` when the
   * provider answers with an error; `rejectsGrant` tells a refused refresh token from other failures.
   * Call it through `getValidAccessToken`, which makes sure one refresh runs at a time per credential.
   *
   * `credential` is the stored credential the token belongs to. The classic providers don't need it;
   * a provider with per-user endpoints or DPoP-bound tokens (atproto) does.
   */
  async refreshToken(refreshToken: string, _credential?: RefreshContext): Promise<OAuthTokenResponse | null> {
    const endpoint = this.refreshEndpoint();
    if (!endpoint) return null;
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    return this.fetchJson<OAuthTokenResponse>(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: params.toString(),
    });
  }

  protected async fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
    const response = await fetchExternal(url, options);
    if (!response.ok) {
      const text = await readTextPreview(response);
      throw new OAuthHttpError(`Failed to fetch ${url}: ${response.status} ${response.statusText} - ${text}`, response.status, text);
    }
    return readJsonLimited<T>(response, MAX_PROVIDER_RESPONSE_BYTES);
  }
}
