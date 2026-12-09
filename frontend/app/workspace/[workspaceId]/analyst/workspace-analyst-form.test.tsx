/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const { askMerchantBusinessAnalyst } = vi.hoisted(() => ({ askMerchantBusinessAnalyst: vi.fn() }));
vi.mock('@/app/actions', () => ({ askMerchantBusinessAnalyst }));

import { WorkspaceAnalystForm } from './workspace-analyst-form';

const ask = (question: string) => {
  fireEvent.change(screen.getByLabelText('Your question'), { target: { value: question } });
  fireEvent.click(screen.getByRole('button', { name: 'Ask BRAYN' }));
};

describe('WorkspaceAnalystForm', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('asks the existing endpoint with no customer and shows the answer', async () => {
    askMerchantBusinessAnalyst.mockResolvedValueOnce({ answer: 'Returns are accepted within 30 days.' });
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('What is our return policy?');
    expect(await screen.findByText('Returns are accepted within 30 days.')).toBeTruthy();
    expect(askMerchantBusinessAnalyst).toHaveBeenCalledWith('ws_1', 'What is our return policy?');
  });

  it('keeps the question and shows a plain error when the analyst fails', async () => {
    askMerchantBusinessAnalyst.mockRejectedValueOnce(new Error('boom'));
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('Anything?');
    expect(await screen.findByText(/couldn’t answer this question right now/)).toBeTruthy();
    expect((screen.getByLabelText('Your question') as HTMLTextAreaElement).value).toBe('Anything?');
  });

  it('notes that a currency symbol in the answer is not from BRAYN data', async () => {
    askMerchantBusinessAnalyst.mockResolvedValueOnce({ answer: 'Free shipping over $50.' });
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('Shipping?');
    expect(await screen.findByText(/doesn’t record a currency/)).toBeTruthy();
  });

  it('fills the box from an example question', () => {
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    fireEvent.click(screen.getByRole('button', { name: 'What is our return policy?' }));
    expect((screen.getByLabelText('Your question') as HTMLTextAreaElement).value).toBe('What is our return policy?');
  });

  it('says it answers from knowledge and policies only, not customer, order or revenue data', () => {
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    expect(screen.getByText(/answers only from the knowledge entries and policies/)).toBeTruthy();
    expect(screen.getByText(/does not look at customer, order or revenue data/)).toBeTruthy();
  });

  it('retries the same question from the error state', async () => {
    askMerchantBusinessAnalyst.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ answer: 'Second time works.' });
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('Shipping policy?');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Second time works.')).toBeTruthy();
    expect(askMerchantBusinessAnalyst).toHaveBeenNthCalledWith(2, 'ws_1', 'Shipping policy?');
  });
});
