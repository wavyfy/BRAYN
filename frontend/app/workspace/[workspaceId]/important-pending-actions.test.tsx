/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { ImportantPendingActions, type InternalNotification } from './important-pending-actions';
import { actionLabel } from './automations/labels';

const notification = (overrides: Partial<InternalNotification> = {}): InternalNotification => ({
  id: 'n1',
  createdAt: new Date().toISOString(),
  opportunityId: 'o1',
  canonicalCustomerId: 'c_1',
  type: 'win_back',
  priority: 'critical',
  reason: 'No order in 150 days',
  ...overrides,
});

describe('ImportantPendingActions', () => {
  afterEach(cleanup);

  it('shows each notification’s type, priority and reason, the total, and links to the customer', () => {
    render(
      <ImportantPendingActions
        workspaceId="ws_1"
        notifications={{ items: [notification()], total: 14 }}
        showCustomerLinks
      />,
    );

    expect(screen.getByText('Important pending actions')).toBeTruthy();
    expect(screen.getByText('14 total')).toBeTruthy();
    expect(screen.getByText('Win-back')).toBeTruthy();
    expect(screen.getByText('critical')).toBeTruthy();
    expect(screen.getByText('No order in 150 days')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View customer' }).getAttribute('href')).toBe(
      '/workspace/ws_1/customers/c_1',
    );
  });

  it('keeps the notification but hides the customer link for a role that cannot open customers', () => {
    render(
      <ImportantPendingActions
        workspaceId="ws_1"
        notifications={{ items: [notification()], total: 1 }}
        showCustomerLinks={false}
      />,
    );

    expect(screen.getByText('No order in 150 days')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('shows a checkout notification without a shopper link or priority badge', () => {
    render(<ImportantPendingActions workspaceId="ws_1" showCustomerLinks notifications={{ total: 1, items: [notification({
      type: 'checkout.abandoned', opportunityId: null, canonicalCustomerId: null, priority: null, reason: 'A checkout ended without an order.',
    })] }} />);

    expect(screen.getByText('Checkout abandoned')).toBeTruthy();
    expect(screen.getByText('A checkout ended without an order.')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('critical')).toBeNull();
  });

  it('shows an empty state when there are no notifications', () => {
    render(
      <ImportantPendingActions
        workspaceId="ws_1"
        notifications={{ items: [], total: 0 }}
        showCustomerLinks
      />,
    );

    expect(screen.getByText('Nothing flagged yet')).toBeTruthy();
    expect(screen.queryByText(/total/)).toBeNull();
  });

  it('shows an inline error when notifications could not be loaded', () => {
    render(<ImportantPendingActions workspaceId="ws_1" notifications={null} showCustomerLinks />);

    expect(screen.getByText(/Could not load notifications/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('actionLabel', () => {
  it('labels both automation actions', () => {
    expect(actionLabel('generate_recommendations')).toBe('Generate recommendations');
    expect(actionLabel('internal_notification.create')).toBe('Create internal notification');
  });
});
