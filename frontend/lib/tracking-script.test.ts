import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

/** Runs public/tracking.js against a fake page so what it sends, and what it stores, can be asserted. */
const source = readFileSync('public/tracking.js', 'utf8');

function loadScript(win: Record<string, unknown>, attrs: Record<string, string>, sent: string[]) {
  const store = () => {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
      removeItem: (key: string) => void data.delete(key),
    };
  };
  if (!win.localStorage) Object.assign(win, { localStorage: store(), sessionStorage: store() });
  Object.assign(win, { crypto: { randomUUID: () => crypto.randomUUID() } });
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

  describe('consent mode (data-consent="required")', () => {
    const gated = { ...attrs, 'data-consent': 'required' };
    type Win = Record<string, unknown> & { brayn?: { track: (t: string) => void; consent: (g: boolean) => void } };
    const stored = (win: Win) => [...(win.localStorage as { data: Map<string, string> }).data.keys(), ...(win.sessionStorage as { data: Map<string, string> }).data.keys()];

    it('creates no ids, stores nothing and sends nothing before consent, and drops track() calls', () => {
      const sent: string[] = [];
      const win: Win = {};
      loadScript(win, gated, sent);
      win.brayn!.track('product_view');
      expect(sent).toHaveLength(0);
      expect(stored(win)).toHaveLength(0);
    });

    it('consent(true) creates the ids and sends the page_view once; later track() calls send', () => {
      const sent: string[] = [];
      const win: Win = {};
      loadScript(win, gated, sent);
      win.brayn!.consent(true);
      win.brayn!.consent(true);
      expect(sent).toHaveLength(1);
      expect(stored(win)).toHaveLength(2);
      win.brayn!.track('search');
      expect(sent).toHaveLength(2);
    });

    it('consent(false) stops sending and erases the stored ids', () => {
      const sent: string[] = [];
      const win: Win = {};
      loadScript(win, gated, sent);
      win.brayn!.consent(true);
      win.brayn!.consent(false);
      win.brayn!.track('search');
      expect(sent).toHaveLength(1);
      expect(stored(win)).toHaveLength(0);
    });

    it('page reload: nothing is sent or created until the banner grants consent again, then the same visitor id is reused', () => {
      const sent: string[] = [];
      const first: Win = {};
      loadScript(first, gated, sent);
      first.brayn!.consent(true);
      const visitorId = (first.localStorage as { getItem(k: string): string | null }).getItem('brayn_visitor_id');
      expect(visitorId).toBeTruthy();

      // Reload: new window object, same browser storage.
      const reloaded: Win = { localStorage: first.localStorage, sessionStorage: first.sessionStorage };
      const before = sent.length;
      loadScript(reloaded, gated, sent);
      reloaded.brayn!.track('search');
      expect(sent).toHaveLength(before);
      reloaded.brayn!.consent(true);
      expect((reloaded.localStorage as { getItem(k: string): string | null }).getItem('brayn_visitor_id')).toBe(visitorId);
      expect(sent).toHaveLength(before + 1);
    });

    it('withdrawn consent survives a reload: the ids are gone, so a later grant starts a new visitor', () => {
      const sent: string[] = [];
      const first: Win = {};
      loadScript(first, gated, sent);
      first.brayn!.consent(true);
      const visitorId = (first.localStorage as { getItem(k: string): string | null }).getItem('brayn_visitor_id');
      first.brayn!.consent(false);

      const reloaded: Win = { localStorage: first.localStorage, sessionStorage: first.sessionStorage };
      loadScript(reloaded, gated, sent);
      expect(stored(reloaded)).toHaveLength(0);
      reloaded.brayn!.consent(true);
      expect((reloaded.localStorage as { getItem(k: string): string | null }).getItem('brayn_visitor_id')).not.toBe(visitorId);
    });

    it('without the attribute behaviour is unchanged: tracks immediately', () => {
      const sent: string[] = [];
      loadScript({}, attrs, sent);
      expect(sent).toHaveLength(1);
    });
  });
});
