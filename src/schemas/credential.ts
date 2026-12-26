import { z } from 'zod';

export const CredentialSchema = z.object({
  provider: z.string(),
  subject_id: z.coerce.string(),
});

export const PublicCredentialSchema = z.object({
  provider: z.string(),
  subject_id: z.coerce.string(),
  email: z.string().optional(),
  created_at: z.number().optional(),
});

export type PublicCredential = z.infer<typeof PublicCredentialSchema>;

/** Longest scope string we keep; real ones are a few hundred characters. */
export const MAX_SCOPE_LENGTH = 4096;

/** A provider's scope as one space-separated string, or null when it isn't a short string or list of strings. */
export function normalizeScope(val: unknown): string | null | undefined {
  if (val === undefined) return undefined;
  let scope: unknown = val;
  if (Array.isArray(val)) {
    if (val.length > 256 || !val.every((s) => typeof s === 'string')) return null;
    // Check the length before joining, so a few huge strings aren't copied into a bigger one.
    if (val.reduce((total, s) => total + s.length + 1, 0) - 1 > MAX_SCOPE_LENGTH) return null;
    scope = val.join(' ');
  }
  return typeof scope === 'string' && scope.length <= MAX_SCOPE_LENGTH ? scope : null;
}

export const OAuthCredentialSchema = z.object({
  subject_id: z.coerce.string(),
  user_id: z.coerce.string(),
  access_token: z.string().nullable().optional(),
  refresh_token: z.string().nullable().optional(),
  /** atproto only: the DPoP private key (JWK JSON) the tokens are bound to; kept only with apiAccess. */
  dpop_key: z.string().nullable().optional(),
  expires_at: z.coerce.number().nullable().optional(),
  // Providers send scope as a string or a list of strings. It comes from token responses, which for
  // atproto come from a server anyone can run, so anything else (a huge array of non-strings would
  // make zod build one issue per element, GHSA-mrhx-c7xc-m3w5) is dropped before zod looks at it.
  scope: z.preprocess((val) => normalizeScope(val), z.string().nullable().optional()),
  profile_data: z.record(z.any()).nullable().optional(),
  created_at: z.number().optional(),
  updated_at: z.number().optional(),
});

export type OAuthCredential = z.input<typeof OAuthCredentialSchema>;
export type OAuthCredentialOutput = z.output<typeof OAuthCredentialSchema>;

/** Which login method to remove: the provider and the provider's id for the user, since a user can have two of one provider. */
export const DeleteCredentialSchema = z
  .object({
    provider: z.string().min(1).max(64),
    subject_id: z.string().min(1).max(2048),
  })
  .strict();
