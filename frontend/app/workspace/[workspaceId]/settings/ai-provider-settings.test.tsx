/** @vitest-environment jsdom */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { clickInDialog } from '@/components/ui/dialog-test-utils';

const { refresh, saveAiProviderKey, setAiProviderModel, testAiProviderKey, removeAiProviderKey } = vi.hoisted(() => ({
  refresh: vi.fn(),
  saveAiProviderKey: vi.fn(),
  setAiProviderModel: vi.fn(),
  testAiProviderKey: vi.fn(),
  removeAiProviderKey: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/actions', () => ({ saveAiProviderKey, setAiProviderModel, testAiProviderKey, removeAiProviderKey }));

import type { AiProviderStatus } from '@/lib/ai-provider';
import { AiProviderSettings } from './ai-provider-settings';

const NOT_SET: AiProviderStatus = {
  configured: false,
  provider: 'openai',
  model: null,
  status: 'not_configured',
  lastErrorCode: null,
  lastErrorAt: null,
  validatedAt: null,
  updatedAt: null,
  keyHint: null,
  supportedModels: ['gpt-a', 'gpt-b'],
};
const ACTIVE: AiProviderStatus = {
  ...NOT_SET,
  configured: true,
  model: 'gpt-a',
  status: 'active',
  validatedAt: '2026-12-01T10:00:00.000Z',
  keyHint: 'abcd',
  usage: { day: '2026-12-01', requests: 3, inputTokens: 10, outputTokens: 5, dailyRequestLimit: 500 },
};

const typeKey = (value: string) => fireEvent.change(screen.getByLabelText(/OpenAI API key/), { target: { value } });

describe('AiProviderSettings', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('saves a new key with the chosen model, clears the field and refreshes', async () => {
    saveAiProviderKey.mockResolvedValue({ ok: true, status: ACTIVE });
    render(<AiProviderSettings workspaceId="ws_1" status={NOT_SET} canManage />);

    expect(screen.getByText('Not set up')).toBeTruthy();
    const input = screen.getByLabelText('OpenAI API key') as HTMLInputElement;
    expect(input.type).toBe('password');
    expect(input.autocomplete).toBe('off');
    expect((screen.getByRole('button', { name: 'Save key' }) as HTMLButtonElement).disabled).toBe(true);

    typeKey('  sk-test-synthetic-key-0000000000  ');
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));

    await waitFor(() => expect(saveAiProviderKey).toHaveBeenCalledWith('ws_1', 'sk-test-synthetic-key-0000000000', 'gpt-b'));
    expect(await screen.findByText('Key saved. AI features are on.')).toBeTruthy();
    expect(input.value).toBe('');
    expect(refresh).toHaveBeenCalled();
  });

  it('shows the backend message when the key is rejected and keeps the field for correction', async () => {
    testAiProviderKey.mockResolvedValue({ ok: false, message: 'OpenAI rejected this API key.' });
    render(<AiProviderSettings workspaceId="ws_1" status={NOT_SET} canManage />);

    typeKey('sk-test-bad-key-000000000000000');
    fireEvent.click(screen.getByRole('button', { name: 'Test key' }));

    expect(await screen.findByText('OpenAI rejected this API key.')).toBeTruthy();
    expect((screen.getByLabelText('OpenAI API key') as HTMLInputElement).value).toBe('sk-test-bad-key-000000000000000');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('shows the active key hint, usage and a saved-key error, and removes the key after confirmation', async () => {
    removeAiProviderKey.mockResolvedValue(null);
    render(<AiProviderSettings workspaceId="ws_1" status={{ ...ACTIVE, lastErrorCode: 'quota_exceeded' }} canManage />);

    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText('sk-…abcd')).toBeTruthy();
    expect(screen.getByText(/3 of 500 AI requests used today/)).toBeTruthy();
    expect(screen.getByText(/out of quota/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    await clickInDialog('Remove key');

    await waitFor(() => expect(removeAiProviderKey).toHaveBeenCalledWith('ws_1'));
    expect(await screen.findByText('Key removed. AI features are off.')).toBeTruthy();
  });

  it('changes the model without a new key', async () => {
    setAiProviderModel.mockResolvedValue({ ok: true, status: { ...ACTIVE, model: 'gpt-b' } });
    render(<AiProviderSettings workspaceId="ws_1" status={ACTIVE} canManage />);

    expect(screen.queryByRole('button', { name: 'Use this model' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gpt-b' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use this model' }));

    await waitFor(() => expect(setAiProviderModel).toHaveBeenCalledWith('ws_1', 'gpt-b'));
  });

  it('is read-only for other roles and never shows the key hint', () => {
    render(<AiProviderSettings workspaceId="ws_1" status={{ ...ACTIVE, keyHint: undefined, usage: undefined }} canManage={false} />);

    expect(screen.getByText(/Only owners and admins can change it/)).toBeTruthy();
    expect(screen.queryByLabelText(/OpenAI API key/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/sk-…/)).toBeNull();
  });

  it('reports an unreadable status', () => {
    render(<AiProviderSettings workspaceId="ws_1" status={null} canManage />);
    expect(screen.getByText(/could not be loaded/)).toBeTruthy();
  });
});
