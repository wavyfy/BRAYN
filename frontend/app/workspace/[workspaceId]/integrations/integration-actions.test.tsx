/** @vitest-environment jsdom */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clickInDialog } from '@/components/ui/dialog-test-utils';

const { refresh, startIntegrationImport, disconnectIntegration } = vi.hoisted(() => ({
  refresh: vi.fn(),
  startIntegrationImport: vi.fn(),
  disconnectIntegration: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/actions', () => ({ startIntegrationImport, disconnectIntegration }));

import { IntegrationActions } from './integration-actions';

describe('IntegrationActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(cleanup);

  it('reports a failed sync in plain words, never the stored error text', () => {
    render(
      <IntegrationActions
        workspaceId="ws_1"
        provider="shopify"
        providerLabel="Shopify"
        status="error"
        lastSyncedAt="2026-01-01T00:00:00.000Z"
        lastSyncError="TypeError: fetch failed"
        latestImport={null}
      />,
    );

    expect(screen.getByText(/The last sync with Shopify did not finish/)).toBeTruthy();
    expect(screen.queryByText(/fetch failed/)).toBeNull();
    expect(screen.getByText(/To recover: choose Start import/)).toBeTruthy();
    expect(screen.getByText(/authorize BRAYN in Shopify again/)).toBeTruthy();
    expect(screen.queryByText(/fresh credentials/)).toBeNull();
  });

  it('guides a partial import using only its status and counts', () => {
    render(
      <IntegrationActions
        workspaceId="ws_1"
        provider="shopify"
        providerLabel="Shopify"
        status="connected"
        lastSyncedAt={null}
        lastSyncError={null}
        latestImport={{
          status: 'partial',
          recordsImported: 42,
          recordsFailed: 3,
          error: 'Some records failed to normalize.',
          startedAt: '2026-01-01T00:00:00.000Z',
          completedAt: '2026-01-01T00:05:00.000Z',
        }}
      />,
    );

    expect(screen.getByText('Import finished with problems')).toBeTruthy();
    expect(screen.getByText(/^42 records imported, 3 failed\. .*does not report which records failed or why\./)).toBeTruthy();
    expect(screen.queryByText('Some records failed to normalize.')).toBeNull();
  });

  it('guides a failed import without showing the raw error', () => {
    render(
      <IntegrationActions
        workspaceId="ws_1"
        provider="shopify"
        providerLabel="Shopify"
        status="connected"
        lastSyncedAt={null}
        lastSyncError={null}
        latestImport={{ status: 'failed', recordsImported: 1, recordsFailed: 0, error: 'fetch failed', startedAt: '2026-01-01T00:00:00.000Z', completedAt: '2026-01-01T00:05:00.000Z' }}
      />,
    );

    expect(screen.getByText('Import failed')).toBeTruthy();
    expect(screen.getByText(/^1 record imported\. The import stopped before finishing/)).toBeTruthy();
    expect(screen.queryByText(/fetch failed/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Start import' })).toBeTruthy();
  });

  it('starts an import and refreshes on click', async () => {
    startIntegrationImport.mockResolvedValueOnce(undefined);
    render(
      <IntegrationActions
        workspaceId="ws_1"
        provider="shopify"
        providerLabel="Shopify"
        status="connected"
        lastSyncedAt={null}
        lastSyncError={null}
        latestImport={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Start import' }));
    await screen.findByRole('button', { name: 'Start import' });

    expect(startIntegrationImport).toHaveBeenCalledWith('ws_1', 'shopify');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('disables Start import while an import is already running', () => {
    render(
      <IntegrationActions
        workspaceId="ws_1"
        provider="shopify"
        providerLabel="Shopify"
        status="connected"
        lastSyncedAt={null}
        lastSyncError={null}
        latestImport={{ status: 'running', recordsImported: 1, recordsFailed: 0, error: null, startedAt: '2026-01-01T00:00:00.000Z', completedAt: null }}
      />,
    );

    expect(screen.getByRole('button', { name: 'Import running…' }).hasAttribute('disabled')).toBe(true);
  });

  it('polls for import progress only while an import is running', () => {
    vi.useFakeTimers();
    try {
      const props = {
        workspaceId: 'ws_1',
        provider: 'shopify',
        providerLabel: 'Shopify',
        status: 'connected',
        lastSyncedAt: null,
        lastSyncError: null,
      };
      const running = { status: 'running' as const, recordsImported: 1, recordsFailed: 0, error: null, startedAt: '2026-01-01T00:00:00.000Z', completedAt: null };
      const { rerender } = render(<IntegrationActions {...props} latestImport={running} />);

      vi.advanceTimersByTime(6000);
      expect(refresh).toHaveBeenCalledTimes(2);

      rerender(<IntegrationActions {...props} latestImport={{ ...running, status: 'failed', completedAt: '2026-01-01T00:00:20.000Z' }} />);
      vi.advanceTimersByTime(9000);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('disconnects only after the user confirms', async () => {
    disconnectIntegration.mockResolvedValueOnce(undefined);
    render(
      <IntegrationActions
        workspaceId="ws_1"
        provider="woocommerce"
        providerLabel="WooCommerce"
        status="connected"
        lastSyncedAt={null}
        lastSyncError={null}
        latestImport={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(disconnectIntegration).not.toHaveBeenCalled();
    await clickInDialog('Disconnect');
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

    expect(disconnectIntegration).toHaveBeenCalledWith('ws_1', 'woocommerce');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('does not disconnect when the user cancels the confirmation', async () => {
    render(
      <IntegrationActions
        workspaceId="ws_1"
        provider="woocommerce"
        providerLabel="WooCommerce"
        status="connected"
        lastSyncedAt={null}
        lastSyncError={null}
        latestImport={null}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await clickInDialog('Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(disconnectIntegration).not.toHaveBeenCalled();
  });

  it.each([
    ['woocommerce', 'WooCommerce', /API keys are still valid/],
    ['website_tracking', 'Website tracking', null],
  ])('gives %s its own recovery wording, or none when disconnecting could break a live setup', (provider, label, expected) => {
    render(<IntegrationActions workspaceId="ws_1" provider={provider} providerLabel={label} status="error" lastSyncedAt={null} lastSyncError="x" latestImport={null} />);
    if (expected) expect(screen.getByText(expected)).toBeTruthy();
    else expect(screen.queryByText(/To recover/)).toBeNull();
    expect(screen.queryByText(/fresh credentials/)).toBeNull();
  });
});
