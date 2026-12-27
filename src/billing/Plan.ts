export interface PaymentScheduleConfig {
  charge_amount: number;
  charge_period: number; // in days
  is_default?: boolean;
}

export class PaymentSchedule {
  charge_amount: number;
  charge_period: number;
  is_default: boolean;

  constructor(config: PaymentScheduleConfig) {
    this.charge_amount = config.charge_amount;
    this.charge_period = config.charge_period;
    this.is_default = config.is_default || false;
  }
}

export interface PlanConfig {
  slug: string;
  name: string;
  capabilities?: Record<string, boolean>;
  /** Ids of feature flags this plan grants (see specs/features.md). Kept separate from capabilities. */
  features?: string[];
  /**
   * Most members an account on this plan can have. Defaults to 1 (a single-user account): account
   * admins can invite others only on plans that allow more. System admins can always add members.
   */
  max_members?: number;
  /**
   * Most invitations an account on this plan can have open (not yet accepted, revoked or expired) at
   * one time. Defaults to `max_members`: there is no use for more open invitations than seats.
   */
  max_open_invitations?: number;
  downgrade_to_slug?: string;
  grace_period?: number;
  schedules?: PaymentScheduleConfig[];
  account_activate_hook?: (accountId: string) => Promise<void>;
  account_deactivate_hook?: (accountId: string) => Promise<void>;
}

export class Plan {
  slug: string;
  name: string;
  capabilities: Record<string, boolean>;
  features: string[];
  max_members: number;
  max_open_invitations: number;
  downgrade_to_slug?: string;
  grace_period: number;
  schedules: PaymentSchedule[];
  account_activate_hook?: (accountId: string) => Promise<void>;
  account_deactivate_hook?: (accountId: string) => Promise<void>;

  constructor(config: PlanConfig) {
    this.slug = config.slug;
    this.name = config.name;
    this.capabilities = config.capabilities || {};
    this.features = config.features || [];
    this.max_members = config.max_members && config.max_members > 0 ? config.max_members : 1;
    // Whole and positive, or the default. A plan can't switch the limit off.
    const openInvitations = config.max_open_invitations;
    this.max_open_invitations =
      typeof openInvitations === 'number' && Number.isInteger(openInvitations) && openInvitations > 0 ? openInvitations : this.max_members;
    this.downgrade_to_slug = config.downgrade_to_slug;
    this.grace_period = config.grace_period || 0;
    this.schedules = (config.schedules || []).map((s) => new PaymentSchedule(s));
    this.account_activate_hook = config.account_activate_hook;
    this.account_deactivate_hook = config.account_deactivate_hook;
  }

  // Registry of plans
  private static plans: Map<string, Plan> = new Map();

  static init(plans: PlanConfig[]) {
    Plan.plans.clear();
    for (const p of plans) {
      Plan.plans.set(p.slug, new Plan(p));
    }
  }

  static isInitialized(): boolean {
    return Plan.plans.size > 0;
  }

  static clear() {
    Plan.plans.clear();
  }

  static get(slug: string): Plan | undefined {
    return Plan.plans.get(slug);
  }

  static getAll(): Plan[] {
    return Array.from(Plan.plans.values());
  }

  hasFeatureEnabled(featureId: string): boolean {
    return this.features.includes(featureId);
  }

  getDefaultSchedule(): PaymentSchedule | undefined {
    return this.schedules.find((s) => s.is_default) || this.schedules[0];
  }
}
