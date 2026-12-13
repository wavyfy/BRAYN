/** @vitest-environment jsdom */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { NeedsAttention } from './needs-attention';

afterEach(cleanup);

const dashboard = (overrides = {}) => ({
  customersCount: 3,
  openOpportunities: { total: 4, byPriority: { critical: 1, high: 1, medium: 2 } },
  activeRecommendationsCount: 2,
  integrations: [{ provider: 'shopify', status: 'error' }],
  ...overrides,
});

describe('NeedsAttention', () => {
  it('lists real attention items and links each to the page that resolves it', () => {
    render(<NeedsAttention workspaceId="ws_1" dashboard={dashboard()} showCustomerLinks />);

    expect(screen.getByText(/Shopify has a connection or sync error/)).toBeTruthy();
    expect(screen.getByText('2 urgent opportunities open (1 critical, 1 high).')).toBeTruthy();
    expect(screen.getByText('2 recommendations ready to act on.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Review sources/ }).getAttribute('href')).toBe(
      '/workspace/ws_1/integrations',
    );
    expect(screen.getAllByRole('link', { name: /Review customers/ })[0]!.getAttribute('href')).toBe(
      '/workspace/ws_1/customers',
    );
  });

  it('never links to customers for a role that cannot open them, but keeps the text and the sources link', () => {
    render(<NeedsAttention workspaceId="ws_1" dashboard={dashboard()} showCustomerLinks={false} />);

    expect(screen.queryByRole('link', { name: /Review customers/ })).toBeNull();
    expect(screen.getByText('2 urgent opportunities open (1 critical, 1 high).')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Review sources/ })).toBeTruthy();
  });

  it('says all clear for an active workspace with nothing urgent, and nothing at all for an empty one', () => {
    const calm = dashboard({
      openOpportunities: { total: 0, byPriority: {} },
      activeRecommendationsCount: 0,
      integrations: [{ provider: 'shopify', status: 'connected' }],
    });
    const { container, rerender } = render(
      <NeedsAttention workspaceId="ws_1" dashboard={calm} showCustomerLinks />,
    );
    expect(screen.getByText('All clear')).toBeTruthy();

    rerender(
      <NeedsAttention
        workspaceId="ws_1"
        dashboard={{ ...calm, customersCount: 0 }}
        showCustomerLinks
      />,
    );
    expect(container.innerHTML).toBe('');
  });
});
