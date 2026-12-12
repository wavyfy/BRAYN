/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const actions = vi.hoisted(() => ({
  startCheckout: vi.fn(),
  cancelSubscription: vi.fn(),
  refreshBilling: vi.fn(),
  redeemBillingCode: vi.fn(),
}));
vi.mock('../../../actions', () => actions);
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import type { BillingData } from '@/lib/billing';
import { BillingOverview } from './billing-overview';

const data: BillingData = {
  paymentsEnabled: true,
  subscription: null,
  plans: [
    { tier: 'starter', interval: 'monthly', amountPaise: 1000 },
    { tier: 'growth', interval: 'monthly', amountPaise: null },
    { tier: 'starter', interval: 'yearly', amountPaise: 9600 },
  ],
  payments: [],
};
const active: NonNullable<BillingData['subscription']> = {
  source: 'razorpay',
  tier: 'starter',
  interval: 'monthly',
  status: 'active',
  amountPaise: 1000,
  currentPeriodEnd: '2027-01-12T00:00:00Z',
  cancelAtPeriodEnd: false,
  expiresAt: null,
  checkoutUrl: null,
};
const show = (view: Parameters<typeof BillingOverview>[0]['view']) =>
  render(<BillingOverview workspaceId="ws_1" view={view} />);

describe('BillingOverview', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('offers only priced plans, for the chosen interval', async () => {
    actions.startCheckout.mockResolvedValue({ checkoutUrl: 'javascript:alert(1)' });
    show(data);
    expect(screen.getByText('Price not set')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Subscribe to Growth' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Billing interval'), { target: { value: 'yearly' } });
    expect(screen.getByText('₹96')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Subscribe to Starter' }));
    // Anything but an https address is refused rather than navigated to.
    await waitFor(() => expect(screen.getByText(/Could not start the checkout/)).toBeTruthy());
    expect(actions.startCheckout).toHaveBeenCalledWith('ws_1', 'starter', 'yearly');
  });

  it('offers nothing to buy while payments are off, but still takes a code', () => {
    show({ ...data, paymentsEnabled: false });
    expect(screen.queryByRole('button', { name: /Subscribe/ })).toBeNull();
    expect(screen.getByText('Payments are not switched on yet.')).toBeTruthy();
    expect(screen.getByLabelText('Complimentary code')).toBeTruthy();
  });

  it('asks before cancelling an active subscription', async () => {
    show({ ...data, subscription: active });
    expect(screen.queryByRole('button', { name: /Subscribe to/ })).toBeNull();
    expect(screen.queryByLabelText('Complimentary code')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    expect(screen.getByText(/stays active until the end/)).toBeTruthy();
    expect(actions.cancelSubscription).not.toHaveBeenCalled();
  });

  it('shows a failed load and the owner-only note', () => {
    show('unavailable');
    expect(screen.getByText(/could not be loaded/)).toBeTruthy();
    cleanup();
    show(null);
    expect(screen.getByText(/Only the workspace owner/)).toBeTruthy();
    expect(screen.queryByText('Current plan')).toBeNull();
  });
});
