import { describe, it, expect } from 'vitest';
import { createStartupAPI } from '../src/createStartupAPI';

const rule = (condition: Record<string, string>) => ({
  pattern: '/members/*',
  requirement: { mode: 'entitlement' as const, provider: 'patreon', condition },
  on_unauthorized: 'forbidden' as const,
});

const CONDITIONS = [{ type: 'active_patron' }, { type: 'benefit', benefit_id: 'b1' }, { type: 'tier', tier_id: 't1' }];

describe('a Patreon entitlement rule needs a campaign id', () => {
  // Without a campaign id the worker can't tell campaigns apart: a pledge to any creator on Patreon
  // would open the rule. The worker refuses to be created, so the deploy fails.
  for (const condition of CONDITIONS) {
    it(`refuses a ${condition.type} rule without providers.patreon.campaignId`, () => {
      const accessPolicy = { rules: [rule(condition)], default: { mode: 'public' as const } };
      expect(() => createStartupAPI({ accessPolicy } as any)).toThrow(/campaignId is not set/);
      expect(() => createStartupAPI({ accessPolicy } as any)).toThrow(/rule '\/members\/\*'/);
    });
  }

  it('refuses it as the default requirement too', () => {
    const accessPolicy = { default: { mode: 'entitlement' as const, provider: 'patreon', condition: { type: 'active_patron' } } };
    expect(() => createStartupAPI({ accessPolicy } as any)).toThrow(/the default/);
  });

  it.each(['', '   ', undefined])('counts campaignId %j as not set', (campaignId) => {
    const config = { accessPolicy: { rules: [rule({ type: 'active_patron' })] }, providers: { patreon: { campaignId } } };
    expect(() => createStartupAPI(config as any)).toThrow(/campaignId is not set/);
  });

  it('accepts the rule once a campaign id is set', () => {
    for (const condition of CONDITIONS) {
      const config = { accessPolicy: { rules: [rule(condition)] }, providers: { patreon: { campaignId: '1234560' } } };
      expect(() => createStartupAPI(config as any)).not.toThrow();
    }
  });

  it('does not ask for one when no rule uses a Patreon entitlement', () => {
    expect(() => createStartupAPI()).not.toThrow();
    expect(() => createStartupAPI({ providers: { patreon: { entitlementWebhook: true } } })).not.toThrow();
    const accessPolicy = {
      rules: [{ pattern: '/app/*', requirement: { mode: 'authenticated' as const } }],
      default: { mode: 'public' as const },
    };
    expect(() => createStartupAPI({ accessPolicy } as any)).not.toThrow();
  });
});
