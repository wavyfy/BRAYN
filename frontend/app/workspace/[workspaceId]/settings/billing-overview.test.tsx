/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { BillingOverview } from './billing-overview';

describe('BillingOverview', () => {
  afterEach(cleanup);

  it('says nothing is set up and offers no action when there is no backend', () => {
    render(<BillingOverview view={{ state: 'not_configured' }} canManage />);
    expect(screen.getByText('Not configured')).toBeTruthy();
    expect(screen.getByText('No plans have been published yet.')).toBeTruthy();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('labels synthetic data as simulated', () => {
    render(<BillingOverview view={{ state: 'simulated', status: 'past_due', planName: 'Demo plan A', availablePlans: ['Demo plan A'] }} canManage />);
    expect(screen.getByRole('note').textContent).toContain('Simulated');
    expect(screen.getByText('Payment overdue')).toBeTruthy();
    expect(screen.getByText('Current')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows a load error', () => {
    render(<BillingOverview view={{ state: 'unavailable' }} canManage />);
    expect(screen.getByText(/could not be loaded/)).toBeTruthy();
  });

  it('hides details from other roles', () => {
    render(<BillingOverview view={{ state: 'not_configured' }} canManage={false} />);
    expect(screen.getByText(/Only owners and admins/)).toBeTruthy();
    expect(screen.queryByText('Current plan')).toBeNull();
  });
});
