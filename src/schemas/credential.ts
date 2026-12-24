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

export const OAuthCredentialSchema = z.object({
  subject_id: z.coerce.string(),
  user_id: z.coerce.string(),
  access_token: z.string().nullable().optional(),
  refresh_token: z.string().nullable().optional(),
  /** atproto only: the DPoP private key (JWK JSON) the tokens are bound to; kept only with apiAccess. */
  dpop_key: z.string().nullable().optional(),
  expires_at: z.coerce.number().nullable().optional(),
  scope: z
    .union([z.string(), z.array(z.string())])
    .transform((val) => (Array.isArray(val) ? val.join(' ') : val))
    .nullable()
    .optional(),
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
