import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, inArray } from 'drizzle-orm';
import { AppModule } from '../../app.module';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { canonicalCustomers } from '../../database/schema/canonical-customers';
import { commerceCustomers } from '../../database/schema/commerce-customers';
import { commerceOrders } from '../../database/schema/commerce-orders';
import { websiteVisitors } from '../../database/schema/website-visitors';
import { websiteSessions } from '../../database/schema/website-sessions';
import { websiteEvents } from '../../database/schema/website-events';
import { IntegrationService } from '../integration/integration.service';
import { ShopifyAdapter } from '../integration/providers/shopify/shopify.adapter';
import { ShopifyPixelService } from '../integration/providers/shopify/shopify-pixel.service';
import { WebsiteEventIngestService } from './website-event-ingest.service';

/**
 * Shopify privacy erasure reaches pixel events stored before order ids were dropped from the pixel payload, never
 * crosses tenants, and the pixel no longer stores order ids or referrer paths in the first place. Real (disposable) DB.
 */
describe('Shopify pixel events under privacy erasure (real DB)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let integrationService: IntegrationService;
  let ingest: WebsiteEventIngestService;

  const x = randomUUID();
  const y = randomUUID();
  const shopIntegration: Record<string, string> = {};

  /** A pixel event as an older pixel build stored it: order id in the payload. */
  async function seedEvent(ws: string, payload: Record<string, unknown>) {
    const [visitor] = await db.client.insert(websiteVisitors).values({ workspaceId: ws, visitorId: `px_${randomUUID()}` }).returning();
    const [session] = await db.client.insert(websiteSessions).values({ workspaceId: ws, visitorId: visitor.id, sessionKey: `px_${randomUUID()}` }).returning();
    const [row] = await db.client
      .insert(websiteEvents)
      .values({ workspaceId: ws, visitorId: visitor.id, sessionId: session.id, eventId: `px_${randomUUID()}`, eventType: 'checkout', payload, occurredAt: new Date() })
      .returning();
    return row.id;
  }
  const present = async (ids: string[]) => (await db.client.select({ id: websiteEvents.id }).from(websiteEvents).where(inArray(websiteEvents.id, ids))).map((r) => r.id);
  const pixel = (orderId: string) => ({ source: 'shopify_pixel', stage: 'completed', orderId });

  // Restored in afterAll, which vitest runs even when beforeAll or a test fails.
  let previousPixelFlag: string | undefined;

  beforeAll(async () => {
    previousPixelFlag = process.env.SHOPIFY_WEB_PIXEL_ENABLED;
    process.env.SHOPIFY_WEB_PIXEL_ENABLED = 'true';
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    db = moduleRef.get(DatabaseService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires a disposable database.');
    integrationService = moduleRef.get(IntegrationService);
    ingest = moduleRef.get(WebsiteEventIngestService);
    vi.spyOn(moduleRef.get(ShopifyAdapter), 'fetchShopIdentity').mockResolvedValue({ shopId: '1', myshopifyDomain: 'x.myshopify.com' });
    for (const [id, shop] of [[x, 'erase-x.myshopify.com'], [y, 'erase-y.myshopify.com']] as const) {
      await db.client.insert(workspaces).values({ id, name: 'Pixel Erasure Test Workspace' });
      await integrationService.connect(id, 'shopify');
      await integrationService.setCredentials(id, 'shopify', { shopDomain: shop, accessToken: `tok-${shop}` });
      shopIntegration[id] = (await db.client.select({ id: integrations.id }).from(integrations).where(and(eq(integrations.workspaceId, id), eq(integrations.provider, 'shopify'))))[0]!.id;
    }
  }, 60_000);

  afterAll(async () => {
    if (previousPixelFlag === undefined) delete process.env.SHOPIFY_WEB_PIXEL_ENABLED;
    else process.env.SHOPIFY_WEB_PIXEL_ENABLED = previousPixelFlag;
    vi.restoreAllMocks();
    if (!db?.isConfigured()) return;
    const ids = [x, y];
    await db.client.delete(websiteEvents).where(inArray(websiteEvents.workspaceId, ids));
    await db.client.delete(websiteSessions).where(inArray(websiteSessions.workspaceId, ids));
    await db.client.delete(websiteVisitors).where(inArray(websiteVisitors.workspaceId, ids));
    await db.client.delete(commerceOrders).where(inArray(commerceOrders.workspaceId, ids));
    await db.client.delete(commerceCustomers).where(inArray(commerceCustomers.workspaceId, ids));
    await db.client.delete(canonicalCustomers).where(inArray(canonicalCustomers.workspaceId, ids));
    await db.client.delete(integrations).where(inArray(integrations.workspaceId, ids));
    await db.client.delete(workspaces).where(inArray(workspaces.id, ids));
    await moduleRef?.close();
  }, 60_000);

  it('customers/redact orders_to_redact deletes matching stored pixel events (numeric and gid forms) only in that workspace and only pixel-sourced', async () => {
    const numeric = await seedEvent(x, pixel('7001'));
    const gid = await seedEvent(x, pixel('gid://shopify/Order/7001'));
    const otherOrder = await seedEvent(x, pixel('7002'));
    const noOrder = await seedEvent(x, { source: 'shopify_pixel', stage: 'started' });
    const notPixel = await seedEvent(x, { orderId: '7001' });
    const otherTenant = await seedEvent(y, pixel('7001'));

    // Repeated delivery is harmless too.
    await integrationService.purgeCommerceCustomer(x, shopIntegration[x]!, undefined, ['7001']);
    await integrationService.purgeCommerceCustomer(x, shopIntegration[x]!, undefined, ['7001']);

    expect(await present([numeric, gid])).toEqual([]);
    expect((await present([otherOrder, noOrder, notPixel, otherTenant])).sort()).toEqual([otherOrder, noOrder, notPixel, otherTenant].sort());
  });

  it('erasing a customer takes the pixel events of every order they placed (the person-erasure building block)', async () => {
    const [canonical] = await db.client.insert(canonicalCustomers).values({ workspaceId: x, primaryEmail: `${randomUUID()}@example.com` }).returning();
    const [source] = await db.client
      .insert(commerceCustomers)
      .values({ workspaceId: x, integrationId: shopIntegration[x]!, provider: 'shopify', externalId: randomUUID(), canonicalCustomerId: canonical.id })
      .returning();
    await db.client.insert(commerceOrders).values({ workspaceId: x, integrationId: shopIntegration[x]!, customerId: source.id, provider: 'shopify', externalId: '8001', totalPrice: '10' });
    const mine = await seedEvent(x, pixel('gid://shopify/Order/8001'));
    const others = await seedEvent(x, pixel('8002'));

    await db.transaction((tx) => integrationService.deleteSourceCustomerWithOrders(tx, x, source.id));

    expect(await present([mine])).toEqual([]);
    expect(await present([others])).toEqual([others]);
  });

  it('shop/redact deletes every pixel event of the redacted shop’s workspace and nothing in another tenant or from another source', async () => {
    const a = await seedEvent(x, pixel('9001'));
    const b = await seedEvent(x, { source: 'shopify_pixel', stage: 'started' });
    const legacy = await seedEvent(x, { url: 'https://x.example/' });
    const other = await seedEvent(y, pixel('9001'));

    await expect(integrationService.eraseIntegrationForShopRedact(shopIntegration[x]!)).resolves.toEqual({ found: true });
    await integrationService.eraseIntegrationForShopRedact(shopIntegration[x]!);

    expect(await present([a, b])).toEqual([]);
    expect((await present([legacy, other])).sort()).toEqual([legacy, other].sort());
  });

  it('a pixel event no longer stores an order id or a referrer path; replaying a pre-erasure event cannot bring an order id back', async () => {
    await integrationService.connect(y, 'website_tracking');
    vi.spyOn(moduleRef.get(ShopifyAdapter), 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/9' });
    await moduleRef.get(ShopifyPixelService).activate(y);
    const { pixelToken } = (await integrationService.getCredentials(y, 'website_tracking')) as { pixelToken: string };
    const input = {
      visitorId: 'v1',
      sessionId: 's1',
      eventId: `evt-${randomUUID()}`,
      eventType: 'checkout',
      payload: { stage: 'completed', orderId: 'gid://shopify/Order/5551234', referrer: 'https://google.test/search/deep?q=secret', url: 'https://shop.test/checkouts/abc/thank_you?key=1' },
    } as never;

    await ingest.ingestPixel(y, input, { pixelToken, ip: '127.0.0.1' });
    await ingest.ingestPixel(y, input, { pixelToken, ip: '127.0.0.1' });

    const [stored] = await db.client.select().from(websiteEvents).where(and(eq(websiteEvents.workspaceId, y), eq(websiteEvents.eventId, `px_${(input as { eventId: string }).eventId}`)));
    const text = JSON.stringify(stored?.payload ?? stored);
    expect(text).not.toContain('5551234');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('abc');
    expect(stored?.payload).toMatchObject({ source: 'shopify_pixel', referrer: 'https://google.test' });
  });
});
