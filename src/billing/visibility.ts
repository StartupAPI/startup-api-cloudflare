import type { BillingState } from '../schemas/billing';

/** What `AccountDO.getBillingInfo()` returns. */
export interface BillingInfo {
  state: BillingState;
  plan_details: unknown;
}

/**
 * The billing information one member may see.
 *
 * The account's admins (and system admins) see all of it. Every other member sees which plan the
 * account is on, since that decides what they can do, and nothing about its billing: not the status
 * (past due, cancelled), not the next billing date, not the plan it will change to. `plan_details` is
 * the plan's own definition, the same for every account on it.
 */
export function billingVisibleTo(
  billing: BillingInfo,
  seesBilling: boolean,
): BillingInfo | { state: { plan_slug: string }; plan_details: unknown } {
  if (seesBilling) return billing;
  return { state: { plan_slug: billing.state.plan_slug }, plan_details: billing.plan_details };
}
