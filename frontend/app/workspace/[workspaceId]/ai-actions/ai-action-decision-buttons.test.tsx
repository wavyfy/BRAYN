/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clickInDialog } from '@/components/ui/dialog-test-utils';

const { refresh, approveAiActionRequest, denyAiActionRequest } = vi.hoisted(() => ({
  refresh: vi.fn(),
  approveAiActionRequest: vi.fn(),
  denyAiActionRequest: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/actions', () => ({ approveAiActionRequest, denyAiActionRequest }));

import { AiActionDecisionButtons, DEFAULT_APPROVE_CONFIRMATION } from './ai-action-decision-buttons';

describe('AiActionDecisionButtons', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(cleanup);

  it('approves only after the user confirms, then refreshes the list', async () => {
    approveAiActionRequest.mockResolvedValueOnce(undefined);
    render(<AiActionDecisionButtons workspaceId="ws_1" requestId="req_1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(approveAiActionRequest).not.toHaveBeenCalled();
    await clickInDialog('Approve');
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

    expect(approveAiActionRequest).toHaveBeenCalledWith('ws_1', 'req_1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('does not approve when the user cancels the confirmation', async () => {
    render(<AiActionDecisionButtons workspaceId="ws_1" requestId="req_1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await clickInDialog('Cancel');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(approveAiActionRequest).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('denies without a confirmation prompt, then refreshes the list', async () => {
    denyAiActionRequest.mockResolvedValueOnce(undefined);
    render(<AiActionDecisionButtons workspaceId="ws_1" requestId="req_1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(denyAiActionRequest).toHaveBeenCalledWith('ws_1', 'req_1');
  });

  it('shows an inline error and re-enables the buttons when approve fails', async () => {
    approveAiActionRequest.mockRejectedValueOnce(new Error('network down'));
    render(<AiActionDecisionButtons workspaceId="ws_1" requestId="req_1" />);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await clickInDialog('Approve');
    await screen.findByText('Could not approve right now. Please try again.');

    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Approve' }).hasAttribute('disabled')).toBe(false);
  });

  it('keeps Approve enabled while the confirmation is open so focus can return to it', async () => {
    render(<AiActionDecisionButtons workspaceId="ws_1" requestId="req_1" />);
    const approve = screen.getByRole('button', { name: 'Approve' }) as HTMLButtonElement;
    fireEvent.click(approve);
    await screen.findByRole('dialog');
    expect(approve.disabled).toBe(false);
    await clickInDialog('Cancel');
  });

  it('uses the generic confirmation by default and an action-specific one when given', async () => {
    render(<AiActionDecisionButtons workspaceId="ws_1" requestId="req_1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('dialog')).textContent).toContain(DEFAULT_APPROVE_CONFIRMATION);
    await clickInDialog('Cancel');
    cleanup();

    render(<AiActionDecisionButtons workspaceId="ws_1" requestId="req_2" confirmMessage="Custom wording." />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect((await screen.findByRole('dialog')).textContent).toContain('Custom wording.');
    await clickInDialog('Cancel');
    expect(approveAiActionRequest).not.toHaveBeenCalled();
  });
});
