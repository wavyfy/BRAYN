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

    for (const [id, shop] of [[a, 'a-store.myshopify.com'], [b, 'b-store.myshopify.com']] as const) {
      await db.client.insert(workspaces).values({ id, name: 'Shopify Pixel Test Workspace' });
      await integrationService.connect(id, 'shopify');
      await integrationService.setCredentials(id, 'shopify', { shopDomain: shop, accessToken: `tok-${shop}` });
    }
  }, 60_000);

  afterAll(async () => {
    delete process.env.SHOPIFY_WEB_PIXEL_ENABLED;
    vi.restoreAllMocks();
    if (!db?.isConfigured()) return;
    const ids = [a, b];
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
});
