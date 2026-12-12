import { afterEach, describe, expect, it, vi } from 'vitest';
import { billingUiEnabled, loadBillingView } from './billing';

afterEach(() => vi.unstubAllEnvs());

describe('billing flag and view', () => {
  it('is on only for exactly "true"', () => {
    for (const value of ['', '1', 'TRUE', 'false']) {
      vi.stubEnv('BRAYN_BILLING_UI', value);
      expect(billingUiEnabled()).toBe(false);
    }
    vi.stubEnv('BRAYN_BILLING_UI', 'true');
    expect(billingUiEnabled()).toBe(true);
  });

  it('is "not configured" unless a known demo state is asked for', () => {
    for (const value of ['', 'paid', 'ACTIVE']) {
      vi.stubEnv('BRAYN_BILLING_DEMO', value);
      expect(loadBillingView()).toEqual({ state: 'not_configured' });
    }
    vi.stubEnv('BRAYN_BILLING_DEMO', 'past_due');
    expect(loadBillingView()).toMatchObject({ state: 'simulated', status: 'past_due' });
    vi.stubEnv('BRAYN_BILLING_DEMO', 'unavailable');
    expect(loadBillingView()).toEqual({ state: 'unavailable' });
  });

  it('ignores the demo variable in any built deployment', () => {
    for (const env of ['production', 'staging', '']) {
      vi.stubEnv('NODE_ENV', env);
      for (const value of ['active', 'past_due', 'inactive', 'unavailable']) {
        vi.stubEnv('BRAYN_BILLING_DEMO', value);
        expect(loadBillingView()).toEqual({ state: 'not_configured' });
      }
    }
  });
});
