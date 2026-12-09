/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NextBestAction } from './next-best-action';
import type { Recommendation, RevenueOpportunity } from './revenue-opportunities';

const opp = (over: Partial<RevenueOpportunity>): RevenueOpportunity => ({
  id: 'o1', type: 'reorder', status: 'open', priority: 'medium', estimatedRevenue: null, confidence: 70,
  reason: 'r', recommendedAction: 'Send a reorder reminder.', createdAt: '2026-01-01T00:00:00Z', ...over,
});
const rec = (sourceOpportunityId: string, text: string): Recommendation => ({
  id: 'r1', sourceOpportunityId, text, state: 'active', supportingSignals: {}, createdAt: '2026-01-01T00:00:00Z',
});

describe('NextBestAction', () => {
  afterEach(cleanup);

  it('renders nothing without opportunities', () => {
    const { container } = render(<NextBestAction opportunities={[]} recommendations={[]} />);
    expect(container.firstChild).toBeNull();
  });

  it('picks the highest-priority opportunity and prefers its recommendation text', () => {
    render(
      <NextBestAction
        opportunities={[opp({ id: 'a', priority: 'low' }), opp({ id: 'b', type: 'vip_recognition', priority: 'critical', estimatedRevenue: '1200.5' })]}
        recommendations={[rec('b', 'Offer a VIP perk.')]}
      />,
    );
    expect(screen.getByText('Offer a VIP perk.')).toBeTruthy();
    expect(screen.getByText(/VIP recognition/)).toBeTruthy();
    expect(screen.getByText(/est\. revenue 1,200.50 \(currency not recorded\)/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'See all opportunities' }).getAttribute('href')).toBe('#opportunities');
  });

  it('falls back to the detector’s recommended action', () => {
    render(<NextBestAction opportunities={[opp({})]} recommendations={[]} />);
    expect(screen.getByText('Send a reorder reminder.')).toBeTruthy();
  });
});
