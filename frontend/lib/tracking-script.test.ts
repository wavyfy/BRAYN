import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

/** Runs public/tracking.js against a fake page so what it sends, and what it stores, can be asserted. */
const source = readFileSync('public/tracking.js', 'utf8');

function loadScript(win: Record<string, unknown>, attrs: Record<string, string>, sent: string[]) {
  const store = () => {
    const data = new Map<string, string>();
    return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
  };
  Object.assign(win, { localStorage: store(), sessionStorage: store(), crypto: { randomUUID: () => crypto.randomUUID() } });
  const doc = { currentScript: { getAttribute: (name: string) => attrs[name] ?? null }, referrer: '', title: 'Home' };
  const nav = { sendBeacon: (url: string) => (sent.push(url), true) };
  new Function('window', 'document', 'navigator', 'location', 'fetch', 'Blob', source)(win, doc, nav, { href: 'https://shop.test/' }, vi.fn(), Blob);
}

const attrs = { 'data-api-base': 'https://api.test', 'data-workspace-id': 'ws_1', 'data-write-key': 'k' };

describe('tracking.js', () => {
  it('sends one page_view when the script is loaded', () => {
    const sent: string[] = [];
    loadScript({}, attrs, sent);
    expect(sent).toHaveLength(1);
  });

  it('a second copy on the same page (manual snippet plus app embed) sends nothing and keeps the first copy', () => {
    const sent: string[] = [];
    const win: Record<string, unknown> = {};
    loadScript(win, attrs, sent);
    const track = (win.brayn as { track: unknown }).track;
    loadScript(win, attrs, sent);
    expect(sent).toHaveLength(1);
    expect((win.brayn as { track: unknown }).track).toBe(track);
  });

  it('a misconfigured first copy does not block a correctly configured second one', () => {
    const sent: string[] = [];
    const win: Record<string, unknown> = {};
    loadScript(win, { 'data-api-base': 'https://api.test' }, sent);
    expect(sent).toHaveLength(0);
    loadScript(win, attrs, sent);
    expect(sent).toHaveLength(1);
  });
});
