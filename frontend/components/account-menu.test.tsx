/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';

/** Clerk's UserButton, reduced to what matters here: it renders its container only once clerk-js has loaded. */
const clerk = vi.hoisted(() => ({ loaded: false }));
vi.mock('@clerk/nextjs', () => ({
  UserButton: () => (clerk.loaded ? <div data-clerk-component="UserButton" /> : null),
}));

import { UserButton } from '@clerk/nextjs';
import { AccountMenu } from './account-menu';

/** Server-render with Clerk not loaded, then hydrate after clerk-js has already loaded: the script won the race. */
async function hydrateAfterClerkLoaded(node: React.ReactElement) {
  clerk.loaded = false;
  const container = document.createElement('div');
  container.innerHTML = renderToString(node);
  document.body.append(container);
  clerk.loaded = true;
  const recoverable = vi.fn();
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  // jsdom prints every uncaught error it sees; the control case triggers one on purpose.
  const swallow = (event: Event) => event.preventDefault();
  window.addEventListener('error', swallow);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root: ReturnType<typeof hydrateRoot> | undefined;
  await act(async () => {
    root = hydrateRoot(container, node, { onRecoverableError: recoverable });
  });
  const result = { container, recoverable, consoleErrors: consoleError.mock.calls.length };
  consoleError.mockRestore();
  window.removeEventListener('error', swallow);
  return { ...result, unmount: () => act(async () => root!.unmount()) };
}

describe('Clerk account menu hydration', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    clerk.loaded = false;
  });

  it('control: a bare UserButton reproduces the mismatch when clerk-js loads before hydration', async () => {
    const run = await hydrateAfterClerkLoaded(<UserButton />);
    expect(run.recoverable).toHaveBeenCalled();
    await run.unmount();
  });

  it('AccountMenu hydrates cleanly when clerk-js loads first, then shows the menu', async () => {
    const run = await hydrateAfterClerkLoaded(<AccountMenu placeholderClassName="h-7 w-7" />);
    expect(run.recoverable).not.toHaveBeenCalled();
    expect(run.consoleErrors).toBe(0);
    expect(run.container.querySelector('[data-clerk-component="UserButton"]')).not.toBeNull();
    await run.unmount();
  });

  it('the server markup is a sized placeholder that screen readers skip', () => {
    clerk.loaded = false;
    const html = renderToString(<AccountMenu placeholderClassName="h-7 w-7" />);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('h-7 w-7');
    expect(html).not.toContain('data-clerk-component');
  });
});
