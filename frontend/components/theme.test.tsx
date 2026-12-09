/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { parseTheme, THEMES } from '@/lib/theme';
import { ThemeProvider, ThemeToggle } from './theme';

const tree = (initial: (typeof THEMES)[number]) => (
  <ThemeProvider initial={initial}>
    {/* The shell renders the toggle twice (desktop sidebar and mobile bar). */}
    <ThemeToggle />
    <ThemeToggle />
  </ThemeProvider>
);
const selects = () => screen.getAllByRole('combobox', { name: 'Theme' }) as HTMLSelectElement[];

describe('theme preference', () => {
  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
    delete document.documentElement.dataset.theme;
    document.cookie = 'brayn-theme=; Max-Age=0; Path=/';
  });

  it('accepts only the three themes and falls back to system', () => {
    expect(THEMES.map((theme) => parseTheme(theme))).toEqual(['light', 'dark', 'system']);
    expect([undefined, '', 'blue', 'DARK', 'dark; Path=/'].map(parseTheme)).toEqual(Array(5).fill('system'));
  });

  it('offers Light, Dark and System, each select with its own label', () => {
    render(tree('system'));
    const [first, second] = selects();
    expect([...first!.options].map((o) => o.text)).toEqual(['Light', 'Dark', 'System']);
    expect(first!.id).not.toBe(second!.id);
  });

  it('applies a choice at once, saves it in a cookie and keeps every toggle in step', () => {
    render(tree('system'));
    for (const choice of ['dark', 'light', 'system'] as const) {
      fireEvent.change(selects()[0]!, { target: { value: choice } });
      expect(document.documentElement.dataset.theme).toBe(choice);
      expect(document.cookie).toContain(`brayn-theme=${choice}`);
      expect(selects().map((s) => s.value)).toEqual([choice, choice]);
    }
  });

  it.each(THEMES)('hydrates the server markup for %s without a mismatch', async (initial) => {
    const container = document.createElement('div');
    container.innerHTML = renderToString(tree(initial));
    document.body.append(container);
    const recoverable = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    let root: ReturnType<typeof hydrateRoot> | undefined;
    await act(async () => {
      root = hydrateRoot(container, tree(initial), { onRecoverableError: recoverable });
    });
    expect(recoverable).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect([...container.querySelectorAll('select')].map((s) => s.value)).toEqual([initial, initial]);
    await act(async () => root!.unmount());
    consoleError.mockRestore();
  });
});
