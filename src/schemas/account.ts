import { z } from 'zod';
import { USER_NAME_MAX_LENGTH } from './user';

/** What follows the owner's name in the name of the personal account created for a new user. */
const PERSONAL_ACCOUNT_SUFFIX = "'s Account";

/**
 * Longest account name, in characters. Derived from the user name limit so the personal account of a
 * user with the longest allowed name ("<name>'s Account") always fits. The single source for every
 * place that limits it: the API schemas below, the stored value in AccountDO and the `maxlength` of
 * the account forms.
 */
export const ACCOUNT_NAME_MAX_LENGTH = USER_NAME_MAX_LENGTH + PERSONAL_ACCOUNT_SUFFIX.length;

/**
 * Name of the personal account created for a new user. A name within the user limit is kept whole;
 * a longer one (login providers can send any length) is cut so the result still fits.
 */
export function personalAccountName(owner: string): string {
  return owner.slice(0, USER_NAME_MAX_LENGTH) + PERSONAL_ACCOUNT_SUFFIX;
}

export const AccountInfoSchema = z.object({
  id: z.string().optional(),
  name: z.string().nullable().optional(),
  plan: z.string().optional(),
  personal: z.boolean().optional(),
  billing: z.record(z.any()).optional(),
});

export type AccountInfo = z.infer<typeof AccountInfoSchema>;

/**
 * What an account admin may change about their own account. The plan, billing and `personal` flag are
 * deliberately absent: plans change only through the payment engine or the system-admin API, so a
 * user can't grant themselves a paid plan. Unknown keys are rejected rather than silently dropped.
 */
export const AccountSelfUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(ACCOUNT_NAME_MAX_LENGTH),
  })
  .strict();

export const MemberSchema = z.object({
  user_id: z.string(),
  role: z.number(),
  joined_at: z.number().optional(),
  name: z.string().optional(),
  picture: z.string().nullable().optional(),
});

export type Member = z.infer<typeof MemberSchema>;

/** A role as a caller may set it: member (0) or admin (1), nothing else. */
const RoleSchema = z.union([z.literal(0), z.literal(1)]);

/** Body of a role change by an account admin: the role and nothing else. */
export const MemberRoleUpdateSchema = z.object({ role: RoleSchema }).strict();

/** Body of a system admin adding a member directly. */
export const MemberAddSchema = z.object({ user_id: z.string().min(1), role: RoleSchema }).strict();

export const SystemAccountSchema = z.object({
  id: z.string().optional(),
  name: z.string().max(ACCOUNT_NAME_MAX_LENGTH),
  plan: z.string().optional(),
  member_count: z.number().optional(),
  created_at: z.number().optional(),
  ownerId: z.string().optional(),
});

export type SystemAccount = z.infer<typeof SystemAccountSchema>;

export const SwitchAccountSchema = z.object({
  account_id: z.string(),
});
