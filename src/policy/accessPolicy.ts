import { AccessPolicySchema } from '../schemas/policy';
import type {
  AccessPolicyConfig,
  AccessPolicyResolved,
  AccessRule,
  AmbiguousPathOptions,
  Gate,
  Requirement,
  UnauthorizedAction,
} from '../schemas/policy';
import type { Entitlements } from '../entitlements/types';
import { providerEntitlementCheckers, providerSupportsEntitlements } from './entitlementCheckers';
import { Feature } from '../features/Feature';

/** Why a request path was refused before any rule was matched. */
export type PathRejection =
  | 'malformed_escape'
  | 'invalid_encoding'
  | 'encoded_percent'
  | 'semicolon'
  | 'encoded_slash'
  | 'double_slash'
  | 'backslash'
  | 'encoded_period'
  | 'control_character'
  | 'dot_segment';

export type PathReading = { ok: true; path: string } | { ok: false; reason: PathRejection };

/** A `%` that does not start a two-digit hex escape. */
const MALFORMED_ESCAPE = /%(?![0-9a-f]{2})/i;
/** C0 controls, DEL and the Unicode line/paragraph separators. */
function hasControlCharacter(path: string): boolean {
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

/**
 * Read a request path the one way every origin reads it, or refuse it.
 *
 * Servers disagree about encoded slashes, `;` path parameters, backslashes, doubled slashes and
 * double-encoding, so a path that uses them can mean one resource to this worker and another to the
 * origin behind it. Guessing a "most general" reading is what lets rules be bypassed; the established
 * practice is to refuse such paths instead. The rules here follow Spring Security's StrictHttpFirewall
 * (the same idea as Jakarta Servlet 6 URI canonicalization, Jetty's UriCompliance, Envoy's
 * `path_with_escaped_slashes_action` and Apache httpd's `AllowEncodedSlashes`):
 *
 * 1. On the path as received, refuse `%25`, `;` / `%3B`, `%2F`, `//`, `\` / `%5C`, `%2E`, and any `%`
 *    that is not a valid escape. Refusing `%25` is what rules out double-encoding: nothing that
 *    survives can decode twice.
 * 2. Decode once. Refuse invalid UTF-8, control characters, and `.` / `..` segments.
 *
 * `pathname` is expected to come from `new URL(request.url)`, which has already resolved plain and
 * `%2e` dot segments and turned `\` into `/`; the same URL is what gets forwarded to the origin.
 *
 * Each `allow` flag stops one kind of refusal for origins that really use that form. An allowed form is
 * then matched as it decodes (`%2F` as `/`, `//` as `/`), and it is on the site to make sure its origin
 * reads it the same way.
 */
export function readPath(pathname: string, allow: AmbiguousPathOptions = {}): PathReading {
  const refuse = (reason: PathRejection): PathReading => ({ ok: false, reason });

  if (MALFORMED_ESCAPE.test(pathname)) return refuse('malformed_escape');
  if (!allow.allow_encoded_percent && /%25/.test(pathname)) return refuse('encoded_percent');
  if (!allow.allow_semicolon && /;|%3b/i.test(pathname)) return refuse('semicolon');
  if (!allow.allow_encoded_slash && /%2f/i.test(pathname)) return refuse('encoded_slash');
  if (!allow.allow_double_slash && pathname.includes('//')) return refuse('double_slash');
  if (!allow.allow_backslash && /\\|%5c/i.test(pathname)) return refuse('backslash');
  if (!allow.allow_encoded_period && /%2e/i.test(pathname)) return refuse('encoded_period');

  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return refuse('invalid_encoding');
  }
  if (hasControlCharacter(path)) return refuse('control_character');
  if (path.split('/').some((segment) => segment === '.' || segment === '..')) return refuse('dot_segment');

  return { ok: true, path: path.replace(/\/{2,}/g, '/') };
}

/**
 * Why a configured pattern could never match, or null when it can. Patterns are compared with paths
 * as `readPath` returns them, so a pattern may only contain what such a path can contain: a form that
 * is refused in requests is an error in a pattern too, unless the same `allow` flag lets it through.
 */
export function unmatchablePattern(pattern: string, allow: AmbiguousPathOptions = {}): string | null {
  if (pattern.includes('%') && !allow.allow_encoded_percent) {
    return "contains '%'. Write the decoded character (patterns are matched against decoded paths), or set ambiguous_paths.allow_encoded_percent if paths really contain a literal '%'";
  }
  if (pattern.includes(';') && !allow.allow_semicolon) {
    return "contains ';', which is refused in request paths unless ambiguous_paths.allow_semicolon is set";
  }
  if (pattern.includes('\\') && !allow.allow_backslash) {
    return 'contains a backslash, which is refused in request paths unless ambiguous_paths.allow_backslash is set';
  }
  if (pattern.includes('//')) {
    return "contains '//'. Repeated slashes are refused in request paths, and matched as a single '/' when ambiguous_paths.allow_double_slash is set";
  }
  if (hasControlCharacter(pattern)) return 'contains a control character, which is always refused in request paths';
  if (pattern.split('/').some((segment) => segment === '.' || segment === '..')) {
    return "contains a '.' or '..' segment, which request paths never contain";
  }
  return null;
}

/** `/index.html` or `/index.htm` at the end of a path: the page a directory URL serves. */
const INDEX_FILE = /\/index\.html?$/;
/** A `.html` / `.htm` extension on the last segment (not a segment that is only the extension). */
const HTML_EXTENSION = /([^/])\.html?$/;

/**
 * The one spelling a rule compares, for paths that origins commonly serve as the same page: a trailing
 * `/` (Express, Rails, Laravel and most frameworks route `/special/` as `/special`), `/index.html`
 * (static hosts serve a directory's index at both), and a `.html` extension (static hosts and
 * `try_files $uri.html` setups serve `/special.html` as `/special`). `/special`, `/special/`,
 * `/special.html` and `/special/index.html` all become `/special`; `/index.html` becomes `/`.
 *
 * Used for matching only, on both the path and the pattern: the request still goes to the origin as
 * it was sent. Expects a path from `readPath` (decoded once, no `//`), lowercased.
 */
export function canonicalPath(path: string): string {
  let current = path;
  let previous: string;
  do {
    previous = current;
    current = current.replace(INDEX_FILE, '/').replace(HTML_EXTENSION, '$1');
    if (current.length > 1) current = current.replace(/\/+$/, '') || '/';
  } while (current !== previous);
  return current || '/';
}

/**
 * Match a single path pattern against a request path. Both are compared in their canonical form
 * (`canonicalPath`), so a rule covers every spelling of its page.
 * - `/`        → the homepage only
 * - `/foo/*`   → `/foo` and anything under `/foo/`
 * - `/foo`     → exact match
 */
export function matchPattern(pattern: string, path: string): boolean {
  return matchSpelling(canonicalPattern(pattern), canonicalPath(path));
}

/**
 * Match a pattern against the path exactly as written, with no aliases. For lists that waive a check
 * (the CSRF exemptions): widening those to other spellings would waive it for routes nobody listed.
 */
export function matchPatternExact(pattern: string, path: string): boolean {
  return matchSpelling(pattern, path);
}

function canonicalPattern(pattern: string): string {
  return pattern.endsWith('/*') ? canonicalPath(pattern.slice(0, -2) || '/').replace(/^\/$/, '') + '/*' : canonicalPath(pattern);
}

function matchSpelling(pattern: string, path: string): boolean {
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

    // A pattern that no request path can match would silently leave its paths to the default rule.
    for (const rule of parsed.rules) {
      const problem = unmatchablePattern(rule.pattern, parsed.ambiguous_paths);
      if (problem) throw new Error(`Access policy pattern '${rule.pattern}' can never match: it ${problem}`);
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

  /**
   * Resolve the rule that applies to a request path: first matching rule, else the default. Matching
   * is case-insensitive and runs on the path as read by `readPath`; a path that can't be read one way
   * is refused (`ok: false`) and must not be forwarded. With no rules every path gets the default, so
   * there is nothing a different reading could change and no path is refused.
   */
  static resolve(pathname: string): { ok: true; rule: AccessRule } | { ok: false; reason: PathRejection } {
    const cfg = AccessPolicy.config;
    if (!cfg) throw new Error('AccessPolicy not initialized');

    if (cfg.rules.length === 0) return { ok: true, rule: AccessPolicy.evaluate(pathname) };

    const reading = readPath(pathname, cfg.ambiguous_paths);
    if (!reading.ok) return reading;
    return { ok: true, rule: AccessPolicy.evaluate(reading.path) };
  }

  /** The rule for an already-read path (see `resolve`): first matching rule, else the default. */
  static evaluate(path: string): AccessRule {
    const cfg = AccessPolicy.config;
    if (!cfg) throw new Error('AccessPolicy not initialized');

    const lowered = path.toLowerCase();
    for (const rule of cfg.rules) {
      if (matchPattern(rule.pattern.toLowerCase(), lowered)) return rule;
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
