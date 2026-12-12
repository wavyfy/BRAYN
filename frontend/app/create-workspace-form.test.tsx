/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const create = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn());
vi.mock('./actions', () => ({ createWorkspace: create }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

import { CreateWorkspaceForm } from './create-workspace-form';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Create workspace' }));

describe('CreateWorkspaceForm', () => {
  it('rejects an empty or whitespace-only name inline without calling the API', () => {
    render(<CreateWorkspaceForm />);
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: '   ' } });
    submit();

    expect(screen.getByText('Enter a workspace name.')).toBeTruthy();
    expect(screen.getByLabelText('Workspace name').getAttribute('aria-invalid')).toBe('true');
    expect(create).not.toHaveBeenCalled();
  });

  it('sends the trimmed name and opens the new workspace', async () => {
    create.mockResolvedValue({ id: 'ws_9' });
    render(<CreateWorkspaceForm />);
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: '  Acme Inc.  ' } });
    submit();

    await waitFor(() => expect(push).toHaveBeenCalledWith('/workspace/ws_9'));
    expect(create).toHaveBeenCalledWith('Acme Inc.');
  });

  it('keeps the name and offers a retry when the API fails', async () => {
    create.mockRejectedValue(new Error('boom'));
    render(<CreateWorkspaceForm />);
    fireEvent.change(screen.getByLabelText('Workspace name'), { target: { value: 'Acme' } });
    submit();

    expect((await screen.findByRole('alert')).textContent).toMatch(/Could not create the workspace/);
    expect((screen.getByLabelText('Workspace name') as HTMLInputElement).value).toBe('Acme');
    expect((screen.getByRole('button', { name: 'Create workspace' }) as HTMLButtonElement).disabled).toBe(false);
  });
});
