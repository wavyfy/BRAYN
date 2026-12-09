/** @vitest-environment jsdom */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return { ...actual, apiFetch };
});

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { ApiError } from '@/lib/api';
import CustomersPage from './page';

describe('CustomersPage', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('lists customers with name/email and searches by the given query', async () => {
    apiFetch.mockResolvedValueOnce({
      customers: [{ canonicalCustomerId: 'cust_1', email: 'jane@example.com', firstName: 'Jane', lastName: 'Doe' }],
      page: 1,
      limit: 20,
      hasMore: false,
    });

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ search: 'jane' }) }));

    expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('search=jane'));
    expect(screen.getByText('Jane Doe')).toBeTruthy();
    // Once under the name (narrow screens) and once in the Email column (wide screens); CSS shows one of them.
    expect(screen.getAllByText('jane@example.com')).toHaveLength(2);
    expect((screen.getByPlaceholderText('Search by email…') as HTMLInputElement).value).toBe('jane');
  });

  it('renders Previous/Next pagination controls reflecting the current page and hasMore', async () => {
    apiFetch.mockResolvedValueOnce({
      customers: [{ canonicalCustomerId: 'cust_1', email: 'jane@example.com', firstName: 'Jane', lastName: 'Doe' }],
      page: 2,
      limit: 20,
      hasMore: true,
    });

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ page: '2' }) }));

    expect(apiFetch).toHaveBeenCalledWith(expect.stringContaining('page=2'));
    const previous = screen.getByRole('link', { name: /Previous/ });
    const next = screen.getByRole('link', { name: /Next/ });
    expect(previous.getAttribute('href')).toContain('page=1');
    expect(previous.getAttribute('aria-disabled')).toBe('false');
    expect(next.getAttribute('href')).toContain('page=3');
    expect(next.getAttribute('aria-disabled')).toBe('false');
  });

  it('hides pagination controls entirely on page 1 with no more data', async () => {
    apiFetch.mockResolvedValueOnce({
      customers: [{ canonicalCustomerId: 'cust_1', email: 'jane@example.com', firstName: null, lastName: null }],
      page: 1,
      limit: 20,
      hasMore: false,
    });

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({}) }));

    expect(screen.queryByRole('link', { name: /Previous/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Next/ })).toBeNull();
  });

  it('renders the no-customers empty state when the workspace has no customers and no search is active', async () => {
    apiFetch.mockResolvedValueOnce({ customers: [], page: 1, limit: 20, hasMore: false });

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({}) }));

    expect(screen.getByText('No customers yet — connect an integration and run an import to get started.')).toBeTruthy();
  });

  it('renders the no-search-results empty state when a search returns nothing', async () => {
    apiFetch.mockResolvedValueOnce({ customers: [], page: 1, limit: 20, hasMore: false });

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ search: 'nobody' }) }));

    expect(screen.getByText('No customers match that search.')).toBeTruthy();
  });

  it('renders the inline API error state instead of crashing when the request fails', async () => {
    apiFetch.mockRejectedValueOnce(new ApiError(403, 'UNAUTHORIZED', 'Your role does not permit this action.'));

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Access denied')).toBeTruthy();
    expect(screen.getByText('Your role does not permit this action.')).toBeTruthy();
  });

  it('after an erasure, shows a confirmation that names no one; without the flag it shows nothing', async () => {
    apiFetch.mockResolvedValueOnce({ customers: [], page: 1, limit: 20, hasMore: false });
    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ erased: '1' }) }));
    expect(screen.getByRole('status').textContent).toBe(
      'Customer erased. Their records and orders were permanently deleted, and their identifiers are blocked from re-import.',
    );
    cleanup();

    apiFetch.mockResolvedValueOnce({ customers: [], page: 1, limit: 20, hasMore: false });
    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({}) }));
    expect(screen.queryByText(/Customer erased/)).toBeNull();
  });

  it('trims the search, clamps a bad page to 1, and says search is email-only', async () => {
    apiFetch.mockResolvedValueOnce({ customers: [{ canonicalCustomerId: 'c1', email: 'jane@example.com', firstName: null, lastName: null }], page: 1, limit: 20, hasMore: false });

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ search: '  jane  ', page: '-3' }) }));

    const url = apiFetch.mock.calls[0]?.[0] as string;
    expect(url).toContain('page=1');
    expect(url).toContain('search=jane');
    expect(url).not.toContain('%20');
    expect(screen.getByText('Search matches email addresses only.')).toBeTruthy();
    expect(screen.getByText(/Results for/).textContent).toContain('jane');
    expect(screen.getByRole('link', { name: 'Clear search' })).toBeTruthy();
  });

  it('on a page past the end, offers a way back instead of claiming there are no customers', async () => {
    apiFetch.mockResolvedValueOnce({ customers: [], page: 9, limit: 20, hasMore: false });

    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({ page: '9' }) }));

    expect(screen.getByText('No more customers')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Back to first page' }).getAttribute('href')).toContain('page=1');
    expect(screen.queryByText(/No customers yet/)).toBeNull();
  });

  it('offers a retry on a retryable API failure', async () => {
    apiFetch.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Service unavailable.'));
    render(await CustomersPage({ params: Promise.resolve({ workspaceId: 'ws_1' }), searchParams: Promise.resolve({}) }));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});
