import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, inArray } from 'drizzle-orm';
import { AppModule } from '../../app.module';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { websiteVisitors } from '../../database/schema/website-visitors';
import { websiteSessions } from '../../database/schema/website-sessions';
import { websiteEvents } from '../../database/schema/website-events';
import { IntegrationService } from '../integration/integration.service';
import { IntegrationController } from '../integration/integration.controller';
import { ShopifyAdapter } from '../integration/providers/shopify/shopify.adapter';
import { ShopifyPixelService } from '../integration/providers/shopify/shopify-pixel.service';
import { WebsiteTrackingKeyService } from './website-tracking-key.service';
import { WebsiteEventIngestService } from './website-event-ingest.service';
import type { IngestWebsiteEventInput } from './dto/ingest-website-event.schema';

/**
 * Shopify app-pixel channel against a real (disposable) DB with a mocked Shopify Admin API: encrypted credential
 * round-trip, token-scoped tenant isolation, replay dedupe, legacy-snippet pause, failed provisioning, uninstall
 * revocation and reinstall. Consent itself is enforced by Shopify in the browser, so it is covered by the extension tests.
 */
describe('Shopify pixel channel (real DB, mocked Shopify)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let ingest: WebsiteEventIngestService;
  let pixel: ShopifyPixelService;
  let keys: WebsiteTrackingKeyService;
  let integrationService: IntegrationService;
  let adapter: ShopifyAdapter;

  const a = randomUUID();
  const b = randomUUID();
  const c = randomUUID();
  const ip = '127.0.0.1';
  const event = (overrides: Partial<IngestWebsiteEventInput> = {}): IngestWebsiteEventInput => ({
    visitorId: 'pixel-visitor',
    sessionId: `session-${randomUUID()}`,
    eventId: `evt-${randomUUID()}`,
    eventType: 'page_view',
    ...overrides,
  });
  const token = async (ws: string) => (await integrationService.getCredentials(ws, 'website_tracking'))?.pixelToken as string;
  const eventCount = async (ws: string) => (await db.client.select({ id: websiteEvents.id }).from(websiteEvents).where(eq(websiteEvents.workspaceId, ws))).length;

  beforeAll(async () => {
    process.env.SHOPIFY_WEB_PIXEL_ENABLED = 'true';
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    db = moduleRef.get(DatabaseService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires a disposable database.');
    ingest = moduleRef.get(WebsiteEventIngestService);
    pixel = moduleRef.get(ShopifyPixelService);
    keys = moduleRef.get(WebsiteTrackingKeyService);
    integrationService = moduleRef.get(IntegrationService);
    adapter = moduleRef.get(ShopifyAdapter);
    // Shopify authorization probe used before activation (re)connects tracking: never reach the real Shopify from tests.
    vi.spyOn(adapter, 'fetchShopIdentity').mockResolvedValue({ shopId: '1', myshopifyDomain: 'test.myshopify.com' });

    for (const [id, shop] of [[a, 'a-store.myshopify.com'], [b, 'b-store.myshopify.com'], [c, 'c-store.myshopify.com']] as const) {
      await db.client.insert(workspaces).values({ id, name: 'Shopify Pixel Test Workspace' });
      await integrationService.connect(id, 'shopify');
      await integrationService.setCredentials(id, 'shopify', { shopDomain: shop, accessToken: `tok-${shop}` });
    }
  }, 60_000);

  afterAll(async () => {
    delete process.env.SHOPIFY_WEB_PIXEL_ENABLED;
    vi.restoreAllMocks();
    if (!db?.isConfigured()) return;
    const ids = [a, b, c];
    await db.client.delete(websiteEvents).where(inArray(websiteEvents.workspaceId, ids));
    await db.client.delete(websiteSessions).where(inArray(websiteSessions.workspaceId, ids));
    await db.client.delete(websiteVisitors).where(inArray(websiteVisitors.workspaceId, ids));
    await db.client.delete(integrations).where(inArray(integrations.workspaceId, ids));
    await db.client.delete(workspaces).where(inArray(workspaces.id, ids));
    await moduleRef?.close();
  }, 60_000);

  it('failed provisioning leaves the legacy snippet working and records only the failure', async () => {
    await integrationService.connect(a, 'website_tracking');
    const { writeKey } = await keys.generate(a);
    await keys.setAllowedOrigins(a, ['https://a-shop.example']);
    vi.spyOn(adapter, 'upsertWebPixel').mockRejectedValueOnce(new Error('Access denied for webPixelCreate'));

    const state = await pixel.activate(a);
    expect(state).toMatchObject({ mode: 'legacy', status: 'failed', failureReason: 'missing_scope' });
    expect(await token(a)).toBeUndefined();
    await expect(ingest.ingest(a, event(), { writeKey, origin: 'https://a-shop.example', ip })).resolves.toMatchObject({ status: 'accepted' });
  });

  it('activation provisions a pixel, accepts its events, pauses the legacy snippet and rejects another workspace’s token', async () => {
    const upsert = vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/1' });
    const { writeKey } = (await integrationService.getCredentials(a, 'website_tracking')) as { writeKey: string };
    await pixel.activate(b);

    await expect(pixel.activate(a)).resolves.toMatchObject({ mode: 'pixel', status: 'active', failureReason: null });
    const tokenA = await token(a);
    const tokenB = await token(b);
    expect(tokenA).not.toEqual(tokenB);
    expect(upsert.mock.calls.at(-1)![1]).toMatchObject({ workspaceId: a, pixelToken: tokenA });

    // No Origin, no write key: the pixel authenticates by its scoped token alone.
    await expect(ingest.ingestPixel(a, event(), { pixelToken: tokenA, ip })).resolves.toMatchObject({ status: 'accepted' });
    expect(await eventCount(a)).toBeGreaterThan(0);
    const stored = await db.client.select().from(websiteEvents).where(and(eq(websiteEvents.workspaceId, a)));
    expect(stored.some((row) => JSON.stringify(row.payload).includes('shopify_pixel'))).toBe(true);

    // Cross-workspace: B's token never opens A, A's never opens B.
    const before = await eventCount(a);
    await expect(ingest.ingestPixel(a, event(), { pixelToken: tokenB, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(ingest.ingestPixel(b, event(), { pixelToken: tokenA, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await eventCount(a)).toBe(before);

    // Legacy snippet is acknowledged but paused — no duplicate rows.
    await expect(ingest.ingest(a, event(), { writeKey, origin: 'https://a-shop.example', ip })).resolves.toMatchObject({ status: 'paused' });
    expect(await eventCount(a)).toBe(before);
  });

  it('replaying the same event id is a duplicate, not a second row', async () => {
    const tokenA = await token(a);
    const e = event({ eventId: `replay-${randomUUID()}` });
    await ingest.ingestPixel(a, e, { pixelToken: tokenA, ip });
    const once = await eventCount(a);
    await expect(ingest.ingestPixel(a, e, { pixelToken: tokenA, ip })).resolves.toMatchObject({ status: 'duplicate' });
    expect(await eventCount(a)).toBe(once);
  });

  it('cannot attach pixel events to an existing (e.g. customer-linked) legacy visitor: pixel ids live in a px_ namespace', async () => {
    const [legacy] = await db.client.insert(websiteVisitors).values({ workspaceId: a, visitorId: 'legacy-linked-visitor' }).returning();
    await ingest.ingestPixel(a, event({ visitorId: 'legacy-linked-visitor' }), { pixelToken: await token(a), ip });

    const rows = await db.client.select().from(websiteVisitors).where(and(eq(websiteVisitors.workspaceId, a), inArray(websiteVisitors.visitorId, ['legacy-linked-visitor', 'px_legacy-linked-visitor'])));
    expect(rows.map((r) => r.visitorId).sort()).toEqual(['legacy-linked-visitor', 'px_legacy-linked-visitor']);
    const attached = await db.client.select({ id: websiteEvents.id }).from(websiteEvents).where(and(eq(websiteEvents.workspaceId, a), eq(websiteEvents.visitorId, legacy.id)));
    expect(attached).toHaveLength(0);
  });

  it('refuses identity linking over the pixel channel', async () => {
    const tokenA = await token(a);
    await expect(ingest.ingestPixel(a, event({ eventType: 'identity_signal' } as Partial<IngestWebsiteEventInput>), { pixelToken: tokenA, ip })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('uninstall revokes the token; a captured token stops working and a reinstall mints a different one', async () => {
    vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/2' });
    const old = await token(a);
    await pixel.revokeForWorkspace(a);
    await expect(ingest.ingestPixel(a, event(), { pixelToken: old, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

    await pixel.activate(a);
    const fresh = await token(a);
    expect(fresh).not.toEqual(old);
    await expect(ingest.ingestPixel(a, event(), { pixelToken: old, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    await expect(ingest.ingestPixel(a, event(), { pixelToken: fresh, ip })).resolves.toMatchObject({ status: 'accepted' });
  });

  it('repeat activation is idempotent: same token, and the known pixel id is updated rather than created', async () => {
    const upsert = vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/2' });
    const first = await token(a);
    await pixel.activate(a);
    expect(await token(a)).toBe(first);
    expect(upsert.mock.calls.at(-1)![2]).toBe('gid://shopify/WebPixel/2');
  });

  describe('review corrections (workspace c): atomic credential updates, disconnect, privacy, interrupted transitions', () => {
    const deferred = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      return { gate, release };
    };
    const creds = async () => (await integrationService.getCredentials(c, 'website_tracking')) as Record<string, string>;
    // Spies accumulate calls across tests: wait for a call made AFTER this point.
    const waitForCall = async (spy: { mock: { calls: unknown[] }; mockClear: () => unknown }) => {
      for (let i = 0; i < 200 && spy.mock.calls.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    };

    it('F1: a write-key rotation that lands while Shopify is being called survives the activation commit', async () => {
      await integrationService.connect(c, 'website_tracking');
      await keys.generate(c);
      await keys.setAllowedOrigins(c, ['https://c-shop.example']);
      const d = deferred();
      const upsert = vi.spyOn(adapter, 'upsertWebPixel').mockImplementationOnce(async () => {
        await d.gate;
        return { id: 'gid://shopify/WebPixel/C1' };
      });
      upsert.mockClear();
      const activation = pixel.activate(c);
      await waitForCall(upsert);
      const rotated = (await keys.generate(c)).writeKey;
      d.release();
      await activation;

      expect(await creds()).toMatchObject({ writeKey: rotated, allowedOrigins: '["https://c-shop.example"]', trackingMode: 'pixel', pixelStatus: 'active' });
    });

    it('F1: a revoke (uninstall) that lands while Shopify is being called is never overwritten; the new pixel is removed', async () => {
      await pixel.revokeForWorkspace(c);
      const d = deferred();
      const upsert = vi.spyOn(adapter, 'upsertWebPixel').mockImplementationOnce(async () => {
        await d.gate;
        return { id: 'gid://shopify/WebPixel/C2' };
      });
      const del = vi.spyOn(adapter, 'deleteWebPixel').mockResolvedValue(undefined);
      upsert.mockClear();
      const activation = pixel.activate(c);
      await waitForCall(upsert);
      const staged = (await creds()).pixelToken;
      await pixel.revokeForWorkspace(c);
      d.release();
      await activation;

      const after = await creds();
      expect(after.pixelToken).toBeUndefined();
      expect(after.trackingMode).toBeUndefined();
      expect(del).toHaveBeenCalledWith(expect.anything(), 'gid://shopify/WebPixel/C2');
      await expect(ingest.ingestPixel(c, event(), { pixelToken: staged, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    });

    it('F1: concurrent rotations, activations and revokes never corrupt or lose the credential blob', async () => {
      vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/C3' });
      vi.spyOn(adapter, 'deleteWebPixel').mockResolvedValue(undefined);
      await pixel.revokeForWorkspace(c);
      const generated: string[] = [];
      const rotate = async () => void generated.push((await keys.generate(c)).writeKey);
      // Overlapping activations are refused (409) while the lease is held; everything else must succeed.
      const settled = await Promise.allSettled([pixel.activate(c), rotate(), rotate(), pixel.revokeForWorkspace(c), rotate(), pixel.activate(c), rotate(), pixel.revokeForWorkspace(c), rotate()]);
      for (const r of settled) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'CONFLICT' });

      const final = await creds();
      expect(generated).toContain(final.writeKey); // the surviving key is one a rotation produced, never a stale pre-read copy
      expect(final.allowedOrigins).toBe('["https://c-shop.example"]');
      if (final.trackingMode === 'pixel') expect(final.pixelToken && final.pixelId).toBeTruthy(); // never half a pixel
      else expect(final.pixelToken).toBeUndefined();
    });

    it('manual Shopify disconnect (the controller path) revokes the pixel token: a captured token is unusable afterwards', async () => {
      vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/C4' });
      const del = vi.spyOn(adapter, 'deleteWebPixel').mockResolvedValue(undefined);
      await pixel.activate(c);
      const live = await token(c);
      await expect(ingest.ingestPixel(c, event(), { pixelToken: live, ip })).resolves.toMatchObject({ status: 'accepted' });

      await moduleRef.get(IntegrationController).disconnect(c, 'shopify');

      await expect(ingest.ingestPixel(c, event(), { pixelToken: live, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect((await creds()).pixelToken).toBeUndefined();
      expect(del).toHaveBeenCalledWith(expect.objectContaining({ shopDomain: 'c-store.myshopify.com' }), 'gid://shopify/WebPixel/C4');
      // Reconnect for the remaining tests.
      await integrationService.connect(c, 'shopify');
      await integrationService.setCredentials(c, 'shopify', { shopDomain: 'c-store.myshopify.com', accessToken: 'tok-c' });
    });

    it('legacy -> pixel: a failed activation keeps the snippet live; an interrupted commit converges on retry; duplicates stay deduped', async () => {
      await pixel.revokeForWorkspace(c);
      const { writeKey } = await keys.generate(c);
      const legacyEvent = () => ingest.ingest(c, event(), { writeKey, origin: 'https://c-shop.example', ip });

      vi.spyOn(adapter, 'upsertWebPixel').mockRejectedValueOnce(new Error('Could not reach Shopify'));
      await expect(pixel.activate(c)).resolves.toMatchObject({ mode: 'legacy', status: 'failed' });
      await expect(legacyEvent()).resolves.toMatchObject({ status: 'accepted' });

      // Interrupted: Shopify succeeds, the commit write fails. Snippet must still be the active channel.
      vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/C5' });
      const real = integrationService.updateWebsiteTrackingCredentials.bind(integrationService);
      const spy = vi.spyOn(integrationService, 'updateWebsiteTrackingCredentials');
      spy.mockImplementationOnce(real).mockRejectedValueOnce(new Error('connection reset')); // stage ok, commit fails
      await expect(pixel.activate(c)).rejects.toThrow('connection reset');
      await expect(legacyEvent()).resolves.toMatchObject({ status: 'accepted' });
      spy.mockRestore();

      await expect(pixel.activate(c)).resolves.toMatchObject({ mode: 'pixel', status: 'active' });
      await expect(legacyEvent()).resolves.toMatchObject({ status: 'paused' });
      const e = event({ eventId: `dup-${randomUUID()}` });
      const live = await token(c);
      await ingest.ingestPixel(c, e, { pixelToken: live, ip });
      const rows = await eventCount(c);
      await expect(ingest.ingestPixel(c, e, { pixelToken: live, ip })).resolves.toMatchObject({ status: 'duplicate' });
      expect(await eventCount(c)).toBe(rows);
    });

    it('RACE (real DB): A(T1) in flight, revoke, B(T2) refused during A; A removes only its own pixel; B then succeeds and keeps its pixel', async () => {
      await pixel.revokeForWorkspace(c);
      const d = deferred();
      let calls = 0;
      const upsert = vi.spyOn(adapter, 'upsertWebPixel').mockImplementation(async () => {
        calls++;
        if (calls === 1) {
          await d.gate;
          return { id: 'gid://shopify/WebPixel/RA' };
        }
        return { id: 'gid://shopify/WebPixel/RB' };
      });
      upsert.mockClear();
      calls = 0;
      const del = vi.spyOn(adapter, 'deleteWebPixel').mockResolvedValue(undefined);
      del.mockClear();

      const a = pixel.activate(c);
      await waitForCall(upsert);
      const t1 = (await creds()).pixelToken;
      await pixel.revokeForWorkspace(c);
      await expect(pixel.activate(c)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(upsert).toHaveBeenCalledTimes(1);
      await expect(ingest.ingestPixel(c, event(), { pixelToken: t1, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

      d.release();
      await a;
      expect(del.mock.calls.map((call) => call[1])).toEqual(['gid://shopify/WebPixel/RA']);
      expect((await creds()).pixelOp).toBeUndefined();

      await expect(pixel.activate(c)).resolves.toMatchObject({ mode: 'pixel', status: 'active' });
      const after = await creds();
      expect(after).toMatchObject({ pixelId: 'gid://shopify/WebPixel/RB', trackingMode: 'pixel' });
      expect(after.pixelToken).not.toBe(t1);
      expect(del).toHaveBeenCalledTimes(1);
      await expect(ingest.ingestPixel(c, event(), { pixelToken: after.pixelToken!, ip })).resolves.toMatchObject({ status: 'accepted' });
    });

    it('deactivate during an in-flight activation does not delete concurrently; the activation removes its own pixel', async () => {
      await pixel.revokeForWorkspace(c);
      const d = deferred();
      const upsert = vi.spyOn(adapter, 'upsertWebPixel').mockImplementationOnce(async () => {
        await d.gate;
        return { id: 'gid://shopify/WebPixel/RC' };
      });
      const del = vi.spyOn(adapter, 'deleteWebPixel').mockResolvedValue(undefined);
      upsert.mockClear();
      del.mockClear();
      const a = pixel.activate(c);
      await waitForCall(upsert);
      await pixel.deactivate(c);
      expect(del).not.toHaveBeenCalled();
      d.release();
      await a;
      expect(del.mock.calls.map((call) => call[1])).toEqual(['gid://shopify/WebPixel/RC']);
      const after = await creds();
      expect(after.pixelToken).toBeUndefined();
      expect(after.pixelOp).toBeUndefined();
    });

    it('sequence: activate, deactivate, reactivate, uninstall, reinstall, retry — each ends consistent with a fresh token and no leftover lease', async () => {
      vi.spyOn(adapter, 'deleteWebPixel').mockResolvedValue(undefined);
      let n = 0;
      vi.spyOn(adapter, 'upsertWebPixel').mockImplementation(async () => ({ id: `gid://shopify/WebPixel/S${++n}` }));
      await pixel.revokeForWorkspace(c);
      const seen: string[] = [];
      for (const step of ['activate', 'deactivate', 'activate', 'uninstall', 'activate', 'activate'] as const) {
        if (step === 'activate') await pixel.activate(c);
        else if (step === 'deactivate') await pixel.deactivate(c);
        else await pixel.revokeForWorkspace(c);
        const now = await creds();
        expect(now.pixelOp).toBeUndefined();
        if (step === 'activate') {
          expect(now.trackingMode).toBe('pixel');
          seen.push(now.pixelToken!);
        } else {
          expect(now.pixelToken).toBeUndefined();
        }
      }
      expect(seen[0]).not.toBe(seen[1]); // deactivate rotated it
      expect(seen[1]).not.toBe(seen[2]); // uninstall rotated it
      expect(seen[2]).toBe(seen[3]); // a plain retry re-uses the live token
      await expect(ingest.ingestPixel(c, event(), { pixelToken: seen[0]!, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      await expect(ingest.ingestPixel(c, event(), { pixelToken: seen[3]!, ip })).resolves.toMatchObject({ status: 'accepted' });
    });

    it('a disconnected integration refuses credential staging; a reconnect starts with empty credentials (no stale token revives)', async () => {
      await pixel.activate(c);
      const stale = await token(c);
      await integrationService.disconnect(c, 'website_tracking');
      await expect(integrationService.updateWebsiteTrackingCredentials(c, (current) => ({ ...current, pixelToken: 'stale-staged' }))).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(keys.generate(c)).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(ingest.ingestPixel(c, event(), { pixelToken: stale, ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

      // Even a stale blob written onto the disconnected row some other way is wiped by the reconnect.
      await integrationService.setCredentials(c, 'website_tracking', { trackingMode: 'pixel', pixelToken: 'stale-injected', pixelId: 'x' });
      await integrationService.connect(c, 'website_tracking');
      expect(await integrationService.getCredentials(c, 'website_tracking')).toBeNull();
      await expect(ingest.ingestPixel(c, event(), { pixelToken: 'stale-injected', ip })).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    });

    it('activation reconnects a disconnected tracking row only after Shopify authorizes; a failed probe leaves it disconnected and empty', async () => {
      await pixel.revokeForWorkspace(c);
      await integrationService.disconnect(c, 'website_tracking');
      const probe = vi.spyOn(adapter, 'fetchShopIdentity');
      probe.mockRejectedValueOnce(new Error('401'));
      await expect(pixel.activate(c)).rejects.toMatchObject({ code: 'CONFLICT' });
      const rows = await integrationService.listByWorkspace(c);
      expect(rows.find((row) => row.provider === 'website_tracking')?.status).toBe('disconnected');
      expect(await integrationService.getCredentials(c, 'website_tracking')).toBeNull();

      vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/RE' });
      await expect(pixel.activate(c)).resolves.toMatchObject({ mode: 'pixel', status: 'active' });
      expect((await integrationService.listByWorkspace(c)).find((row) => row.provider === 'website_tracking')?.status).toBe('connected');
    });

    it('F2: the stored row holds no query string, fragment, search term, checkout token or e-mail', async () => {
      vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/F2' });
      await pixel.activate(c);
      const live = await token(c);
      const id = `priv-${randomUUID()}`;
      await ingest.ingestPixel(
        c,
        event({
          eventId: id,
          payload: { url: 'https://c-shop.example/checkouts/cn/CHECKOUTSECRET/en?key=KEYSECRET#frag', referrer: 'https://g.test/?q=REFSECRET', query: 'jane@example.com', email: 'jane@example.com', title: 'Jane order' },
        }),
        { pixelToken: live, ip },
      );
      const rows = await db.client.select().from(websiteEvents).where(and(eq(websiteEvents.workspaceId, c), eq(websiteEvents.eventId, `px_${id}`)));
      expect(rows).toHaveLength(1);
      const text = JSON.stringify(rows[0]!.payload);
      for (const secret of ['CHECKOUTSECRET', 'KEYSECRET', 'REFSECRET', 'jane', 'frag']) expect(text).not.toContain(secret);
      expect(rows[0]!.payload).toMatchObject({ url: 'https://c-shop.example/checkouts/[redacted]', source: 'shopify_pixel' });
    });
  });
});
