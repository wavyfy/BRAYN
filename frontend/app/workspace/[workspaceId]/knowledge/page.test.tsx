/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api', async () => ({ ...(await vi.importActual<typeof import('@/lib/api')>('@/lib/api')), apiFetch }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/actions', () => ({ createKnowledgeEntry: vi.fn() }));

import KnowledgePage from './page';

const entry = (type: 'knowledge' | 'policy') => ({ id: `e_${type}`, type, title: `A ${type}`, content: 'c', version: 1, updatedAt: '2026-01-01T00:00:00.000Z' });

async function renderPage(type: string | undefined, role = 'admin', entries = [entry('policy')]) {
  apiFetch.mockResolvedValueOnce(entries).mockResolvedValueOnce([{ id: 'ws_1', name: 'W', role }]);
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
