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

  it('keeps the question in the transcript and shows a plain error when the analyst fails', async () => {
    askMerchantBusinessAnalyst.mockRejectedValueOnce(new Error('boom'));
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('Anything?');
    expect(await screen.findByText(/couldn’t answer this question right now/)).toBeTruthy();
    expect(screen.getByText('Anything?')).toBeTruthy();
  });

  it('keeps earlier turns when a new question is asked, and sends with Ctrl+Enter', async () => {
    askMerchantBusinessAnalyst.mockResolvedValueOnce({ answer: 'First answer.' }).mockResolvedValueOnce({ answer: 'Second answer.' });
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('First?');
    expect(await screen.findByText('First answer.')).toBeTruthy();
    const box = screen.getByLabelText('Your question');
    fireEvent.change(box, { target: { value: 'Second?' } });
    fireEvent.keyDown(box, { key: 'Enter', ctrlKey: true });
    expect(await screen.findByText('Second answer.')).toBeTruthy();
    expect(screen.getByText('First answer.')).toBeTruthy();
    expect(screen.getByText('First?')).toBeTruthy();
  });

  it('offers suggestions built from the workspace entries and shows the real counts', () => {
    render(<WorkspaceAnalystForm workspaceId="ws_1" suggestions={['What does our “Returns” policy say?']} counts={{ knowledge: 3, policies: 1 }} />);
    expect(screen.getByRole('button', { name: 'What does our “Returns” policy say?' })).toBeTruthy();
    expect(screen.getByText(/Drawing on 3 knowledge entries · 1 policy/)).toBeTruthy();
  });

  it('points to Knowledge & Policies when nothing has been added', () => {
    render(<WorkspaceAnalystForm workspaceId="ws_1" counts={{ knowledge: 0, policies: 0 }} />);
    expect(screen.getByRole('link', { name: 'Add knowledge or a policy' }).getAttribute('href')).toBe('/workspace/ws_1/knowledge');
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

  it('says what it answers from, that it hides customer details and never totals currency-less amounts', () => {
    render(<WorkspaceAnalystForm workspaceId="ws_1" uploads />);
    expect(screen.getByText(/knowledge entries, policies, uploaded documents and workspace counts/)).toBeTruthy();
    expect(screen.getByText(/does not see individual customer details/)).toBeTruthy();
    expect(screen.getByText(/does not total order amounts/)).toBeTruthy();
  });

  it('lists the cited sources with links to the knowledge they came from', async () => {
    askMerchantBusinessAnalyst.mockResolvedValueOnce({
      answer: 'Minimum is 50 units [D1]. See the policy [K1].',
      sources: [
        { ref: 'K1', kind: 'knowledge_entry', entryId: 'e_1', title: 'Wholesale' },
        { ref: 'D1', kind: 'document', documentId: 'd_1', title: 'Supplier terms', chunk: 2 },
      ],
    });
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('Minimum?');
    const doc = await screen.findByRole('link', { name: /\[D1\]\s*Supplier terms · section 2/ });
    expect(doc.getAttribute('href')).toBe('/workspace/ws_1/knowledge');
    expect(screen.getByRole('link', { name: /\[K1\]\s*Wholesale/ }).getAttribute('href')).toBe('/workspace/ws_1/knowledge/e_1');
  });

  it('retries the same question from the error state', async () => {
    askMerchantBusinessAnalyst.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ answer: 'Second time works.' });
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    ask('Shipping policy?');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Second time works.')).toBeTruthy();
    expect(askMerchantBusinessAnalyst).toHaveBeenNthCalledWith(2, 'ws_1', 'Shipping policy?');
  });

  it('chat behaviour: Enter sends, Shift+Enter does not, and New chat clears the transcript', async () => {
    askMerchantBusinessAnalyst.mockResolvedValueOnce({ answer: 'Sent with Enter.' });
    render(<WorkspaceAnalystForm workspaceId="ws_1" />);
    const box = screen.getByLabelText('Your question');
    fireEvent.change(box, { target: { value: 'Line one' } });
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(askMerchantBusinessAnalyst).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(await screen.findByText('Sent with Enter.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByText('Sent with Enter.')).toBeNull();
    expect(screen.getByText('What would you like to know?')).toBeTruthy();
  });
});
