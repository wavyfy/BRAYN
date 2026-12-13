import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { envSchema, type Env } from '../../config/env.schema';
import type { BillingService } from './billing.service';
import { EntitlementService, type FeatureKey, type LimitKey } from './entitlement.service';

function service(flag: string | undefined, tier: 'starter' | null = null) {
  const env: Record<string, string | undefined> = {
    BRAYN_BILLING_ENFORCEMENT: flag,
    BRAYN_BILLING_CATALOG: '{"starter":{"limits":{"members":2}}}',
  };
  const entitledTier = vi.fn(async () => tier);
  const config = { get: (key: string) => env[key] } as unknown as ConfigService<Env, true>;
  return { entitledTier, entitlements: new EntitlementService(config, { entitledTier } as unknown as BillingService) };
}

const LIMITS: LimitKey[] = ['members', 'integrations', 'customers', 'ai_requests'];
const FEATURES: FeatureKey[] = ['ask_brayn', 'customer_summary', 'automations', 'knowledge_uploads'];

describe('EntitlementService', () => {
  it('defaults enforcement and payments to off and rejects any other spelling', () => {
    expect(envSchema.parse({}).BRAYN_BILLING_ENFORCEMENT).toBe('false');
    expect(envSchema.parse({}).BRAYN_BILLING_PAYMENTS).toBe('off');
    expect(() => envSchema.parse({ BRAYN_BILLING_ENFORCEMENT: 'TRUE' })).toThrow();
    expect(() => envSchema.parse({ BRAYN_BILLING_PAYMENTS: 'live' })).toThrow();
  });

  it.each(['false', undefined])('allows everything, reading nothing, when the flag is %s', async (flag) => {
    const { entitlements, entitledTier } = service(flag);
    for (const limit of LIMITS) await expect(entitlements.checkLimit('ws', limit, 1e9)).resolves.toEqual({ allowed: true });
    for (const feature of FEATURES) await expect(entitlements.checkFeature('ws', feature)).resolves.toEqual({ allowed: true });
    expect(entitledTier).not.toHaveBeenCalled();
  });

  it('refuses a workspace with no subscription when on', async () => {
    const { entitlements } = service('true');
    const refused = { allowed: false, reason: 'no_subscription' };
    await expect(entitlements.checkLimit('ws', 'members', 0)).resolves.toEqual(refused);
    await expect(entitlements.checkFeature('ws', 'ask_brayn')).resolves.toEqual(refused);
  });

  it('applies the plan limit to new additions and leaves unset limits open', async () => {
    const { entitlements } = service('true', 'starter');
    await expect(entitlements.checkLimit('ws', 'members', 1)).resolves.toEqual({ allowed: true });
    await expect(entitlements.checkLimit('ws', 'members', 2)).resolves.toEqual({ allowed: false, reason: 'limit_reached' });
    await expect(entitlements.checkLimit('ws', 'customers', 1e9)).resolves.toEqual({ allowed: true });
  });
});
