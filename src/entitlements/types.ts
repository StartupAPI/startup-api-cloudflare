/**
 * Provider-agnostic entitlement model.
 *
 * Entitlements describe what a logged-in user is currently entitled to with a given OAuth provider —
 * for example, an active Patreon membership and the perks (benefits) it grants. The shape is generic;
 * each provider that supports entitlements populates its own sub-object. Only Patreon does today.
 */

export type EntitlementSource = 'oauth' | 'webhook' | 'cron';

export interface Entitlements {
  /** The provider these entitlements were resolved from (e.g. 'patreon'). */
  provider: string;
  /** When these entitlements were last successfully refreshed (epoch ms) — the TTL anchor. */
  checked_at: number;
  /** How the latest refresh was triggered. */
  source: EntitlementSource;
  /**
   * The end of the period the user has already paid for (epoch ms), when the provider reports it
   * (Patreon: the membership's next charge date). Bounds how long these entitlements are honored when
   * they can't be refreshed. Null or absent when unknown.
   */
  paid_through?: number | null;
  /** Patreon-specific entitlement details (present only for the Patreon provider). */
  patreon?: PatreonEntitlement;
}

export interface PatreonEntitlement {
  patron_status: 'active_patron' | 'declined_patron' | 'former_patron' | null;
  /** Convenience flag derived from patron_status === 'active_patron'. */
  is_active_patron: boolean;
  /** IDs of tiers the user is currently entitled to. */
  entitled_tier_ids: string[];
  /** IDs of benefits (perks) granted by the currently-entitled tiers (deduped). */
  entitled_benefit_ids: string[];
  /** Currently-entitled amount in cents, if known. */
  pledge_amount_cents: number | null;
  /** Latest `next_charge_date` among the counted memberships (epoch ms), if Patreon gave one. */
  next_charge_at?: number | null;
}
