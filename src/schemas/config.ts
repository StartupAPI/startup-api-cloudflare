import { z } from 'zod';
import { AccessPolicySchema } from './policy';
import { FeatureDeliverySchema, FeaturesConfigSchema } from './feature';
import type { StartupAPIEnv } from '../StartupAPIEnv';

/**
 * Zod schema + types for the StartupAPI configuration factory (see src/createStartupAPI.ts).
 *
 * Only non-secret behavior lives here — provider enablement, entitlement freshness, session lifetime,
 * access policy, plans and feature flags. Credentials/secrets stay in env. Every field is optional and falls back to
 * env-derived defaults, so `createStartupAPI()` with no config behaves like the previous package.
 */

/** Default login session lifetime (rolling window) when no `session.ttl` is configured. */
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * A human-friendly duration. Either a named-unit object (`{ days: 30 }`, `{ minutes: 15 }`, units are
 * summed) or a plain number of milliseconds (`86400000`). Use `durationToMs()` to normalize.
 */
export const DurationSchema = z.union([
  z.number().nonnegative(),
  z
    .object({
      days: z.number().nonnegative().optional(),
      hours: z.number().nonnegative().optional(),
      minutes: z.number().nonnegative().optional(),
      seconds: z.number().nonnegative().optional(),
      ms: z.number().nonnegative().optional(),
    })
    .strict(),
]);
export type Duration = z.infer<typeof DurationSchema>;

/** Normalize a Duration to milliseconds. A bare number is treated as ms; object units are summed. */
export function durationToMs(d: Duration): number {
  if (typeof d === 'number') return d;
  return (d.days ?? 0) * 86400000 + (d.hours ?? 0) * 3600000 + (d.minutes ?? 0) * 60000 + (d.seconds ?? 0) * 1000 + (d.ms ?? 0);
}

/** Periodic re-sync of entitlements via a scheduled() handler. `true`/`{ schedule }` on, off by default. */
/** A plain DNS host name: no scheme, port, path or wildcard. */
const HOST_NAME = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

const EntitlementCronSchema = z.union([z.boolean(), z.object({ schedule: z.string().optional() })]);

export const ProviderOptionsObjectSchema = z.object({
  /**
   * `false` turns the provider off, even when its credentials are in the environment (or, for atproto,
   * `ATPROTO_ENABLED` is set). Without it a provider is on when its credentials are present; `true`
   * adds nothing for Google, Twitch and Patreon, which can't work without them.
   */
  enabled: z.boolean().optional(),
  /** Extra OAuth scopes to request, on top of the provider's required base scopes. */
  scopes: z.union([z.string(), z.array(z.string())]).optional(),
  /**
   * Keep this provider's OAuth tokens after login (encrypted at rest) so the app can call the provider's
   * API on the user's behalf. Off by default: tokens are used once to read the profile and discarded.
   * Entitlement providers (Patreon) always keep theirs. For Google this also requests offline access
   * (a refresh token); for atproto it stores the DPoP key the tokens are bound to.
   */
  apiAccess: z.boolean().optional(),
  /** Patreon only: restrict entitlements to a single campaign id. */
  campaignId: z.string().optional(),
  /** atproto only: display name advertised in the client-metadata document. Default: "StartupAPI". */
  clientName: z.string().optional(),
  /** atproto only: override the PLC directory used to resolve did:plc identities. Default: https://plc.directory. */
  plcUrl: z.string().optional(),
  /** atproto only: override the DNS-over-HTTPS resolver used for handle resolution. */
  dohUrl: z.string().optional(),
  /**
   * atproto only: serve the OAuth client-metadata document at the domain root
   * (`/oauth-client-metadata.json`) and use that URL as the `client_id`. ON by default — atproto
   * authorization servers recognize this conventional path and show just your hostname on the consent
   * screen instead of the full metadata URL. Set `false` to keep the document (and the `client_id`)
   * under `USERS_PATH`, at `…/auth/atproto/client-metadata.json`.
   */
  useRootOAuthClientMetadata: z.boolean().optional(),
  /**
   * atproto only: use a client-metadata document you host yourself as the `client_id`, instead of the
   * one StartupAPI serves. A root-relative path (`/oauth-client-metadata.json`, resolved against the
   * auth origin) or an absolute `https://` URL. Requires `useRootOAuthClientMetadata: false`; StartupAPI
   * then keeps serving a reference copy under `USERS_PATH` for you to mirror at this URL.
   */
  customOAuthClientMetadataURL: z.string().min(1).optional(),
  /**
   * atproto only: handle autocomplete on the login form. A list of aggregator base URLs that answer
   * `app.bsky.actor.searchActorsTypeahead`, tried in order — a host that fails to answer is skipped
   * for the next. Default: `['https://public.api.bsky.app', 'https://typeahead.waow.tech']`. `false`
   * turns suggestions off (the form then sends nothing anywhere until it is submitted).
   *
   * An entry is a base URL, or `{ host, avatarHosts }` to say which hosts that aggregator's suggestion
   * avatars may load from (plain host names, such as `cdn.bsky.app`). The two default aggregators come
   * with `['cdn.bsky.app']`; another aggregator given as a bare URL gets none, so its suggestions show
   * without avatars until you list its hosts. An avatar from any other host is dropped, with a warning
   * in the logs that names the host. `avatarHosts: []` shows no avatars for that aggregator.
   */
  typeahead: z
    .union([
      z.literal(false),
      z
        .array(
          z.union([
            z.string().url(),
            z
              .object({
                host: z.string().url(),
                avatarHosts: z.array(z.string().regex(HOST_NAME, 'avatarHosts takes plain host names, such as cdn.bsky.app')).max(20),
              })
              .strict(),
          ]),
        )
        .min(1),
    ])
    .optional(),
  /**
   * Lazily re-check entitlements on the request hot path when the cache is older than this duration.
   * ON by default for entitlement providers — default 1 day for Patreon, 15 min otherwise. Pass a
   * Duration to tune the interval, or `false` to disable (e.g. rely on the webhook only).
   */
  entitlementTtl: z.union([DurationSchema, z.literal(false)]).optional(),
  /**
   * How long cached entitlements are still honored when they can't be refreshed (the provider is down,
   * or the user revoked the app): past the end of the paid period the provider reported, or past the
   * last successful check when it reported none. Default 3 days.
   */
  entitlementGrace: DurationSchema.optional(),
  /** Update entitlements from provider webhooks (Patreon only). Off by default. */
  entitlementWebhook: z.boolean().optional(),
  /** Periodically re-sync all of this provider's entitlements via a scheduled() handler. Off by default. */
  entitlementCron: EntitlementCronSchema.optional(),
});

/** Provider options with the cross-field checks the object schema cannot express. */
export const ProviderOptionsSchema = ProviderOptionsObjectSchema.superRefine((options, ctx) => {
  const custom = options.customOAuthClientMetadataURL?.trim();
  if (custom === undefined) return;
  // A self-hosted document and the root document would compete for the same URL; make the choice explicit.
  if (options.useRootOAuthClientMetadata !== false) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['customOAuthClientMetadataURL'],
      message: 'customOAuthClientMetadataURL requires useRootOAuthClientMetadata: false',
    });
  }
  // atproto client ids must be https:// URLs (http://localhost is the spec's dev-only exception).
  const isRootRelative = custom.startsWith('/') && !custom.startsWith('//');
  if (!isRootRelative && !custom.startsWith('https://') && !custom.startsWith('http://localhost')) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['customOAuthClientMetadataURL'],
      message: 'customOAuthClientMetadataURL must be a root-relative path (e.g. "/oauth-client-metadata.json") or an https:// URL',
    });
  }
});

export const SessionConfigSchema = z.object({
  /**
   * Login session lifetime as a Duration (default 30 days). The session is a rolling window — renewed
   * on activity once less than half remains. Independent of entitlement freshness.
   */
  ttl: DurationSchema.optional(),
});

/** What an `origin` resolver receives for each request. */
export interface OriginContext {
  request: Request;
  /** The incoming request's URL (a copy; changing it has no effect). */
  url: URL;
  env: StartupAPIEnv;
}

/**
 * Picks the origin's base URL for a request, for example from its hostname. Returning null or undefined
 * means this request has no origin: it gets a 404 and nothing is forwarded.
 */
export type OriginResolver = (ctx: OriginContext) => string | URL | null | undefined | Promise<string | URL | null | undefined>;

/**
 * Cross-site request forgery protection. State-changing requests (POST, PUT, PATCH, DELETE) from a
 * page on another origin are refused on the framework's own routes, and, when they carry a logged-in
 * session, on requests forwarded to the origin too.
 */
export const CsrfConfigSchema = z.object({
  /**
   * Refuse cross-origin state-changing requests to the origin when they carry a logged-in session,
   * since the origin would receive them with that visitor's identity headers. Defaults to true.
   */
  protect_origin: z.boolean().default(true),
  /**
   * Other origins whose pages may make state-changing requests as the logged-in visitor, e.g.
   * `'https://www.example.com'` for a frontend on a sibling subdomain. Scheme and host only. Applies to
   * requests forwarded to the origin; the framework's own routes accept only their own origin.
   */
  trusted_origins: z
    .array(
      z.string().refine(
        (value) => {
          try {
            return new URL(value).origin === value;
          } catch {
            return false;
          }
        },
        { message: "must be an origin such as 'https://www.example.com' (scheme and host, no path or trailing slash)" },
      ),
    )
    .default([]),
  /**
   * Origin paths that skip the check, in access-policy pattern syntax (`/pay/return`, `/hooks/*`),
   * for endpoints that expect a browser to post to them from another site.
   */
  exempt_paths: z.array(z.string()).default([]),
});

export type CsrfConfig = z.input<typeof CsrfConfigSchema>;

/** How many invitations an account's log keeps when the app sets nothing. */
export const INVITATION_LOG_SIZE_DEFAULT = 200;
/** The largest log an app can ask for: the log is read whole to show it. */
export const INVITATION_LOG_SIZE_MAX = 1000;

/** Account invitations. */
export const InvitationsConfigSchema = z
  .object({
    /**
     * How many invitations an account's log keeps and its list shows; older ones that are no longer
     * open are removed. It is also the most invitations an account can have open at one time, however
     * many open spots its plan leaves. Defaults to 200.
     */
    log_size: z.number().int().min(1).max(INVITATION_LOG_SIZE_MAX).default(INVITATION_LOG_SIZE_DEFAULT),
  })
  .strict();

export const StartupAPIConfigSchema = z.object({
  providers: z.record(z.string(), ProviderOptionsSchema).optional(),
  accessPolicy: AccessPolicySchema.optional(),
  session: SessionConfigSchema.optional(),
  // Plans are validated by the billing layer; accept an array passthrough here.
  plans: z.array(z.any()).optional(),
  /** Feature flags (specs/features.md). Plans grant them through their `features` list. */
  features: FeaturesConfigSchema.optional(),
  /** How resolved features reach the origin: the request header and, optionally, the HTML page. */
  featureDelivery: FeatureDeliverySchema.optional(),
  /**
   * Choose the origin per request instead of the fixed ORIGIN_URL, e.g. one deployment in front of
   * several origins by hostname. Requests are addressed to the returned URL, like ORIGIN_URL; an ORIGIN
   * service binding, when present, still carries them.
   */
  /** Cross-site request forgery protection for the framework routes and for requests to the origin. */
  csrf: CsrfConfigSchema.optional(),
  /**
   * `true` closes sign-up: a login with an identity no user has creates nobody and shows a "sign-ups
   * are closed" page. People who already have a user log in, and link more login methods, as before.
   * Off by default. Turn it on only after your own user exists: nobody can sign up while it is on.
   */
  registrationClosed: z.boolean().optional(),
  /** Account invitations: the size of an account's invitation log. */
  invitations: InvitationsConfigSchema.optional(),
  origin: z.custom<OriginResolver>((v) => typeof v === 'function', { message: 'origin must be a function' }).optional(),
});

export type ProviderOptions = z.infer<typeof ProviderOptionsSchema>;
export type SessionConfig = z.infer<typeof SessionConfigSchema>;
export type StartupAPIConfig = z.input<typeof StartupAPIConfigSchema>;

/** Normalized per-provider entitlement freshness after resolving the config forms and defaults. */
export interface ResolvedFreshness {
  ttl: { enabled: boolean; ms: number };
  graceMs: number;
  cron: { enabled: boolean; schedule: string };
  webhook: { enabled: boolean };
}
