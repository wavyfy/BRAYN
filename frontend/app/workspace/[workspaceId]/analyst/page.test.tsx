/** @vitest-environment jsdom */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const { apiFetch, loadAiProviderStatus } = vi.hoisted(() => ({ apiFetch: vi.fn(), loadAiProviderStatus: vi.fn() }));
vi.mock('@/lib/api', async () => ({ ...(await vi.importActual<typeof import('@/lib/api')>('@/lib/api')), apiFetch }));
vi.mock('@/lib/ai-provider-status', () => ({ loadAiProviderStatus }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/app/actions', () => ({}));

import AnalystPage from './page';

const status = (s: 'active' | 'not_configured') => ({
  configured: s === 'active',
  provider: 'openai',
  model: s === 'active' ? 'gpt-a' : null,
  status: s,
  lastErrorCode: null,
  lastErrorAt: null,
  validatedAt: null,
  updatedAt: null,
  supportedModels: ['gpt-a'],
});
const open = () => AnalystPage({ params: Promise.resolve({ workspaceId: 'ws_1' }) });

describe('AnalystPage — BYOK gating', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows setup guidance instead of the question form when the workspace has no AI key', async () => {
    apiFetch.mockResolvedValue([]);
    loadAiProviderStatus.mockResolvedValue(status('not_configured'));
    render(await open());

    expect(screen.getByText('AI is not set up for this workspace')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open AI provider settings' }).getAttribute('href')).toBe('/workspace/ws_1/settings#ai-provider');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows the question form when the workspace key is active', async () => {
    apiFetch.mockResolvedValue([]);
    loadAiProviderStatus.mockResolvedValue(status('active'));
    render(await open());

    expect(screen.getByRole('textbox')).toBeTruthy();
    expect(screen.queryByText('AI is not set up for this workspace')).toBeNull();
  });

  it('lets an owner enter the OpenAI key right on the page when AI is off, but only links for other roles', async () => {
    loadAiProviderStatus.mockResolvedValue(status('not_configured'));
    apiFetch.mockImplementation(async (path: string) => (path === '/api/v1/users/me/workspaces' ? [{ id: 'ws_1', role: 'owner' }] : []));
    render(await open());
    expect(screen.getByLabelText(/api key/i)).toBeTruthy();
    cleanup();

    apiFetch.mockImplementation(async (path: string) => (path === '/api/v1/users/me/workspaces' ? [{ id: 'ws_1', role: 'support' }] : []));
    render(await open());
    expect(screen.queryByLabelText(/api key/i)).toBeNull();
    expect(screen.getByRole('link', { name: 'Open AI provider settings' })).toBeTruthy();
  });
});
