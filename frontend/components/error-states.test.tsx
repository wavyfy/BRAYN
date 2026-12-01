/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

import { ApiErrorState } from './api-error-state';
import { RouteError } from './route-error';

describe('error states', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('never shows a thrown error message, and retrying re-fetches the server data as well as resetting', () => {
    const reset = vi.fn();
    render(<RouteError error={new Error('fetch failed')} reset={reset} />);

    expect(screen.queryByText(/fetch failed/)).toBeNull();
    expect(screen.getByRole('heading', { level: 1, name: 'Something went wrong' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it.each([500, 502, 503, 408, 429])('offers a retry with fixed text for a %i', (status) => {
    render(<ApiErrorState status={status} message="upstream connect error" backHref="/" />);

    expect(screen.queryByText('upstream connect error')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the backend message and offers no retry when access is refused', () => {
    render(<ApiErrorState status={403} message="Your role does not permit this action." backHref="/" />);

    expect(screen.getByRole('heading', { level: 1, name: 'Access denied' })).toBeTruthy();
    expect(screen.getByText('Your role does not permit this action.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
