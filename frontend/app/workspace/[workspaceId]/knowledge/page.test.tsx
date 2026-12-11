/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api', async () => ({ ...(await vi.importActual<typeof import('@/lib/api')>('@/lib/api')), apiFetch }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const { deleteKnowledgeDocument } = vi.hoisted(() => ({ deleteKnowledgeDocument: vi.fn() }));
vi.mock('@/app/actions', () => ({ createKnowledgeEntry: vi.fn(), uploadKnowledgeDocument: vi.fn(), deleteKnowledgeDocument }));

import KnowledgePage from './page';

const entry = (type: 'knowledge' | 'policy') => ({ id: `e_${type}`, type, title: `A ${type}`, content: 'c', version: 1, updatedAt: '2026-01-01T00:00:00.000Z' });

const doc = (over: Record<string, unknown> = {}) => ({
  id: 'd_1', title: 'Returns handbook', fileName: 'returns.pdf', fileType: 'pdf', sizeBytes: 204800, status: 'ready',
  failureReason: null, characterCount: 900, chunkCount: 2, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});

async function renderPage(type: string | undefined, role = 'admin', entries = [entry('policy')], documents: unknown[] = []) {
  apiFetch.mockResolvedValueOnce(entries).mockResolvedValueOnce([{ id: 'ws_1', name: 'W', role }]).mockResolvedValueOnce(documents);
  render(await KnowledgePage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ type }) }));
}

describe('KnowledgePage type filter', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('passes a valid type to the list endpoint and marks that filter current', async () => {
    await renderPage('policy');
    expect(apiFetch.mock.calls[0]?.[0]).toBe('/api/v1/workspaces/ws_1/knowledge?type=policy');
    expect(screen.getByRole('link', { name: 'Policies' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'All' }).getAttribute('aria-current')).toBeNull();
  });

  it('ignores an unknown type value and lists everything', async () => {
    await renderPage('bogus');
    expect(apiFetch.mock.calls[0]?.[0]).toBe('/api/v1/workspaces/ws_1/knowledge');
    expect(screen.getByRole('link', { name: 'All' }).getAttribute('aria-current')).toBe('page');
  });

  it('shows a type-specific empty state', async () => {
    await renderPage('knowledge', 'support', []);
    expect(screen.getByText('No knowledge entries yet.')).toBeTruthy();
  });
});

describe('KnowledgePage documents', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lists documents with status and a readable failure reason, and shows the upload form to managers', async () => {
    await renderPage(undefined, 'owner', [], [doc(), doc({ id: 'd_2', title: 'Locked terms', status: 'failed', failureReason: 'encrypted', chunkCount: null })]);
    expect(apiFetch.mock.calls[2]?.[0]).toBe('/api/v1/workspaces/ws_1/knowledge-documents');
    expect(screen.getByText('Returns handbook')).toBeTruthy();
    expect(screen.getByText('Ready')).toBeTruthy();
    expect(screen.getAllByText('200 KB')).toHaveLength(2);
    expect(screen.getByText(/password-protected.*Upload the file again to retry/)).toBeTruthy();
    expect(screen.getByLabelText('File')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete Returns handbook' })).toBeTruthy();
  });

  it('hides upload and delete from read-only roles', async () => {
    await renderPage(undefined, 'support', [], [doc()]);
    expect(screen.queryByLabelText('File')).toBeNull();
    expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
  });

  it('deletes only after confirmation', async () => {
    await renderPage(undefined, 'admin', [], [doc()]);
    fireEvent.click(screen.getByRole('button', { name: 'Delete Returns handbook' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(deleteKnowledgeDocument).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Returns handbook' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete document' }));
    await waitFor(() => expect(deleteKnowledgeDocument).toHaveBeenCalledWith('ws_1', 'd_1'));
  });
});
