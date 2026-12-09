/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clickInDialog } from '@/components/ui/dialog-test-utils';

const { refresh, updateMemberRole, removeMember, transferOwnership } = vi.hoisted(() => ({
  refresh: vi.fn(),
  updateMemberRole: vi.fn(),
  removeMember: vi.fn(),
  transferOwnership: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('../../actions', () => ({ updateMemberRole, removeMember, transferOwnership }));

import { MemberRowActions } from './member-row-actions';

const renderRow = (props: Partial<Parameters<typeof MemberRowActions>[0]> = {}) =>
  render(
    <MemberRowActions
      workspaceId="ws_1"
      userId="u_2"
      role="support"
      callerRole="owner"
      ownerCount={1}
      isSelf={false}
      memberLabel="member u_2"
      {...props}
    />,
  );

describe('MemberRowActions', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('renders nothing for roles that cannot manage members', () => {
    const { container } = renderRow({ callerRole: 'support' });
    expect(container.innerHTML).toBe('');
  });

  it('never offers an admin the owner role or any action on an owner', () => {
    renderRow({ callerRole: 'admin' });
    const options = [
      ...screen.getByRole('combobox', { name: 'Role for member u_2' }).querySelectorAll('option'),
    ].map((o) => o.value);
    expect(options).not.toContain('owner');
    expect(screen.queryByRole('button', { name: /Make .* the owner/ })).toBeNull();
    cleanup();

    const { container } = renderRow({ callerRole: 'admin', role: 'owner', ownerCount: 2 });
    expect(container.innerHTML).toBe('');
  });

  it('changes a non-owner role immediately and refreshes', async () => {
    updateMemberRole.mockResolvedValueOnce(undefined);
    renderRow();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'marketing' } });

    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(updateMemberRole).toHaveBeenCalledWith('ws_1', 'u_2', 'marketing');
  });

  it('asks before granting the owner role, and does nothing when cancelled', async () => {
    renderRow();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'owner' } });
    expect((await screen.findByRole('dialog')).textContent).toContain('support to owner');
    await clickInDialog('Cancel');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(updateMemberRole).not.toHaveBeenCalled();
  });

  it('removes only after confirmation, and transfers ownership only after confirmation', async () => {
    removeMember.mockResolvedValueOnce(undefined);
    transferOwnership.mockResolvedValueOnce(undefined);
    renderRow();

    fireEvent.click(screen.getByRole('button', { name: 'Remove member u_2' }));
    expect(removeMember).not.toHaveBeenCalled();
    await clickInDialog('Remove member');
    await waitFor(() => expect(removeMember).toHaveBeenCalledWith('ws_1', 'u_2'));

    fireEvent.click(screen.getByRole('button', { name: 'Make member u_2 the owner' }));
    expect(transferOwnership).not.toHaveBeenCalled();
    await clickInDialog('Transfer ownership');
    await waitFor(() => expect(transferOwnership).toHaveBeenCalledWith('ws_1', 'u_2'));
  });

  it('shows an inline error when the change fails', async () => {
    updateMemberRole.mockRejectedValueOnce(new Error('401'));
    renderRow();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'analyst' } });

    expect(await screen.findByText('Could not change this member’s role.')).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('protects the last owner: no controls on the sole owner', () => {
    const { container } = renderRow({ role: 'owner', isSelf: true, ownerCount: 1 });
    expect(container.innerHTML).toBe('');
  });
});
