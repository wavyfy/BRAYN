import { afterEach, describe, expect, it, vi } from 'vitest';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('./api', async () => ({ ...(await vi.importActual<typeof import('./api')>('./api')), apiFetch }));

import { ApiError } from './api';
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

  it('reports a failed load as unavailable, not as "no subscription"', async () => {
    apiFetch.mockRejectedValueOnce(new ApiError(500, 'INTERNAL_ERROR', 'x'));
    await expect(loadBillingView('ws_1')).resolves.toBe('unavailable');
    expect(apiFetch).toHaveBeenCalledWith('/api/v1/workspaces/ws_1/billing');
  });
});
