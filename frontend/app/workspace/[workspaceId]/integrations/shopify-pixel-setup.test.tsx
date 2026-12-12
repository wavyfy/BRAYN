/** @vitest-environment jsdom */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clickInDialog } from '@/components/ui/dialog-test-utils';

const { refresh, activateShopifyPixel, deactivateShopifyPixel } = vi.hoisted(() => ({ refresh: vi.fn(), activateShopifyPixel: vi.fn(), deactivateShopifyPixel: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/actions', () => ({ activateShopifyPixel, deactivateShopifyPixel }));

import { ShopifyPixelSetup } from './shopify-pixel-setup';
import type { ShopifyPixelState } from '@/app/actions';

const base: ShopifyPixelState = {
  enabled: true, mode: 'legacy', status: 'none', failureReason: null, shopConnected: true, shopDomain: 'acme.myshopify.com',
  privacySettingsUrl: 'https://admin.shopify.com/store/acme/settings/privacy', customerEventsUrl: 'https://admin.shopify.com/store/acme/settings/customer_events',
  legacySnippet: { writeKeyConfigured: false, lastEventAt: null },
};

describe('ShopifyPixelSetup', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('renders nothing when the pixel is not enabled on this deployment or Shopify is not connected', () => {
    const { container, rerender } = render(<ShopifyPixelSetup workspaceId="ws_1" state={{ ...base, enabled: false }} />);
    expect(container.innerHTML).toBe("");
    rerender(<ShopifyPixelSetup workspaceId="ws_1" state={{ ...base, shopConnected: false }} />);
    expect(container.innerHTML).toBe("");
  });

  it('offers a one-click activation, says consent is enforced by Shopify and links to its privacy settings', async () => {
    activateShopifyPixel.mockResolvedValue({});
    render(<ShopifyPixelSetup workspaceId="ws_1" state={base} />);

    expect(screen.getAllByText('Not installed').length).toBeGreaterThan(0);
    expect(screen.getByText(/only runs the pixel for visitors whose privacy choices allow analytics/i)).toBeTruthy();
    expect(screen.getByRole('link', { name: /customer privacy settings/i }).getAttribute('href')).toBe('https://admin.shopify.com/store/acme/settings/privacy');

    fireEvent.click(screen.getByRole('button', { name: 'Turn on the BRAYN pixel' }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(activateShopifyPixel).toHaveBeenCalledWith('ws_1');
  });

  it('tells a merchant with a manual snippet it keeps working until they switch, and that it is then paused', () => {
    const { rerender } = render(<ShopifyPixelSetup workspaceId="ws_1" state={{ ...base, legacySnippet: { writeKeyConfigured: true, lastEventAt: null } }} />);
    expect(screen.getByText(/keeps working until you turn the pixel on/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Switch to the BRAYN pixel' })).toBeTruthy();

    rerender(<ShopifyPixelSetup workspaceId="ws_1" state={{ ...base, mode: 'pixel', status: 'active', legacySnippet: { writeKeyConfigured: true, lastEventAt: null } }} />);
    expect(screen.getByText('Installed on your store')).toBeTruthy();
    expect(screen.getByText(/old tracking script is paused/i)).toBeTruthy();
  });

  it('shows the real failure reason, leaves tracking unchanged and offers a retry', () => {
    render(<ShopifyPixelSetup workspaceId="ws_1" state={{ ...base, status: 'failed', failureReason: 'missing_scope' }} />);
    expect(screen.getByRole('alert').textContent).toMatch(/Reconnect Shopify/);
    expect(screen.queryByText('Installed on your store')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('explains a 409 "operation in progress" and does not claim the pixel is on or refresh as if it succeeded', async () => {
    activateShopifyPixel.mockResolvedValue({ busy: true });
    render(<ShopifyPixelSetup workspaceId="ws_1" state={base} />);
    fireEvent.click(screen.getByRole('button', { name: 'Turn on the BRAYN pixel' }));
    await waitFor(() => expect(screen.getByText(/still finishing\. Wait a minute, then try again/i)).toBeTruthy());
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByText('Installed on your store')).toBeNull();
  });

  it('reports an activation error without claiming the pixel is on', async () => {
    activateShopifyPixel.mockRejectedValue(new Error('x'));
    render(<ShopifyPixelSetup workspaceId="ws_1" state={base} />);
    fireEvent.click(screen.getByRole('button', { name: 'Turn on the BRAYN pixel' }));
    await waitFor(() => expect(screen.getByText('Could not turn on the BRAYN pixel.')).toBeTruthy());
    expect(refresh).not.toHaveBeenCalled();
  });

  it('turns the pixel off only after confirmation', async () => {
    deactivateShopifyPixel.mockResolvedValue({});
    render(<ShopifyPixelSetup workspaceId="ws_1" state={{ ...base, mode: 'pixel', status: 'active' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Turn off pixel' }));
    expect(deactivateShopifyPixel).not.toHaveBeenCalled();
    await clickInDialog('Turn off');
    await waitFor(() => expect(deactivateShopifyPixel).toHaveBeenCalledWith('ws_1'));
  });

  it('keeps "Turn off pixel" for a pixel that is still on after provisioning was switched off on this deployment', () => {
    render(<ShopifyPixelSetup workspaceId="ws_1" state={{ ...base, enabled: false, mode: 'pixel', status: 'active' }} />);
    expect(screen.getByRole('button', { name: 'Turn off pixel' })).toBeTruthy();
  });
});
