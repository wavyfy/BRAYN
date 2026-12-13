/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, apiFetch };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('../../../actions', () => ({
  renameWorkspace: vi.fn(),
  addMember: vi.fn(),
  updateMemberRole: vi.fn(),
  removeMember: vi.fn(),
  transferOwnership: vi.fn(),
  startCheckout: vi.fn(),
  cancelSubscription: vi.fn(),
  refreshBilling: vi.fn(),
  redeemBillingCode: vi.fn(),
}));

import { ApiError } from '@/lib/api';
import SettingsPage from './page';

const load = (role: string) => {
  apiFetch.mockImplementation(async (path: string) => {
    if (path === '/api/v1/workspaces/ws_1')
      return { id: 'ws_1', name: 'Acme', createdAt: '2026-01-01T00:00:00Z' };
    if (path === '/api/v1/users/me/workspaces') return [{ id: 'ws_1', name: 'Acme', role }];
    if (path === '/api/v1/workspaces/ws_1/members')
      return [
        { id: 'm1', userId: 'me-user-1', role },
        { id: 'm2', userId: 'other-user', role: 'support' },
      ];
    if (path === '/api/v1/users/me') return { id: 'me-user-1' };
    if (path === '/api/v1/workspaces/ws_1/billing')
      return { paymentsEnabled: false, subscription: null, plans: [], payments: [] };
    throw new Error(`unexpected ${path}`);
  });
  return SettingsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) });
};

describe('SettingsPage', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('gives an owner rename, appearance and team management', async () => {
    render(await load('owner'));

    expect(screen.getByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(screen.getByLabelText('Workspace name')).toBeTruthy();
    expect(screen.getByLabelText('Theme')).toBeTruthy();
    expect(screen.getByLabelText('BRAYN user ID')).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Role for member other-us' })).toBeTruthy();
  });

  it('shows a support member the details, appearance and team read-only', async () => {
    render(await load('support'));

    expect(screen.queryByLabelText('Workspace name')).toBeNull();
    expect(screen.getByText('Acme', { selector: 'dd' })).toBeTruthy();
    expect(screen.getByLabelText('Theme')).toBeTruthy();
    expect(screen.queryByLabelText('BRAYN user ID')).toBeNull();
    expect(screen.queryByRole('combobox', { name: /Role for/ })).toBeNull();
    expect(screen.getByText('You')).toBeTruthy();
  });

  it('shows each member their own full user ID', async () => {
    render(await load('support'));
    expect(screen.getByText('me-user-1')).toBeTruthy();
  });

  it('adds the billing section only when BRAYN_BILLING_UI is true', async () => {
    render(await load('owner'));
    expect(screen.queryByRole('heading', { name: 'Plan and billing' })).toBeNull();
    cleanup();

    vi.stubEnv('BRAYN_BILLING_UI', 'true');
    render(await load('owner'));
    expect(screen.getByRole('heading', { name: 'Plan and billing' })).toBeTruthy();
    expect(screen.getByText('No subscription')).toBeTruthy();
    vi.unstubAllEnvs();
  });

  it.each(['admin', 'marketing', 'support', 'analyst'])('never loads billing details for %s', async (role) => {
    vi.stubEnv('BRAYN_BILLING_UI', 'true');
    render(await load(role));
    expect(screen.getByText(/Only the workspace owner/)).toBeTruthy();
    expect(screen.queryByText('Current plan')).toBeNull();
    expect(apiFetch).not.toHaveBeenCalledWith('/api/v1/workspaces/ws_1/billing');
    vi.unstubAllEnvs();
  });

  it('shows an inline error when the API refuses (not a member)', async () => {
    apiFetch.mockRejectedValue(
      new ApiError(403, 'FORBIDDEN', 'You do not have access to this workspace.'),
    );
    render(await SettingsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('You do not have access to this workspace.')).toBeTruthy();
  });
});
