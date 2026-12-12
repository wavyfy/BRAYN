import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { and, eq, inArray } from 'drizzle-orm';
import { AppModule } from '../../app.module';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { IntegrationService } from '../integration/integration.service';
import { ShopifyAdapter } from '../integration/providers/shopify/shopify.adapter';
import { ShopifyPixelService } from '../integration/providers/shopify/shopify-pixel.service';
import { ShopifyUninstallService } from '../integration/providers/shopify/shopify-uninstall.service';
import { WebsiteTrackingKeyService } from './website-tracking-key.service';

/**
 * app/uninstalled against real rows: the pixel token of the installation's live workspace is revoked and its
 * Shopify connection disconnected; a retained former holder, an unrelated tenant on the same domain and the
 * workspace's own non-pixel tracking are never touched. Real (disposable) DB, mocked Shopify.
 */
describe('Shopify uninstall × pixel revocation (real DB)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let integrationService: IntegrationService;
  let pixel: ShopifyPixelService;
  let uninstall: ShopifyUninstallService;
  let keys: WebsiteTrackingKeyService;

  const current = randomUUID();
  const former = randomUUID();
  const other = randomUUID();
  const DOMAIN = `uninstall-${randomUUID().slice(0, 8)}.myshopify.com`;
  const SHOP_ID = String(Math.floor(Math.random() * 1e9) + 1e9);
  const OTHER_SHOP_ID = String(Number(SHOP_ID) + 1);
  const body = JSON.stringify({ id: Number(SHOP_ID), myshopify_domain: DOMAIN });
  const headers = () => ({
    'x-shopify-topic': 'app/uninstalled',
    'x-shopify-shop-domain': DOMAIN,
    'x-shopify-hmac-sha256': createHmac('sha256', process.env.SHOPIFY_APP_CLIENT_SECRET!).update(body, 'utf8').digest('base64'),
  });
  const tracking = async (ws: string) => (await integrationService.getCredentials(ws, 'website_tracking')) as Record<string, unknown> | null;
  const shopifyRow = async (ws: string) =>
    (await db.client.select().from(integrations).where(and(eq(integrations.workspaceId, ws), eq(integrations.provider, 'shopify'))))[0]!;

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
    pixel = moduleRef.get(ShopifyPixelService);
    uninstall = moduleRef.get(ShopifyUninstallService);
    keys = moduleRef.get(WebsiteTrackingKeyService);
    const adapter = moduleRef.get(ShopifyAdapter);
    vi.spyOn(adapter, 'fetchShopIdentity').mockResolvedValue({ shopId: SHOP_ID, myshopifyDomain: DOMAIN });
    vi.spyOn(adapter, 'upsertWebPixel').mockResolvedValue({ id: 'gid://shopify/WebPixel/1' });
    vi.spyOn(adapter, 'deleteWebPixel').mockResolvedValue(undefined as never);

    for (const ws of [current, former, other]) {
      await db.client.insert(workspaces).values({ id: ws, name: 'Uninstall Pixel Test Workspace' });
      await integrationService.connect(ws, 'shopify');
      await integrationService.setCredentials(ws, 'shopify', { shopDomain: `${ws}.myshopify.com`, accessToken: `tok-${ws}` });
      await integrationService.connect(ws, 'website_tracking');
      await keys.generate(ws);
      await keys.setAllowedOrigins(ws, [`https://${ws.slice(0, 8)}.example`]);
    }
    await pixel.activate(current);
    await pixel.activate(former);
    // `former` is a retained former holder: same shop id, already disconnected, but its own tracking still has a pixel.
    await db.client
      .update(integrations)
      .set({ status: 'disconnected', shopifyShopId: SHOP_ID, shopDomain: DOMAIN, credentials: null })
      .where(and(eq(integrations.workspaceId, former), eq(integrations.provider, 'shopify')));
    await pixel.activate(other);
    // The live holder and an unrelated store (its own domain and shop id) are labelled only after activation.
    await db.client.update(integrations).set({ shopifyShopId: SHOP_ID, shopDomain: DOMAIN }).where(and(eq(integrations.workspaceId, current), eq(integrations.provider, 'shopify')));
    await db.client.update(integrations).set({ shopifyShopId: OTHER_SHOP_ID }).where(and(eq(integrations.workspaceId, other), eq(integrations.provider, 'shopify')));
  }, 90_000);

  afterAll(async () => {
    if (previousPixelFlag === undefined) delete process.env.SHOPIFY_WEB_PIXEL_ENABLED;
    else process.env.SHOPIFY_WEB_PIXEL_ENABLED = previousPixelFlag;
    vi.restoreAllMocks();
    if (!db?.isConfigured()) return;
    const ids = [current, former, other];
    await db.client.delete(integrations).where(inArray(integrations.workspaceId, ids));
    await db.client.delete(workspaces).where(inArray(workspaces.id, ids));
    await moduleRef?.close();
  }, 60_000);

  it('revokes only the live installation’s pixel, keeps its own tracking settings, leaves former holder and other tenants untouched, and is repeatable', async () => {
    const before = { current: await tracking(current), former: await tracking(former), other: await tracking(other) };
    expect(before.current?.pixelToken).toBeTruthy();
    expect(before.former?.pixelToken).toBeTruthy();
    const formerRowBefore = await shopifyRow(former);
    const otherRowBefore = await shopifyRow(other);

    await expect(uninstall.handle(body, headers())).resolves.toEqual({ disconnected: 1 });

    const after = await tracking(current);
    expect(after?.pixelToken).toBeUndefined();
    expect(after?.writeKey).toBe(before.current?.writeKey);
    expect(after?.allowedOrigins).toEqual(before.current?.allowedOrigins);
    expect((await shopifyRow(current)).status).toBe('disconnected');
    expect(await tracking(former)).toEqual(before.former);
    expect(await tracking(other)).toEqual(before.other);
    expect(await shopifyRow(former)).toEqual(formerRowBefore);
    expect(await shopifyRow(other)).toEqual(otherRowBefore);

    await expect(uninstall.handle(body, headers())).resolves.toEqual({ disconnected: 0 });
    expect(await tracking(former)).toEqual(before.former);
    expect(await tracking(other)).toEqual(before.other);
  });
});
