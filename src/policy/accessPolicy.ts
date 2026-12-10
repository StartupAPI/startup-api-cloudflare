import { AccessPolicySchema } from '../schemas/policy';
import type { AccessPolicyConfig, AccessPolicyResolved, AccessRule, Gate, Requirement, UnauthorizedAction } from '../schemas/policy';
import type { Entitlements } from '../entitlements/types';
import { providerEntitlementCheckers, providerSupportsEntitlements } from './entitlementCheckers';
import { Feature } from '../features/Feature';

/**
 * Match a single path pattern against a request path.
 * - `/`        → the homepage only
 * - `/foo/*`   → `/foo` and anything under `/foo/`
 * - `/foo`     → exact match
 */
/**
 * The form of a request path that access-policy rules are matched against. Origins disagree about how
 * to read a path (percent-decoding, `;` parameters, repeated slashes, `%2F`, letter case), so the
 * path is reduced to the most general reading any of them might take before matching: if *some*
 * origin could treat the request as `/premium/report`, the `/premium/*` rule applies to it.
 *
 * - percent-escapes are decoded (`/%70remium` → `/premium`), including `%2F`/`%5C` as slashes;
 * - `;`-parameters are dropped from each segment (`/premium;x/report` → `/premium/report`);
 * - dot segments are resolved and repeated slashes collapsed (`//premium` → `/premium`);
 * - letters are lower-cased (patterns are lower-cased too, so matching is case-insensitive).
 *
 * The request is still forwarded to the origin unchanged; this only decides which rule applies.
 */
/** Decode a run of percent-escapes as UTF-8, or byte by byte when it isn't valid UTF-8. */
function decodeEscapes(run: string): string {
  try {
    return decodeURIComponent(run);
  } catch {
    return run.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  }
}

export function policyPath(pathname: string): string {
  let path = pathname;
  // Decode repeatedly so double-encoding (`%2570`) can't hide a character either.
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(path); i++) {
    path = path.replace(/(?:%[0-9a-f]{2})+/gi, decodeEscapes);
  }
  path = path.replace(/\\/g, '/');
  path = path
    .split('/')
    .map((segment) => segment.split(';')[0])
    .join('/');
  path = path.replace(/\/{2,}/g, '/');
  // Resolve `.` / `..` segments with the URL parser (re-encoding is undone by decodeURI below).
  try {
    path = decodeURI(new URL(path.startsWith('/') ? path : `/${path}`, 'http://policy.invalid').pathname);
  } catch {
    // Malformed input: keep what we have; the remaining steps still apply.
  }
  return path.replace(/\/{2,}/g, '/').toLowerCase();
}

export function matchPattern(pattern: string, path: string): boolean {
  if (pattern === '/') return path === '/';
  if (pattern.endsWith('/*')) {
    const base = pattern.slice(0, -2);
    return path === base || path.startsWith(base + '/');
  }
  return path === pattern;
}

export type PolicyDecision =
  | { allow: true }
  | { allow: false; reason: 'unauthenticated' | 'not_entitled'; action: UnauthorizedAction; upgrade_url?: string; gate?: Gate };

function deny(reason: 'unauthenticated' | 'not_entitled', rule: AccessRule): PolicyDecision {
  return { allow: false, reason, action: rule.on_unauthorized, upgrade_url: rule.upgrade_url, gate: rule.gate };
}

/**
 * Decide whether a request satisfies a resolved rule, given the auth state and resolved entitlements.
 * `bypass`/`public` always allow; `authenticated` needs a logged-in user; `entitlement` dispatches the
 * condition through the provider checker registry; `feature` needs the feature in `ctx.features` (the
 * features resolved for the visitor — for anonymous visitors, only the rolled-out ones).
 *
 * Admin users (`ctx.isAdmin`) bypass the `authenticated` and `entitlement` requirements: identity has
 * already been resolved and headers forwarded by the time we get here, but the gate itself is skipped
 * so admins can reach those paths. `feature` requirements apply to admins too: a feature decides which
 * version of the app someone gets, and admins get features like everyone else (an admin can enable one
 * for themselves in the admin dashboard), so the gate stays consistent with `X-StartupAPI-Features`.
 */
export function evaluateAccess(
  rule: AccessRule,
  ctx: { authenticated: boolean; entitlements: Entitlements | null; isAdmin?: boolean; features?: ReadonlySet<string> },
): PolicyDecision {
  const req = rule.requirement;
  if (ctx.isAdmin && req.mode !== 'feature') return { allow: true };
  switch (req.mode) {
    case 'bypass':
    case 'public':
      return { allow: true };
    case 'authenticated':
      return ctx.authenticated ? { allow: true } : deny('unauthenticated', rule);
    case 'entitlement': {
      if (!ctx.authenticated) return deny('unauthenticated', rule);
      const checker = providerEntitlementCheckers[req.provider];
      const ok = checker ? checker(req.condition, ctx.entitlements) : false;
      return ok ? { allow: true } : deny('not_entitled', rule);
    }
    case 'feature': {
      if (ctx.features?.has(req.feature)) return { allow: true };
      return deny(ctx.authenticated ? 'not_entitled' : 'unauthenticated', rule);
    }
  }
}

/**
 * Static registry for the path-based access policy, initialized once at startup (mirrors the Plan
 * registry pattern). The default rule (for unmatched paths) falls back to `authenticated`.
 */
export class AccessPolicy {
  private static config: AccessPolicyResolved | null = null;

  static init(config: AccessPolicyConfig | undefined): void {
    const parsed = AccessPolicySchema.parse(config ?? {});

    // Validate that every entitlement requirement targets a provider that supports entitlements.
    const requirements: Requirement[] = [...parsed.rules.map((r) => r.requirement), ...(parsed.default ? [parsed.default] : [])];
    for (const req of requirements) {
      if (req.mode === 'entitlement' && !providerSupportsEntitlements(req.provider)) {
        throw new Error(
          `Access policy references an entitlement condition for provider '${req.provider}', which does not support entitlement conditions`,
        );
      }
      if (req.mode === 'feature' && !Feature.get(req.feature)) {
        throw new Error(`Access policy references unknown feature '${req.feature}'`);
      }
    }

    AccessPolicy.config = parsed;
  }

  static isInitialized(): boolean {
    return AccessPolicy.config !== null;
  }

  /** Reset state — intended for tests that re-init with different configs. */
  static reset(): void {
    AccessPolicy.config = null;
  }

  /** Resolve the rule that applies to a path: first matching rule, else the default. */
  static evaluate(path: string): AccessRule {
    const cfg = AccessPolicy.config;
    if (!cfg) throw new Error('AccessPolicy not initialized');

    const normalized = policyPath(path);
    for (const rule of cfg.rules) {
      if (matchPattern(policyPath(rule.pattern), normalized)) return rule;
    }

    return {
      pattern: '*',
      requirement: cfg.default ?? { mode: 'authenticated' },
      on_unauthorized: cfg.default_on_unauthorized,
      upgrade_url: cfg.default_upgrade_url,
      gate: cfg.default_gate,
    };
  }
}
