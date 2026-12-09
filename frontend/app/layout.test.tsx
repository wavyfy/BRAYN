import { describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

const cookie = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: (name: string) => (name === 'brayn-theme' && cookie.value !== undefined ? { value: cookie.value } : undefined) }),
}));
vi.mock('next/font/google', () => ({ Inter: () => ({ variable: 'inter' }), Newsreader: () => ({ variable: 'display' }) }));
vi.mock('@clerk/nextjs', () => ({ ClerkProvider: ({ children }: { children: unknown }) => children }));
vi.mock('./globals.css', () => ({}));

import RootLayout from './layout';

describe('RootLayout theme', () => {
  it.each([
    [undefined, 'system'],
    ['light', 'light'],
    ['dark', 'dark'],
    ['system', 'system'],
    ['"><script>', 'system'],
  ])('renders cookie %s as data-theme %s on the server', async (value, expected) => {
    cookie.value = value;
    const element = (await RootLayout({ children: null })) as ReactElement<{ children: ReactElement<{ 'data-theme': string }> }>;
    expect(element.props.children.props['data-theme']).toBe(expected);
  });
});
