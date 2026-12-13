import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray } from 'drizzle-orm';
import type { Pool } from 'pg';

vi.hoisted(() => {
  process.env.ERASURE_HMAC_SECRET = 'redact-tombstone-db-spec-secret-0123456789abcdef';
});

import { AppModule } from '../../../../app.module';
import { DatabaseService } from '../../../../database/database.service';
import { workspaces } from '../../../../database/schema/workspaces';
import { integrations } from '../../../../database/schema/integrations';
import { commerceCustomers } from '../../../../database/schema/commerce-customers';
import { commerceOrderLineItems } from '../../../../database/schema/commerce-order-line-items';
import { commerceOrders } from '../../../../database/schema/commerce-orders';
import { canonicalCustomers } from '../../../../database/schema/canonical-customers';
import { erasedCustomerIdentifiers } from '../../../../database/schema/erased-customer-identifiers';
import { shopifyComplianceWebhooks } from '../../../../database/schema/shopify-compliance-webhooks';
import { CustomerService, type NormalizedCustomer } from '../../../commerce/customer.service';
import { OrderService, type NormalizedOrder } from '../../../commerce/order.service';
import { ErasedIdentifierService, lockErasureShared } from '../../../commerce/erased-identifier.service';
import { WebsiteTrackingKeyService } from '../../../website-tracking/website-tracking-key.service';
import { IntegrationService } from '../../integration.service';
import { ShopifyComplianceService } from './shopify-compliance.service';
import { ShopifyUninstallService } from './shopify-uninstall.service';
import type { Env } from '../../../../config/env.schema';

/**
 * Shopify `customers/redact` tombstones, the uninstall website_tracking cleanup and pool behaviour against a REAL
 * database. Refuses to run unless the pool really points at a loopback database (the CI service container or a local
 * disposable one) — it must never touch a shared or production database.
 */
const poolOf = (service: DatabaseService): Pool => (service as unknown as { connect(): { pool: Pool } }).connect().pool;

describe('Shopify redact tombstones + uninstall cleanup (real DB)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let config: ConfigService<Env, true>;
  let compliance: ShopifyComplianceService;
  let uninstall: ShopifyUninstallService;
  let integrationService: IntegrationService;
  let customers: CustomerService;
  let orders: OrderService;
  let tracking: WebsiteTrackingKeyService;
  let appSecret: string;

  const shopA = { workspaceId: randomUUID(), domain: `redact-a-${randomUUID().slice(0, 8)}.myshopify.com`, shopId: String(2_000_000_000 + Math.floor(Math.random() * 1e9)), integrationId: '' };
  const shopB = { workspaceId: randomUUID(), domain: `redact-b-${randomUUID().slice(0, 8)}.myshopify.com`, shopId: String(3_000_000_000 + Math.floor(Math.random() * 1e9)), integrationId: '' };
  const both = [shopA, shopB];

  const customer = (externalId: string, email: string): NormalizedCustomer => ({
    externalId,
    email,
    firstName: 'Re',
    lastName: 'Dact',
    phone: null,
    sourceUpdatedAt: null,
    sourceCreatedAt: null,
  });
  const order = (externalId: string, customerExternalId: string | null): NormalizedOrder => ({
    externalId,
    customerExternalId,
    totalPrice: '20.00',
    sourceUpdatedAt: new Date('2026-04-01T00:00:00Z'),
    sourceCreatedAt: new Date('2026-04-01T00:00:00Z'),
    lineItems: [{ externalId: `${externalId}-li`, variantExternalId: null, quantity: 1, price: '20.00' }],
    refunds: [],
    fulfillments: [],
  });

  const sign = (body: string) => createHmac('sha256', appSecret).update(body, 'utf8').digest('base64');
  function redact(shop: typeof shopA, payload: { customer?: { id?: number; email?: string }; orders_to_redact?: number[] }, webhookId: string = randomUUID()) {
    const body = JSON.stringify({ shop_id: Number(shop.shopId), shop_domain: shop.domain, ...payload });
    return compliance.handle('customers/redact', body, { 'x-shopify-hmac-sha256': sign(body), 'x-shopify-webhook-id': webhookId, 'x-shopify-shop-domain': shop.domain });
  }
  function uninstallShop(shop: typeof shopA) {
    const body = JSON.stringify({ id: Number(shop.shopId), myshopify_domain: shop.domain });
    return uninstall.handle(body, { 'x-shopify-topic': 'app/uninstalled', 'x-shopify-shop-domain': shop.domain, 'x-shopify-hmac-sha256': sign(body) });
  }

  const customerRows = (workspaceId: string, externalId: string) =>
    db.client.select().from(commerceCustomers).where(and(eq(commerceCustomers.workspaceId, workspaceId), eq(commerceCustomers.externalId, externalId)));
  const orderRows = (workspaceId: string, externalId: string) =>
    db.client.select().from(commerceOrders).where(and(eq(commerceOrders.workspaceId, workspaceId), eq(commerceOrders.externalId, externalId)));
  const tombstones = (workspaceId: string) => db.client.select().from(erasedCustomerIdentifiers).where(eq(erasedCustomerIdentifiers.workspaceId, workspaceId));
  const complianceRow = async (webhookId: string) => (await db.client.select().from(shopifyComplianceWebhooks).where(eq(shopifyComplianceWebhooks.webhookId, webhookId)))[0];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    db = moduleRef.get(DatabaseService);
    // Hard guard: the pool that will receive every write below must be the disposable local database.
    const connection = new URL(poolOf(db).options.connectionString as string);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(connection.hostname)) {
      throw new Error(`Refusing to run: database host is ${connection.hostname}, not a local disposable test database.`);
    }
    config = moduleRef.get(ConfigService<Env, true>);
    appSecret = config.get('SHOPIFY_APP_CLIENT_SECRET', { infer: true }) as string;
    compliance = moduleRef.get(ShopifyComplianceService);
    uninstall = moduleRef.get(ShopifyUninstallService);
    integrationService = moduleRef.get(IntegrationService);
    customers = moduleRef.get(CustomerService);
    orders = moduleRef.get(OrderService);
    tracking = moduleRef.get(WebsiteTrackingKeyService);

    for (const shop of both) {
      await db.client.insert(workspaces).values({ id: shop.workspaceId, name: 'Redact Tombstone Test Workspace' });
      await integrationService.connect(shop.workspaceId, 'shopify');
      await integrationService.setCredentials(shop.workspaceId, 'shopify', { shopDomain: shop.domain, accessToken: 'unused', grantType: 'authorization_code' });
      const [row] = await db.client.select().from(integrations).where(and(eq(integrations.workspaceId, shop.workspaceId), eq(integrations.provider, 'shopify')));
      shop.integrationId = row!.id;
      await integrationService.recordShopifyShopId([row!.id], shop.shopId);
      await integrationService.connect(shop.workspaceId, 'website_tracking');
      await tracking.generate(shop.workspaceId);
      await tracking.generateIdentitySecret(shop.workspaceId);
      await tracking.setAllowedOrigins(shop.workspaceId, [`https://${shop.domain}`]);
    }
  }, 60_000);

  afterAll(async () => {
    if (db?.isConfigured()) {
      const ids = both.map((shop) => shop.workspaceId);
      await db.client.delete(erasedCustomerIdentifiers).where(inArray(erasedCustomerIdentifiers.workspaceId, ids));
      await db.client.delete(shopifyComplianceWebhooks).where(inArray(shopifyComplianceWebhooks.shopDomain, both.map((shop) => shop.domain)));
      await db.client.delete(commerceOrderLineItems).where(inArray(commerceOrderLineItems.workspaceId, ids));
      await db.client.delete(commerceOrders).where(inArray(commerceOrders.workspaceId, ids));
      await db.client.delete(commerceCustomers).where(inArray(commerceCustomers.workspaceId, ids));
      await db.client.delete(canonicalCustomers).where(inArray(canonicalCustomers.workspaceId, ids));
      await db.client.delete(integrations).where(inArray(integrations.workspaceId, ids));
      await db.client.delete(workspaces).where(inArray(workspaces.id, ids));
    }
    await moduleRef?.close();
  }, 60_000);

  it('redact erases the customer and listed orders, tombstones them, and a later sync cannot recreate them', async () => {
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('1001', 'Erase.Me@Example.com')]);
    await orders.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [order('5001', '1001')]);
    expect(await customerRows(shopA.workspaceId, '1001')).toHaveLength(1);

    await redact(shopA, { customer: { id: 1001, email: '  erase.me@example.com ' }, orders_to_redact: [5001] });

    expect(await customerRows(shopA.workspaceId, '1001')).toHaveLength(0);
    expect(await orderRows(shopA.workspaceId, '5001')).toHaveLength(0);
    // source id + order id + email (the request email and the stored one normalize to the same value)
    expect(await tombstones(shopA.workspaceId)).toHaveLength(3);

    // Recreation attempts through the real ingestion paths: by customer id, by email under a NEW id, and the order.
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('1001', 'someone.else@example.com'), customer('1002', 'ERASE.ME@example.com')]);
    await orders.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [order('5001', null)]);
    expect(await customerRows(shopA.workspaceId, '1001')).toHaveLength(0);
    expect(await customerRows(shopA.workspaceId, '1002')).toHaveLength(0);
    expect(await orderRows(shopA.workspaceId, '5001')).toHaveLength(0);
  });

  it('an order deleted with the customer but missing from orders_to_redact cannot be recreated', async () => {
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('1011', 'unlisted@example.com')]);
    await orders.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [order('5011', '1011')]);

    await redact(shopA, { customer: { id: 1011 } });
    expect(await orderRows(shopA.workspaceId, '5011')).toHaveLength(0);

    await orders.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [order('5011', '1011')]);
    expect(await orderRows(shopA.workspaceId, '5011')).toHaveLength(0);
  });

  it('cross-workspace isolation: the same customer id / email in another workspace is untouched and not blocked', async () => {
    await customers.upsertMany(shopB.workspaceId, shopB.integrationId, 'shopify', [customer('1001', 'erase.me@example.com')]);
    await orders.upsertMany(shopB.workspaceId, shopB.integrationId, 'shopify', [order('5001', '1001')]);
    await redact(shopA, { customer: { id: 1001, email: 'erase.me@example.com' } });

    expect(await customerRows(shopB.workspaceId, '1001')).toHaveLength(1);
    expect(await orderRows(shopB.workspaceId, '5001')).toHaveLength(1);
    expect(await tombstones(shopB.workspaceId)).toHaveLength(0);
  });

  it('a customer who was never imported is still tombstoned, so a later import cannot create them', async () => {
    await redact(shopA, { customer: { id: 7777, email: 'never.imported@example.com' } });
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('7777', 'never.imported@example.com')]);
    expect(await customerRows(shopA.workspaceId, '7777')).toHaveLength(0);
  });

  it('repeated delivery: the same webhook id is acknowledged without new work; a new id for the same person is idempotent', async () => {
    const webhookId = randomUUID();
    await redact(shopA, { customer: { id: 2001, email: 'twice@example.com' } }, webhookId);
    const before = (await tombstones(shopA.workspaceId)).length;
    await redact(shopA, { customer: { id: 2001, email: 'twice@example.com' } }, webhookId);
    await redact(shopA, { customer: { id: 2001, email: 'twice@example.com' } }, randomUUID());
    expect((await tombstones(shopA.workspaceId)).length).toBe(before);
    expect((await complianceRow(webhookId))?.status).toBe('processed');
  });

  it('missing ERASURE_HMAC_SECRET fails closed before anything is deleted; Shopify’s retry succeeds once it is set', async () => {
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('3001', 'needs.secret@example.com')]);
    const original = config.get.bind(config);
    const spy = vi.spyOn(config, 'get').mockImplementation(((key: string, options?: unknown) => (key === 'ERASURE_HMAC_SECRET' ? undefined : original(key as never, options as never))) as never);
    const webhookId = randomUUID();
    try {
      await expect(redact(shopA, { customer: { id: 3001, email: 'needs.secret@example.com' } }, webhookId)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    } finally {
      spy.mockRestore();
    }
    expect(await customerRows(shopA.workspaceId, '3001')).toHaveLength(1);
    expect((await complianceRow(webhookId))?.status).toBe('failed');

    await redact(shopA, { customer: { id: 3001, email: 'needs.secret@example.com' } }, webhookId);
    expect(await customerRows(shopA.workspaceId, '3001')).toHaveLength(0);
    expect((await complianceRow(webhookId))?.status).toBe('processed');
  });

  it('partial failure: if the tombstone write fails after the deletes, the whole purge rolls back and the retry completes it', async () => {
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('4001', 'rollback@example.com')]);
    await orders.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [order('6001', '4001')]);
    const erased = moduleRef.get(ErasedIdentifierService);
    const realRecord = erased.record.bind(erased);
    let calls = 0;
    // 1st record() runs before any delete; the 2nd (the stored-email block) runs after the orders were deleted.
    const spy = vi.spyOn(erased, 'record').mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error('simulated tombstone failure');
      return realRecord(...args);
    });
    const webhookId = randomUUID();
    try {
      await expect(redact(shopA, { customer: { id: 4001, email: 'rollback@example.com' }, orders_to_redact: [6001] }, webhookId)).rejects.toThrow('simulated tombstone failure');
    } finally {
      spy.mockRestore();
    }
    expect(await customerRows(shopA.workspaceId, '4001')).toHaveLength(1);
    expect(await orderRows(shopA.workspaceId, '6001')).toHaveLength(1);
    const blocked = await tombstones(shopA.workspaceId);
    expect(blocked.some((row) => row.kind === 'order')).toBe(true); // from the earlier tests; none for 4001/6001 is checked below
    const beforeRetry = blocked.length;

    await redact(shopA, { customer: { id: 4001, email: 'rollback@example.com' }, orders_to_redact: [6001] }, webhookId);
    expect(await customerRows(shopA.workspaceId, '4001')).toHaveLength(0);
    expect(await orderRows(shopA.workspaceId, '6001')).toHaveLength(0);
    expect((await tombstones(shopA.workspaceId)).length).toBeGreaterThan(beforeRetry);
  });

  it('email-only redact: erases nothing, stays an open customer_unresolved exception, but the email can no longer be recreated', async () => {
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('9101', 'only.email@example.com')]);
    const webhookId = randomUUID();

    await redact(shopA, { customer: { email: ' Only.Email@Example.com ' } }, webhookId);

    const row = await complianceRow(webhookId);
    expect(row?.status).toBe('exception');
    expect(row?.exceptionReason).toBe('customer_unresolved');
    expect(await customerRows(shopA.workspaceId, '9101')).toHaveLength(1); // nothing verified to erase: kept for the operator
    expect((await tombstones(shopA.workspaceId)).some((blocked) => blocked.kind === 'email')).toBe(true);
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('9102', 'ONLY.EMAIL@example.com')]);
    expect(await customerRows(shopA.workspaceId, '9102')).toHaveLength(0);
    expect(await tombstones(shopB.workspaceId)).toHaveLength(0);
  });

  it('a busy erasure lock fails the delivery within the 3 s budget (under Shopify’s 5 s limit), writes nothing, and the retry completes', async () => {
    await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer('9201', 'locked@example.com')]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    // An in-flight ingestion write: holds the shared side of the workspace erasure lock until released.
    const inFlight = db.transaction(async (tx) => {
      await lockErasureShared(tx, shopA.workspaceId);
      held();
      await gate;
    });
    await holding;
    const webhookId = randomUUID();
    const started = Date.now();
    try {
      await expect(redact(shopA, { customer: { id: 9201, email: 'locked@example.com' } }, webhookId)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      const waited = Date.now() - started;
      expect(waited).toBeGreaterThanOrEqual(2500);
      expect(waited).toBeLessThan(4800);
      expect(await customerRows(shopA.workspaceId, '9201')).toHaveLength(1);
      expect((await complianceRow(webhookId))?.status).toBe('failed');
    } finally {
      release();
      await inFlight;
    }
    await redact(shopA, { customer: { id: 9201, email: 'locked@example.com' } }, webhookId);
    expect(await customerRows(shopA.workspaceId, '9201')).toHaveLength(0);
  });

  it('concurrent redaction and ingestion: after both settle, the erased customer never exists', async () => {
    for (let round = 0; round < 8; round++) {
      const id = String(8000 + round);
      const email = `race.${round}@example.com`;
      await customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer(id, email)]);
      const writers = Array.from({ length: 6 }, () => customers.upsertMany(shopA.workspaceId, shopA.integrationId, 'shopify', [customer(id, email)]));
      await Promise.all([redact(shopA, { customer: { id: Number(id), email } }), ...writers]);
      expect(await customerRows(shopA.workspaceId, id)).toHaveLength(0);
    }
  });

  it('uninstall disconnects only the Shopify connection it owns: website tracking, other integrations, a retained former holder and another tenant keep their credentials; a redelivery is harmless', async () => {
    const rowOf = async (workspaceId: string, provider: 'shopify' | 'website_tracking' | 'woocommerce') =>
      (await db.client.select().from(integrations).where(and(eq(integrations.workspaceId, workspaceId), eq(integrations.provider, provider))))[0]!;
    const trackingCreds = async (workspaceId: string) => await integrationService.getCredentials(workspaceId, 'website_tracking');

    // A retained former holder of shop A: its Shopify row is disconnected (data kept), and it runs its own independent tracking.
    const former = randomUUID();
    await db.client.insert(workspaces).values({ id: former, name: 'Former Shopify Holder' });
    try {
      await integrationService.connect(former, 'shopify');
      await db.client.update(integrations).set({ status: 'disconnected', shopifyShopId: shopA.shopId, shopDomain: shopA.domain, credentials: null }).where(and(eq(integrations.workspaceId, former), eq(integrations.provider, 'shopify')));
      await integrationService.connect(former, 'website_tracking');
      const formerKey = (await tracking.generate(former)).writeKey;
      // Mixed integrations on the current holder.
      await integrationService.connect(shopA.workspaceId, 'woocommerce');

      const writeKeyA = (await trackingCreds(shopA.workspaceId))!.writeKey;
      expect((await rowOf(shopA.workspaceId, 'website_tracking')).status).toBe('connected');

      await expect(uninstallShop(shopA)).resolves.toEqual({ disconnected: 1 });

      expect((await rowOf(shopA.workspaceId, 'shopify')).status).toBe('disconnected');
      // Independent credentials survive on the current holder, the former holder and the other tenant.
      expect((await rowOf(shopA.workspaceId, 'website_tracking')).status).toBe('connected');
      expect((await trackingCreds(shopA.workspaceId))!.writeKey).toBe(writeKeyA);
      expect((await rowOf(shopA.workspaceId, 'woocommerce')).status).toBe('connected');
      expect((await rowOf(former, 'shopify')).status).toBe('disconnected');
      expect((await rowOf(former, 'website_tracking')).status).toBe('connected');
      expect((await trackingCreds(former))!.writeKey).toBe(formerKey);
      expect(await customerRows(shopB.workspaceId, '1001')).toHaveLength(1); // data kept (B) and untouched
      expect((await rowOf(shopB.workspaceId, 'website_tracking')).status).toBe('connected');
      expect((await rowOf(shopB.workspaceId, 'shopify')).status).toBe('connected');

      // Repeated uninstall: nothing is live any more, nothing changes.
      await expect(uninstallShop(shopA)).resolves.toEqual({ disconnected: 0 });
      expect((await trackingCreds(shopA.workspaceId))!.writeKey).toBe(writeKeyA);
      expect((await trackingCreds(former))!.writeKey).toBe(formerKey);
    } finally {
      await db.client.delete(integrations).where(eq(integrations.workspaceId, former));
      await db.client.delete(workspaces).where(eq(workspaces.id, former));
    }
  });

  it('pool exhaustion on the real pool: waiting transactions fail fast with a connect timeout and the pool recovers', async () => {
    const pool = poolOf(db);
    const held = await Promise.all(Array.from({ length: pool.options.max ?? 10 }, () => pool.connect()));
    const started = Date.now();
    try {
      await expect(db.transaction(async () => 'never')).rejects.toThrow(/timeout exceeded when trying to connect/);
      expect(Date.now() - started).toBeLessThan(8000);
    } finally {
      held.forEach((client) => client.release());
    }
    await expect(db.transaction(async () => 'ok')).resolves.toBe('ok');
  });
});
