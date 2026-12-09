/** @vitest-environment jsdom */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clickInDialog } from '@/components/ui/dialog-test-utils';
import { ApiError } from '@/lib/api';

const { apiFetch, refresh, approveAiActionRequest, denyAiActionRequest } = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  refresh: vi.fn(),
  approveAiActionRequest: vi.fn(),
  denyAiActionRequest: vi.fn(),
}));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, apiFetch };
});
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/actions', () => ({ approveAiActionRequest, denyAiActionRequest }));

import AiActionsPage from './page';

const pendingRequest = {
  id: 'req_3',
  action: 'test.high-risk-action',
  riskLevel: 'high' as const,
  permissionDecision: 'permitted' as const,
  approvalState: 'pending' as const,
  executionStatus: 'blocked_approval' as const,
  failureReason: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('AiActionsPage', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('renders an empty state when no AI actions have been requested yet', async () => {
    apiFetch.mockResolvedValueOnce([]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText(/No AI actions have been requested yet\./)).toBeTruthy();
  });

  it('represents an executed low-risk action', async () => {
    apiFetch.mockResolvedValueOnce([
      {
        id: 'req_1',
        action: 'recommendation.dismiss',
        riskLevel: 'low',
        permissionDecision: 'permitted',
        approvalState: 'not_required',
        executionStatus: 'executed',
        failureReason: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('recommendation dismiss')).toBeTruthy();
    expect(screen.getByText('Executed')).toBeTruthy();
    expect(screen.getByText('low risk')).toBeTruthy();
  });

  it('represents a permission-denied action, distinct from an executed one', async () => {
    apiFetch.mockResolvedValueOnce([
      {
        id: 'req_2',
        action: 'recommendation.dismiss',
        riskLevel: 'low',
        permissionDecision: 'denied',
        approvalState: 'not_required',
        executionStatus: 'blocked_permission',
        failureReason: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('Blocked — permission denied')).toBeTruthy();
  });

  it('represents an approval-required (blocked) high-risk action', async () => {
    apiFetch.mockResolvedValueOnce([
      {
        id: 'req_3',
        action: 'test.high-risk-action',
        riskLevel: 'high',
        permissionDecision: 'permitted',
        approvalState: 'pending',
        executionStatus: 'blocked_approval',
        failureReason: null,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('Blocked — approval required')).toBeTruthy();
    expect(screen.getByText('high risk')).toBeTruthy();
  });

  it('represents a failed execution with its failure reason visible', async () => {
    apiFetch.mockResolvedValueOnce([
      {
        id: 'req_4',
        action: 'recommendation.complete',
        riskLevel: 'low',
        permissionDecision: 'permitted',
        approvalState: 'not_required',
        executionStatus: 'failed',
        failureReason: 'Recommendation is already completed.',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('Execution failed')).toBeTruthy();
    expect(screen.getByText('Recommendation is already completed.')).toBeTruthy();
  });

  it('represents a duplicate/retried action request (doc19 Phase 14 Slice 2 — idempotency)', async () => {
    apiFetch.mockResolvedValueOnce([
      {
        id: 'req_5',
        action: 'recommendation.dismiss',
        riskLevel: 'low',
        permissionDecision: 'permitted',
        approvalState: 'not_required',
        executionStatus: 'duplicate',
        failureReason: 'This action was already requested with the same idempotency key.',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('Duplicate — already requested')).toBeTruthy();
    expect(screen.getByText('This action was already requested with the same idempotency key.')).toBeTruthy();
  });

  it('renders the inline access-denied state for a non-owner/admin caller (403), not a crash', async () => {
    apiFetch.mockRejectedValueOnce(new ApiError(403, 'UNAUTHORIZED', 'Your role does not permit this action.'));

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('Access denied')).toBeTruthy();
    expect(screen.getByText('Your role does not permit this action.')).toBeTruthy();
  });

  describe('approval-grant workflow (doc19 Phase 14)', () => {
    it('shows Approve and Deny controls for a pending request', async () => {
      apiFetch.mockResolvedValueOnce([pendingRequest]);

      render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

      expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    });

    it('does not show Approve/Deny for a non-pending request', async () => {
      apiFetch.mockResolvedValueOnce([
        {
          id: 'req_1',
          action: 'recommendation.dismiss',
          riskLevel: 'low',
          permissionDecision: 'permitted',
          approvalState: 'not_required',
          executionStatus: 'executed',
          failureReason: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ]);

      render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

      expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
    });

    it('refreshes the list after a successful approve decision', async () => {
      apiFetch.mockResolvedValueOnce([pendingRequest]);
      approveAiActionRequest.mockResolvedValueOnce(undefined);

      render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));
      fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
      await clickInDialog('Approve');
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

      expect(approveAiActionRequest).toHaveBeenCalledWith('ws_1', 'req_3');
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('shows an inline error when deny fails, without refreshing', async () => {
      apiFetch.mockResolvedValueOnce([pendingRequest]);
      denyAiActionRequest.mockRejectedValueOnce(new Error('network down'));

      render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));
      fireEvent.click(screen.getByRole('button', { name: 'Deny' }));

      expect(await screen.findByText('Could not deny right now. Please try again.')).toBeTruthy();
      expect(refresh).not.toHaveBeenCalled();
    });
  });
});

describe('AiActionsPage — order.refund_request (#8, Phase 1 simulation)', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const refund = (overrides: Record<string, unknown>) => ({
    id: 'req_r',
    action: 'order.refund_request',
    riskLevel: 'high',
    permissionDecision: 'permitted',
    approvalState: 'approved',
    executionStatus: 'executed',
    failureReason: null,
    resultSummary: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  it('labels an approved simulated refund as simulated, never as executed or refunded', async () => {
    apiFetch.mockResolvedValueOnce([refund({ resultSummary: { mode: 'simulated', orderId: 'o1', amount: '24.50' } })]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('Approved — simulated, not processed with the store')).toBeTruthy();
    expect(screen.queryByText('Executed')).toBeNull();
    expect(screen.queryByText(/refunded|refund completed/i)).toBeNull();
  });

  it('keeps pending (with Approve/Deny), denied and failed refund requests distinguishable', async () => {
    apiFetch.mockResolvedValueOnce([
      refund({ id: 'p', approvalState: 'pending', executionStatus: 'blocked_approval' }),
      refund({ id: 'd', approvalState: 'denied', executionStatus: 'blocked_approval' }),
      refund({ id: 'f', executionStatus: 'failed', failureReason: 'The order is cancelled.' }),
    ]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    expect(screen.getByText('Blocked — approval required')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Approve' })).toHaveLength(1);
    expect(screen.getByText('Denied')).toBeTruthy();
    expect(screen.getByText('Execution failed')).toBeTruthy();
    expect(screen.getByText('The order is cancelled.')).toBeTruthy();
  });

  it('confirms a refund approval as simulated-only; other actions keep the generic confirmation', async () => {
    apiFetch.mockResolvedValueOnce([
      refund({ id: 'p', approvalState: 'pending', executionStatus: 'blocked_approval' }),
      { ...pendingRequest, id: 'other' },
    ]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));
    const [refundApprove, otherApprove] = screen.getAllByRole('button', { name: 'Approve' });

    fireEvent.click(refundApprove!);
    expect((await screen.findByRole('dialog')).textContent).toContain(
      'Approve this refund request? This only records a simulated refund — no refund will be processed with the store.',
    );
    await clickInDialog('Cancel');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    fireEvent.click(otherApprove!);
    expect((await screen.findByRole('dialog')).textContent).toContain('Approve this action? It will execute immediately.');
    await clickInDialog('Cancel');
    expect(approveAiActionRequest).not.toHaveBeenCalled();
  });

  it('lists requests awaiting approval first, summarises counts and keeps the time visible on small screens', async () => {
    const older = { ...pendingRequest, id: 'req_old', action: 'old.pending', createdAt: '2026-01-01T00:00:00.000Z' };
    const done = { ...older, id: 'req_done', action: 'done.action', approvalState: 'not_required' as const, executionStatus: 'executed' as const, createdAt: '2026-02-01T00:00:00.000Z' };
    apiFetch.mockResolvedValueOnce([done, older]);

    render(await AiActionsPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) }));

    // The pending request sits in the inbox above; completed ones fall to the history table.
    expect(screen.getByRole('heading', { name: 'Awaiting your decision' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Decision history' })).toBeTruthy();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('done action');
    const items = screen.getAllByRole('listitem');
    expect(items[0]?.textContent).toContain('old pending');
    expect(screen.getByText(/2 requests · 1 awaiting approval · 0 failed · 0 blocked/)).toBeTruthy();
    expect(document.querySelectorAll('p.md\\:hidden').length).toBe(1);
  });
});
