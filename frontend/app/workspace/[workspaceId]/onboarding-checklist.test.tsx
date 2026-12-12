/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { deriveOnboarding } from '@/lib/onboarding';
import { OnboardingChecklist } from './onboarding-checklist';

afterEach(cleanup);

const succeeded = {
  status: 'succeeded' as const,
  recordsImported: 42,
  recordsFailed: 0,
  error: null,
};

describe('OnboardingChecklist', () => {
  it('new workspace: owner sees the checklist with a Connect Shopify action and WooCommerce as coming soon', () => {
    render(<OnboardingChecklist workspaceId="ws_1" state={deriveOnboarding([], null)} canManage />);

    expect(screen.getByText('Get started with BRAYN')).toBeTruthy();
    expect(screen.getByText('0 of 3 done')).toBeTruthy();
    expect(screen.getByText(/WooCommerce is coming soon/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Connect Shopify' }).getAttribute('href')).toBe(
      '/workspace/ws_1/integrations',
    );
  });

  it('members without manage rights get no action, only who can act', () => {
    render(
      <OnboardingChecklist
        workspaceId="ws_1"
        state={deriveOnboarding([], null)}
        canManage={false}
      />,
    );

    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText(/Ask a workspace owner or admin/)).toBeTruthy();
  });

  it('before a store is connected it shows the platform choice, what to expect and the optional signals', () => {
    render(<OnboardingChecklist workspaceId="ws_1" state={deriveOnboarding([], null)} canManage />);

    const platforms = screen.getByRole('group', { name: 'Commerce platform' });
    expect(platforms.textContent).toContain('Supported');
    expect(platforms.textContent).toContain('Coming soon');
    expect(screen.getByText(/Have your store's .myshopify.com address ready/)).toBeTruthy();
    expect(screen.getByRole('progressbar', { name: 'Setup progress' }).getAttribute('aria-valuenow')).toBe('0');
    const optional = screen.getByLabelText('Optional setup');
    expect(optional.textContent).toContain('Website tracking');
    expect(optional.textContent).toContain('Not set up');
    expect(optional.textContent).toContain('Checkout provider (FlexyPe)');
    expect(optional.querySelector('a')).toBeNull();
  });

  it('members without manage rights see the platform choice but no setup guidance or action', () => {
    render(<OnboardingChecklist workspaceId="ws_1" state={deriveOnboarding([], null)} canManage={false} />);

    expect(screen.queryByText(/Have your store's .myshopify.com address ready/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('once a store is connected the platform choice is gone and progress advances; tracking shows as connected', () => {
    const state = deriveOnboarding(
      [
        { provider: 'shopify', status: 'connected' },
        { provider: 'website_tracking', status: 'connected' },
      ],
      null,
    );
    render(<OnboardingChecklist workspaceId="ws_1" state={state} canManage />);

    expect(screen.queryByRole('group', { name: 'Commerce platform' })).toBeNull();
    expect(screen.getByRole('progressbar', { name: 'Setup progress' }).getAttribute('aria-valuenow')).toBe('1');
    expect(screen.getByLabelText('Optional setup').textContent).toContain('Connected');
  });

  it('complete without tracking confirms setup and says FlexyPe is coming soon', () => {
    render(
      <OnboardingChecklist
        workspaceId="ws_1"
        state={deriveOnboarding([{ provider: 'shopify', status: 'connected' }], succeeded)}
        canManage
      />,
    );

    expect(screen.getByText(/Store setup complete\. 42 records imported\./)).toBeTruthy();
    expect(screen.getByText(/FlexyPe\) is coming soon/)).toBeTruthy();
  });

  it('a failed import shows the error detail and points to the retry', () => {
    const state = deriveOnboarding([{ provider: 'shopify', status: 'connected' }], {
      status: 'failed',
      recordsImported: 3,
      recordsFailed: 2,
      error: 'x',
    });
    render(<OnboardingChecklist workspaceId="ws_1" state={state} canManage />);

    expect(screen.getByText('Needs attention')).toBeTruthy();
    expect(
      screen.getByText(/failed\. 2 records failed\. Retry it from Integrations\./),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Go to import' })).toBeTruthy();
  });

  it('a connection in error points to Integrations, not to connecting again', () => {
    const state = deriveOnboarding([{ provider: 'shopify', status: 'error' }], {
      status: 'succeeded',
      recordsImported: 4,
      recordsFailed: 0,
      error: null,
    });
    render(<OnboardingChecklist workspaceId="ws_1" state={state} canManage />);

    expect(screen.queryByRole('link', { name: 'Connect Shopify' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open integrations' })).toBeTruthy();
  });

  it('an import in progress offers no duplicate start action', () => {
    const state = deriveOnboarding([{ provider: 'shopify', status: 'connected' }], {
      status: 'running',
      recordsImported: 5,
      recordsFailed: 0,
      error: null,
    });
    render(<OnboardingChecklist workspaceId="ws_1" state={state} canManage />);

    expect(screen.getByText('In progress')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Go to import' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open integrations' })).toBeTruthy();
  });

  it('complete: the checklist is replaced by optional (never required) next steps; nothing at all once tracking is set up', () => {
    const { container, rerender } = render(
      <OnboardingChecklist
        workspaceId="ws_1"
        state={deriveOnboarding([{ provider: 'shopify', status: 'connected' }], succeeded)}
        canManage
      />,
    );
    expect(screen.queryByText('Get started with BRAYN')).toBeNull();
    expect(screen.getByText('Optional next steps')).toBeTruthy();
    expect(screen.getByText(/It is optional/)).toBeTruthy();

    rerender(
      <OnboardingChecklist
        workspaceId="ws_1"
        state={deriveOnboarding(
          [
            { provider: 'shopify', status: 'connected' },
            { provider: 'website_tracking', status: 'connected' },
          ],
          succeeded,
        )}
        canManage
      />,
    );
    expect(container.textContent).toBe('');
  });
});

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
