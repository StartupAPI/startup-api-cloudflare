import { z } from 'zod';

/**
 * Longest name a user may have set through the product, in characters. Shared by the API schemas and
 * the profile and admin forms; the account name limit is derived from it (see schemas/account.ts).
 */
export const USER_NAME_MAX_LENGTH = 100;

/** Longest email address an admin may type in: the limit for an address in SMTP. */
export const EMAIL_MAX_LENGTH = 254;

export const UserProfileSchema = z.object({
  id: z.string().optional(),
  name: z.coerce.string().optional(),
  email: z.string().nullable().optional(),
  picture: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  verified_email: z.coerce.boolean().optional(),
});

export type UserProfile = z.infer<typeof UserProfileSchema>;

/**
 * What a user may change about their own profile. Email, `verified_email` and `provider` come from the
 * login provider and the picture from the avatar endpoint, so none of them can be self-asserted here.
 * Unknown keys are rejected rather than silently dropped.
 */
export const ProfileSelfUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(USER_NAME_MAX_LENGTH),
  })
  .strict();

/**
 * What a system admin may change about a user. Same fields as the profile, with the name held to the
 * limit the forms use and the email checked to be an address. (Names that arrive from a login provider are stored as they come.)
 */
export const AdminUserUpdateSchema = UserProfileSchema.partial().extend({
  name: z.string().max(USER_NAME_MAX_LENGTH).optional(),
  // An address, or empty to remove it. (An email that arrives from a login provider is stored as it comes.)
  email: z
    .union([z.literal(''), z.string().max(EMAIL_MAX_LENGTH).email()])
    .nullable()
    .optional(),
});

export const SystemUserSchema = z.object({
  id: z.string(),
  name: z.coerce.string(),
  email: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  created_at: z.number().optional(),
});

export type SystemUser = z.infer<typeof SystemUserSchema>;
