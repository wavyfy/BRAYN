import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { envSchema, type Env } from '../../config/env.schema';
import { EntitlementService, type FeatureKey, type LimitKey } from './entitlement.service';

const service = (flag: string | undefined) =>
  new EntitlementService({ get: () => flag } as unknown as ConfigService<Env, true>);

const LIMITS: LimitKey[] = ['members', 'integrations', 'customers', 'ai_requests'];
const FEATURES: FeatureKey[] = ['ask_brayn', 'customer_summary', 'automations', 'knowledge_uploads'];

describe('EntitlementService', () => {
  it('defaults enforcement to off and rejects any other spelling', () => {
    expect(envSchema.parse({}).BRAYN_BILLING_ENFORCEMENT).toBe('false');
    expect(() => envSchema.parse({ BRAYN_BILLING_ENFORCEMENT: 'TRUE' })).toThrow();
  });

  it.each(['false', undefined])('allows everything when the flag is %s', async (flag) => {
    for (const limit of LIMITS) await expect(service(flag).checkLimit('ws_1', limit)).resolves.toEqual({ allowed: true });
    for (const feature of FEATURES) await expect(service(flag).checkFeature('ws_1', feature)).resolves.toEqual({ allowed: true });
  });

  it('fails closed when switched on before any plan exists', async () => {
    await expect(service('true').checkLimit('ws_1', 'members')).resolves.toEqual({ allowed: false, reason: 'no_subscription' });
    await expect(service('true').checkFeature('ws_1', 'ask_brayn')).resolves.toEqual({ allowed: false, reason: 'no_subscription' });
  });
});
