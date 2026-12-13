/** @vitest-environment jsdom */
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { AiProviderStatus } from '@/lib/ai-provider';
import { AiSetupCard } from './ai-setup-card';

const base: AiProviderStatus = {
  configured: false,
  provider: 'openai',
  model: null,
  status: 'not_configured',
  lastErrorCode: null,
  lastErrorAt: null,
  validatedAt: null,
  updatedAt: null,
  supportedModels: ['gpt-a'],
};

describe('AiSetupCard (BYOK onboarding)', () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(cleanup);

  it('offers setup to managers and remembers "Skip for now" per workspace', async () => {
    const { unmount } = render(<AiSetupCard workspaceId="ws_1" status={base} canManage />);

    expect((await screen.findByRole('link', { name: 'Set up AI' })).getAttribute('href')).toBe('/workspace/ws_1/settings#ai-provider');
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(screen.queryByText(/Turn on AI/)).toBeNull();
    unmount();

    render(<AiSetupCard workspaceId="ws_1" status={base} canManage />);
    await Promise.resolve();
    expect(screen.queryByText(/Turn on AI/)).toBeNull();
    render(<AiSetupCard workspaceId="ws_2" status={base} canManage />);
    expect(await screen.findByText(/Turn on AI/)).toBeTruthy();
  });

  it('tells other roles to ask an owner or admin, without actions', async () => {
    render(<AiSetupCard workspaceId="ws_1" status={base} canManage={false} />);
    expect(await screen.findByText(/Ask a workspace owner or admin/)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('keeps a rejected key visible even after a skip, and hides when AI is active', async () => {
    window.localStorage.setItem('brayn:ai-setup-skipped:ws_1', '1');
    const { rerender } = render(<AiSetupCard workspaceId="ws_1" status={{ ...base, configured: true, status: 'invalid' }} canManage />);
    expect(await screen.findByText('Your OpenAI key needs attention')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Skip for now' })).toBeNull();

    rerender(<AiSetupCard workspaceId="ws_1" status={{ ...base, configured: true, status: 'active' }} canManage />);
    expect(screen.queryByText(/OpenAI key/)).toBeNull();
  });
});
