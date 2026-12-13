/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const rename = vi.hoisted(() => vi.fn());
vi.mock('../../actions', () => ({ renameWorkspace: rename }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { RenameWorkspaceForm } from './rename-workspace-form';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('RenameWorkspaceForm', () => {
  it('disables Save until the name changes', () => {
    render(<RenameWorkspaceForm workspaceId="ws_1" currentName="Acme" />);
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Acme Co' } });
    expect(save.disabled).toBe(false);
  });

  it('shows an inline error for an empty name and sends nothing', () => {
    render(<RenameWorkspaceForm workspaceId="ws_1" currentName="Acme" />);
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: ' ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(screen.getByText('Enter a workspace name.')).toBeTruthy();
    expect(rename).not.toHaveBeenCalled();
  });

  it('saves the trimmed name and confirms', async () => {
    rename.mockResolvedValue({});
    render(<RenameWorkspaceForm workspaceId="ws_1" currentName="Acme" />);
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: ' Acme Co ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.getByText(/Workspace name saved/)).toBeTruthy());
    expect(rename).toHaveBeenCalledWith('ws_1', 'Acme Co');
  });
});
