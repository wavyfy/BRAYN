/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api', async () => ({ ...(await vi.importActual<typeof import('@/lib/api')>('@/lib/api')), apiFetch }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const { deleteKnowledgeDocument, uploadKnowledgeDocument } = vi.hoisted(() => ({ deleteKnowledgeDocument: vi.fn(), uploadKnowledgeDocument: vi.fn() }));
vi.mock('@/app/actions', () => ({ createKnowledgeEntry: vi.fn(), uploadKnowledgeDocument, deleteKnowledgeDocument }));

import KnowledgePage from './page';
import { ApiError } from '@/lib/api';

const entry = (type: 'knowledge' | 'policy') => ({ id: `e_${type}`, type, title: `A ${type}`, content: 'c', version: 1, updatedAt: '2026-01-01T00:00:00.000Z' });

const doc = (over: Record<string, unknown> = {}) => ({
  id: 'd_1', title: 'Returns handbook', fileName: 'returns.pdf', fileType: 'pdf', sizeBytes: 204800, status: 'ready',
  failureReason: null, characterCount: 900, chunkCount: 2, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});

// Flag on for every case except the flag-off one, which stubs it back.
beforeEach(() => vi.stubEnv('BRAYN_KNOWLEDGE_UPLOAD_UI', 'true'));

async function renderPage(type: string | undefined, role = 'admin', entries = [entry('policy')], documents: unknown[] = []) {
  apiFetch.mockResolvedValueOnce(entries).mockResolvedValueOnce([{ id: 'ws_1', name: 'W', role }]).mockResolvedValueOnce(documents);
  render(await KnowledgePage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ type }) }));
}

describe('KnowledgePage type filter', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    apiFetch.mockReset();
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
    apiFetch.mockReset();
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

  it('with the flag off shows no documents UI and never calls the documents endpoint', async () => {
    vi.stubEnv('BRAYN_KNOWLEDGE_UPLOAD_UI', '');
    await renderPage(undefined, 'owner', []);
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('Documents')).toBeNull();
    expect(screen.queryByLabelText('File')).toBeNull();
  });

  it('keeps the entries when the document list fails', async () => {
    apiFetch.mockResolvedValueOnce([entry('policy')]).mockResolvedValueOnce([{ id: 'ws_1', name: 'W', role: 'owner' }]).mockRejectedValueOnce(new ApiError(404, 'not_found', 'Not Found'));
    render(await KnowledgePage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({}) }));
    expect(screen.getByText('A policy')).toBeTruthy();
    expect(screen.getByText(/Documents could not be loaded/)).toBeTruthy();
  });

  it('rejects an unsupported file type before uploading', async () => {
    await renderPage(undefined, 'owner', []);
    fireEvent.change(screen.getByLabelText('File'), { target: { files: [new File(['x'], 'run.exe')] } });
    fireEvent.submit(screen.getByLabelText('File').closest('form')!);
    expect(await screen.findByText('Choose a PDF, DOCX, TXT or Markdown file.')).toBeTruthy();
    expect(uploadKnowledgeDocument).not.toHaveBeenCalled();
  });

  it('rejects a file over 1 MB before uploading', async () => {
    await renderPage(undefined, 'owner', []);
    fireEvent.change(screen.getByLabelText('File'), { target: { files: [new File(['x'.repeat(1_000_001)], 'big.txt')] } });
    fireEvent.submit(screen.getByLabelText('File').closest('form')!);
    expect(await screen.findByText('The file is larger than the 1 MB limit.')).toBeTruthy();
    expect(uploadKnowledgeDocument).not.toHaveBeenCalled();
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
