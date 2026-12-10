import { z } from 'zod';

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
    name: z.string().trim().min(1).max(100),
  })
  .strict();

export const SystemUserSchema = z.object({
  id: z.string(),
  name: z.coerce.string(),
  email: z.string().nullable().optional(),
  provider: z.string().nullable().optional(),
  created_at: z.number().optional(),
});

export type SystemUser = z.infer<typeof SystemUserSchema>;
