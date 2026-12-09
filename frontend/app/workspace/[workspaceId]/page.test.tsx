/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, apiFetch };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@clerk/nextjs', () => ({ UserButton: () => null }));

import { ApiError } from '@/lib/api';
import WorkspacePage from './page';

const dashboard = {
  customersCount: 12,
  commerce: { ordersCount: 30, totalSpent: '1234567.5' },
  openOpportunities: { total: 3, byPriority: { critical: 0, high: 1, medium: 2, low: 0 } },
  activeRecommendationsCount: 1,
  integrations: [
    { provider: 'shopify', status: 'connected', lastSyncedAt: '2026-12-01T00:00:00Z' },
  ],
};

const respond = (role: string, notifications: unknown) =>
  apiFetch.mockImplementation(async (path: string) => {
    if (path === '/api/v1/workspaces/ws_1')
      return { id: 'ws_1', name: 'Acme', createdAt: '2026-01-01T00:00:00Z' };
    if (path === '/api/v1/users/me/workspaces') return [{ id: 'ws_1', name: 'Acme', role }];
    if (path.endsWith('/dashboard')) return dashboard;
    if (path.includes('/notifications')) {
      if (notifications instanceof Error) throw notifications;
      return notifications;
    }
    if (path.includes('/integrations/')) return null;
    throw new Error(`unexpected ${path}`);
  });

const open = () => WorkspacePage({ params: Promise.resolve({ workspaceId: 'ws_1' }) });

describe('WorkspacePage (executive dashboard)', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows real KPIs, a currency-free order value with its caveat, attention items and the priority chart', async () => {
    respond('owner', { items: [], total: 0 });
    render(await open());

    expect(screen.getByText('Order value')).toBeTruthy();
    expect(screen.getByText('1,234,567.50')).toBeTruthy();
    expect(screen.getByText(/Currency is not recorded/)).toBeTruthy();
    expect(screen.getAllByText('1 urgent opportunity open (1 high).').length).toBeGreaterThan(0);
    expect(screen.getByRole('list', { name: 'Open opportunities by priority' })).toBeTruthy();
    expect(screen.getByText('1 connected')).toBeTruthy();
  });

  it('offers a retry when notifications fail, while the rest of the dashboard still renders', async () => {
    respond('owner', new ApiError(500, 'INTERNAL', 'boom'));
    render(await open());

    expect(screen.getByText('Could not load notifications.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByText('Order value')).toBeTruthy();
  });

  it('hides customer links from a role that cannot open customers', async () => {
    respond('support', { items: [], total: 0 });
    render(await open());

    expect(screen.queryByRole('link', { name: /Review customers/ })).toBeNull();
    expect(screen.getAllByText('1 urgent opportunity open (1 high).').length).toBeGreaterThan(0);
  });

  it('renders the inline error state when the workspace cannot be loaded', async () => {
    apiFetch.mockRejectedValue(
      new ApiError(403, 'FORBIDDEN', 'You do not have access to this workspace.'),
    );
    render(await open());

    expect(screen.getByText('You do not have access to this workspace.')).toBeTruthy();
  });
});
