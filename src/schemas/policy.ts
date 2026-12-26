import { z } from 'zod';

/**
 * Zod schemas for the path-based access policy (see src/policy/accessPolicy.ts).
 *
 * A policy is an ordered list of rules mapping a URL path pattern to an access requirement, plus a
 * default requirement for unmatched paths. The requirement modes are provider-agnostic except for
 * `entitlement`, whose `condition` is provider-scoped and validated against the provider entitlement
 * checker registry at policy-init time.
 */

/**
 * Provider entitlement conditions. Currently only Patreon implements these; the engine rejects an
 * entitlement requirement whose provider has no registered checker.
 */
export const EntitlementConditionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('active_patron') }),
  z.object({ type: z.literal('benefit'), benefit_id: z.string() }),
  z.object({ type: z.literal('tier'), tier_id: z.string() }),
]);

export const RequirementSchema = z.discriminatedUnion('mode', [
  // Raw pass-through: no credential check, no identity resolution, no headers, no injection.
  z.object({ mode: z.literal('bypass') }),
  // Anyone; resolve session if present and forward identity/entitlement headers.
  z.object({ mode: z.literal('public') }),
  // Any logged-in user.
  z.object({ mode: z.literal('authenticated') }),
  // Provider-specific entitlement (e.g. Patreon active patron / benefit / tier).
  z.object({
    mode: z.literal('entitlement'),
    provider: z.string(),
    condition: EntitlementConditionSchema,
  }),
  // A feature flag enabled for the user (rolled-out features also allow anonymous visitors).
  z.object({ mode: z.literal('feature'), feature: z.string() }),
]);

/** Where a gate page body comes from. Exactly one of asset/origin. */
export const PageSourceSchema = z.union([
  // Served from the ASSETS binding; path is resolved like other assets (`/foo` -> foo.html).
  z.object({ asset: z.string() }),
  // Proxied from this path on ORIGIN_URL.
  z.object({ origin: z.string() }),
]);
export type PageSource = z.infer<typeof PageSourceSchema>;

/** Page(s) served in place when a requirement is not met (on_unauthorized: 'gate'). */
export const GateSchema = z.object({
  /** Shown to visitors who are NOT logged in. Required. */
  anonymous: PageSourceSchema,
  /** Shown to logged-in visitors who fail the requirement. Falls back to `anonymous` if omitted. */
  unentitled: PageSourceSchema.optional(),
  /** HTTP status for the served page. Default 200 (preserves typical explainer-page UX). */
  status: z.number().int().optional(),
});
export type Gate = z.infer<typeof GateSchema>;

export const UnauthorizedActionSchema = z.enum(['login', 'forbidden', 'upgrade', 'gate']);

export const RuleSchema = z.object({
  /** Path pattern: exact (`/special`), prefix (`/special/*`), or `/` for the homepage only. */
  pattern: z.string(),
  requirement: RequirementSchema,
  /** What to do when the requirement is not met. Defaults to 'login'. */
  on_unauthorized: UnauthorizedActionSchema.default('login'),
  /** Redirect target for the 'upgrade' action (e.g. a Patreon join page). */
  upgrade_url: z.string().optional(),
  /** Page(s) served in place for the 'gate' action. */
  gate: GateSchema.optional(),
});

/**
 * Path forms that are refused with a 400 because servers read them differently (see `readPath`). Set
 * a flag only when the origin really uses that form in its URLs.
 */
export const AmbiguousPathOptionsSchema = z.object({
  /** Let `;` and `%3B` through (path parameters such as `;jsessionid=`). */
  allow_semicolon: z.boolean().optional(),
  /** Let `%2F` through; it is matched as `/`. */
  allow_encoded_slash: z.boolean().optional(),
  /** Let `//` through; it is matched as `/`. */
  allow_double_slash: z.boolean().optional(),
  /** Let `\` and `%5C` through. */
  allow_backslash: z.boolean().optional(),
  /** Let `%25` through. This re-opens double-encoding for origins that decode twice. */
  allow_encoded_percent: z.boolean().optional(),
  /** Let `%2E` through. */
  allow_encoded_period: z.boolean().optional(),
  /** Let `%3F` and `%23` through; they are matched as `?` and `#`. */
  allow_encoded_delimiter: z.boolean().optional(),
  /** Let segments that end in `.` or a space through (Windows servers trim them). */
  allow_trailing_dot_or_space: z.boolean().optional(),
  /** Let characters through that case folding or Unicode normalization turns into others (`ı`, `ß`, fullwidth). */
  allow_ambiguous_unicode: z.boolean().optional(),
  /** Let `::$` and 8.3 short names such as `ADMINI~1` through (IIS resolves them to other files). */
  allow_windows_aliases: z.boolean().optional(),
  /** Let a script followed by more path through (`/app.php/x`). `/index.php/x` is always matched as `/x`. */
  allow_script_path_info: z.boolean().optional(),
});

export const AccessPolicySchema = z.object({
  rules: z.array(RuleSchema).default([]),
  /** Requirement applied to paths that match no rule. Defaults to 'authenticated' when omitted. */
  default: RequirementSchema.optional(),
  default_on_unauthorized: UnauthorizedActionSchema.default('login'),
  default_upgrade_url: z.string().optional(),
  /** Page(s) served in place for the 'gate' action on paths that match no rule. */
  default_gate: GateSchema.optional(),
  /** Which ambiguous path forms to let through instead of refusing them. All refused by default. */
  ambiguous_paths: AmbiguousPathOptionsSchema.default({}),
  /**
   * Also match each path in its alias form (trailing slash, index page, page extension, `/index.php/`
   * prefix; see canonicalPath). A request must then satisfy both the rule for its spelling and the rule
   * for its alias, so aliases only add requirements and never open a page. `false` matches spellings only.
   */
  aliases: z.boolean().default(true),
});

export type EntitlementCondition = z.infer<typeof EntitlementConditionSchema>;
export type Requirement = z.infer<typeof RequirementSchema>;
export type UnauthorizedAction = z.infer<typeof UnauthorizedActionSchema>;
export type AccessRule = z.infer<typeof RuleSchema>;
export type AmbiguousPathOptions = z.infer<typeof AmbiguousPathOptionsSchema>;
export type AccessPolicyConfig = z.input<typeof AccessPolicySchema>;
export type AccessPolicyResolved = z.output<typeof AccessPolicySchema>;
