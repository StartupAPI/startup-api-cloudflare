import type { StartupAPIEnv } from '../StartupAPIEnv';

/**
 * Membership checks. The AccountDO's members table is the record of who belongs to an account and
 * with which role. Each UserDO keeps a copy (the accounts it belongs to, and which is current) so a
 * user's accounts can be listed without asking every account, but that copy is written after the
 * record, best effort, and can be stale: a sync that failed, a removal that raced an invitation, an
 * account that was deleted. So the copy only says which accounts to ask; every decision (who may act
 * on an account, which account the origin is told about, which features apply) asks the account.
 * Reading through these helpers also corrects a stale copy (`AccountDO.memberRole`).
 */

export interface Membership {
  account_id: string;
  role: number;
  is_current: number;
}

/**
 * The user's role in the account, from the account itself; null when not a member or when the
 * account can't be asked (an invalid id, a failed call), so an error denies rather than allows.
 */
export async function memberRole(env: StartupAPIEnv, accountId: string, userId: string, mirroredRole?: number): Promise<number | null> {
  try {
    const accountStub = env.ACCOUNT.get(env.ACCOUNT.idFromString(accountId));
    return await accountStub.memberRole(userId, mirroredRole);
  } catch (_e) {
    return null;
  }
}

/** The user's memberships, each confirmed by its account, with the account's role. */
export async function verifiedMemberships(env: StartupAPIEnv, userId: string): Promise<Membership[]> {
  const userStub = env.USER.get(env.USER.idFromString(userId));
  const copies = (await userStub.getMemberships()) as Membership[];
  const checked = await Promise.all(
    copies.map(async (m) => {
      const role = await memberRole(env, m.account_id, userId, Number(m.role));
      return role === null ? null : { ...m, role };
    }),
  );
  return checked.filter((m): m is Membership => m !== null);
}

/**
 * The user's current account, confirmed by that account. When the copy's current account no longer
 * has the user, the next confirmed membership is used.
 */
export async function verifiedCurrentAccount(env: StartupAPIEnv, userId: string): Promise<{ account_id: string; role: number } | null> {
  const userStub = env.USER.get(env.USER.idFromString(userId));
  const copy = await userStub.getCurrentAccount();
  if (!copy) return null;

  const role = await memberRole(env, copy.account_id, userId, Number(copy.role));
  if (role !== null) return { account_id: copy.account_id, role };

  const rest = await verifiedMemberships(env, userId);
  const next = rest.find((m) => m.is_current) ?? rest[0];
  return next ? { account_id: next.account_id, role: next.role } : null;
}
