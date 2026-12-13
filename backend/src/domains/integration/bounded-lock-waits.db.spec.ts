import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { AppModule } from '../../app.module';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { commerceCustomers } from '../../database/schema/commerce-customers';
import { commerceOrders } from '../../database/schema/commerce-orders';
import { commerceProducts } from '../../database/schema/commerce-products';
import { integrationWebhookEvents } from '../../database/schema/integration-webhook-events';
import { shopifyComplianceWebhooks } from '../../database/schema/shopify-compliance-webhooks';
import { websiteEvents } from '../../database/schema/website-events';
import { CustomerService } from '../commerce/customer.service';
import { OrderService } from '../commerce/order.service';
import { ProductService } from '../commerce/product.service';
import { IdentityResolutionService } from '../identity-resolution/identity-resolution.service';
import { WebsiteEventIngestService } from '../website-tracking/website-event-ingest.service';
import { WebsiteTrackingKeyService } from '../website-tracking/website-tracking-key.service';
import { CheckoutSessionService } from './checkout-session.service';
import { CustomerErasureService } from './customer-erasure.service';
import { IntegrationService } from './integration.service';
import { WebhookEventProcessorService } from './webhook-event-processor.service';
import { WebhookIngestService } from './webhook-ingest.service';
import { ShopifyComplianceService } from './providers/shopify/shopify-compliance.service';
import type { Env } from '../../config/env.schema';

/**
 * Every L1 (`catalog-erasure:`) and L2 (`customer-erasure:`) acquisition is bounded, and each caller fails safely when
 * it times out. Real Postgres, two connections: one holds the advisory lock. The holder lets go by itself after
 * HOLD_LIMIT_MS, so a caller that waits without a limit finishes (and fails its assertion) instead of hanging.
 */
const HOLD_LIMIT_MS = 15_000;

// Merchant erasure refuses to run without it (test-only value, set before the app module reads the environment).
process.env.ERASURE_HMAC_SECRET ||= 'bounded-lock-waits-spec-secret-0123456789abcdef';

describe('bounded erasure lock waits (real DB)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let appSecret: string;
  const workspaceIds: string[] = [];
  const shops: string[] = [];
  const releases: (() => Promise<void>)[] = [];

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    db = moduleRef.get(DatabaseService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires the real dev database.');
    appSecret = moduleRef.get(ConfigService<Env, true>).get('SHOPIFY_APP_CLIENT_SECRET', { infer: true })!;
  }, 60_000);

  afterEach(async () => {
    await Promise.all(releases.splice(0).map((release) => release()));
  }, 60_000);

  afterAll(async () => {
    if (db?.isConfigured() && workspaceIds.length > 0) {
      // Wake-up processing is asynchronous: let any in-flight delivery finish its (bounded) wait before deleting.
      await new Promise((resolve) => setTimeout(resolve, 8_000));
      await db.client.delete(integrationWebhookEvents).where(inArray(integrationWebhookEvents.workspaceId, workspaceIds));
      await db.client.delete(websiteEvents).where(inArray(websiteEvents.workspaceId, workspaceIds));
      await db.client.delete(commerceOrders).where(inArray(commerceOrders.workspaceId, workspaceIds));
      await db.client.delete(commerceCustomers).where(inArray(commerceCustomers.workspaceId, workspaceIds));
      await db.client.delete(commerceProducts).where(inArray(commerceProducts.workspaceId, workspaceIds));
      if (shops.length > 0) await db.client.delete(shopifyComplianceWebhooks).where(inArray(shopifyComplianceWebhooks.shopDomain, shops));
      // Remaining workspace-owned rows (visitors, sessions, integrations) cascade or are removed with the workspace.
      for (const id of workspaceIds) {
        await db.client.execute(sql`delete from canonical_customers where workspace_id = ${id}`);
        await db.client.execute(sql`delete from website_sessions where workspace_id = ${id}`);
        await db.client.execute(sql`delete from website_visitors where workspace_id = ${id}`);
        await db.client.execute(sql`delete from idempotency_keys where key like ${`website-event:${id}:%`}`);
      }
      await db.client.delete(integrations).where(inArray(integrations.workspaceId, workspaceIds));
      await db.client.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    }
    await moduleRef?.close();
  }, 90_000);

  async function workspace() {
    const id = randomUUID();
    workspaceIds.push(id);
    await db.client.insert(workspaces).values({ id, name: 'Bounded lock waits spec' });
    return id;
  }

  /** A connected Shopify store with a stored shop id. */
  async function store() {
    const workspaceId = await workspace();
    const domain = `lockwait-${randomUUID().slice(0, 8)}.myshopify.com`;
    shops.push(domain);
    const shopId = randomInt(1_000_000_000, 9_000_000_000_000);
    const integrationService = moduleRef.get(IntegrationService);
    expect(
      await integrationService.connectStore(workspaceId, 'shopify', { shopDomain: domain, accessToken: 'shpat_test', grantType: 'authorization_code' }, String(shopId)),
    ).toBe('ok');
    const [row] = await db.client.select().from(integrations).where(and(eq(integrations.workspaceId, workspaceId), eq(integrations.provider, 'shopify')));
    return { workspaceId, domain, shopId, integrationId: row!.id };
  }

  /** Holds an advisory lock from a second connection until released. */
  async function hold(key: string) {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    let locked!: () => void;
    const reached = new Promise<void>((resolve) => (locked = resolve));
    let held = true;
    const done = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      locked();
      const timer = setTimeout(open, HOLD_LIMIT_MS);
      await opened;
      clearTimeout(timer);
      held = false;
    });
    await reached;
    const release = async () => {
      open();
      await done;
    };
    releases.push(release);
    return { release, isHeld: () => held };
  }
  const holdCustomerLock = (workspaceId: string) => hold(`customer-erasure:${workspaceId}`);
  const holdCatalogLock = (integrationId: string) => hold(`catalog-erasure:${integrationId}`);

  /** 'resolved', or the HTTP status a bounded lock failure carries (500 for anything unclassified). */
  async function attempt(work: () => Promise<unknown>) {
    const startedAt = Date.now();
    try {
      await work();
      return { result: 'resolved' as const, status: 200, waitedMs: Date.now() - startedAt };
    } catch (error) {
      const status = (error as { getStatus?: () => number }).getStatus?.() ?? 500;
      return { result: 'rejected' as const, status, waitedMs: Date.now() - startedAt };
    }
  }

  const customersOf = (workspaceId: string) => db.client.select().from(commerceCustomers).where(eq(commerceCustomers.workspaceId, workspaceId));
  const webhookRow = async (id: string) => (await db.client.select().from(integrationWebhookEvents).where(eq(integrationWebhookEvents.id, id)))[0]!;
  const customer = { externalId: 'lw-1', email: 'lw-1@lockwait.example', phone: null, firstName: 'Lock', lastName: 'Wait', sourceUpdatedAt: new Date('2026-01-01T00:00:00Z') };

  async function pendingWebhook(s: { workspaceId: string; integrationId: string }, receivedAt?: Date) {
    const [row] = await db.client
      .insert(integrationWebhookEvents)
      .values({
        workspaceId: s.workspaceId,
        integrationId: s.integrationId,
        externalEventId: `lw-${randomUUID()}`,
        eventType: 'customers/create',
        payload: { resource: 'customer', data: customer },
        // Not due for the recovery sweep of anything else; the test claims it by id.
        ...(receivedAt ? { receivedAt } : {}),
      })
      .returning({ id: integrationWebhookEvents.id });
    return row!.id;
  }

  it('customer, order, identity and checkout writes stop waiting for the customer lock and write nothing', async () => {
    const s = await store();
    const holder = await holdCustomerLock(s.workspaceId);
    const writers = {
      customer: () => moduleRef.get(CustomerService).upsertMany(s.workspaceId, s.integrationId, 'shopify', [customer as never]),
      order: () => moduleRef.get(OrderService).upsertMany(s.workspaceId, s.integrationId, 'shopify', [{ externalId: 'lw-o1', lineItems: [], refunds: [], fulfillments: [] } as never]),
      identity: () => moduleRef.get(IdentityResolutionService).resolveMany(s.workspaceId, 'shopify', ['lw-1']),
      checkout: () => moduleRef.get(CheckoutSessionService).record(s.workspaceId, s.integrationId, 'flexype', {} as never),
    };
    const results = await Promise.all(
      Object.entries(writers).map(async ([name, work]) => [name, await attempt(work), holder.isHeld()] as const),
    );
    for (const [name, outcome, stillHeld] of results) {
      expect({ name, result: outcome.result, status: outcome.status, stillHeld }).toEqual({ name, result: 'rejected', status: 503, stillHeld: true });
      expect(outcome.waitedMs, name).toBeGreaterThanOrEqual(4_500);
    }
    expect(await customersOf(s.workspaceId)).toHaveLength(0);
    expect(await db.client.select().from(commerceOrders).where(eq(commerceOrders.workspaceId, s.workspaceId))).toHaveLength(0);

    await holder.release();
    await writers.customer();
    expect(await customersOf(s.workspaceId)).toHaveLength(1);
  });

  it('a product write stops waiting for the catalog lock, writes nothing, and succeeds after release', async () => {
    const s = await store();
    const holder = await holdCatalogLock(s.integrationId);
    const write = () =>
      moduleRef.get(ProductService).upsertMany(s.workspaceId, s.integrationId, 'shopify', [{ externalId: 'lw-p1', title: 't', sourceUpdatedAt: null, variants: [] }]);
    const blocked = await attempt(write);
    expect({ result: blocked.result, status: blocked.status, stillHeld: holder.isHeld() }).toEqual({ result: 'rejected', status: 503, stillHeld: true });
    expect(await db.client.select().from(commerceProducts).where(eq(commerceProducts.workspaceId, s.workspaceId))).toHaveLength(0);

    await holder.release();
    await write();
    expect(await db.client.select().from(commerceProducts).where(eq(commerceProducts.workspaceId, s.workspaceId))).toHaveLength(1);
  });

  it('merchant person erasure answers a retryable 409 when the customer lock stays busy', async () => {
    const workspaceId = await workspace();
    const holder = await holdCustomerLock(workspaceId);
    const erase = () => moduleRef.get(CustomerErasureService).eraseCanonicalCustomer(workspaceId, randomUUID(), randomUUID());
    const blocked = await attempt(erase);
    expect({ result: blocked.result, status: blocked.status, stillHeld: holder.isHeld() }).toEqual({ result: 'rejected', status: 409, stillHeld: true });
    expect(blocked.waitedMs).toBeGreaterThanOrEqual(4_500);

    await holder.release();
    // With the lock free the erasure gets past it and reports its normal result for an unknown customer.
    expect((await attempt(erase)).status).toBe(404);
  });

  it('shop/redact is not acknowledged while the catalog lock is busy, erases nothing, and succeeds on redelivery', async () => {
    const s = await store();
    await moduleRef.get(CustomerService).upsertMany(s.workspaceId, s.integrationId, 'shopify', [customer as never]);
    const body = JSON.stringify({ shop_id: s.shopId, shop_domain: s.domain });
    const headers = { 'x-shopify-hmac-sha256': createHmac('sha256', appSecret).update(body, 'utf8').digest('base64'), 'x-shopify-webhook-id': `lw-${randomUUID()}` };
    const deliver = () => moduleRef.get(ShopifyComplianceService).handle('shop/redact', body, headers);
    const audit = async () =>
      (await db.client.select().from(shopifyComplianceWebhooks).where(eq(shopifyComplianceWebhooks.webhookId, headers['x-shopify-webhook-id'])))[0]!;

    const holder = await holdCatalogLock(s.integrationId);
    const blocked = await attempt(deliver);
    expect({ result: blocked.result, status: blocked.status, stillHeld: holder.isHeld() }).toEqual({ result: 'rejected', status: 503, stillHeld: true });
    expect(blocked.waitedMs).toBeGreaterThanOrEqual(2_500);
    expect(await audit()).toMatchObject({ status: 'failed', processedAt: null });
    expect((await audit()).payload).not.toBeNull();
    expect(await customersOf(s.workspaceId)).toHaveLength(1);
    const [integration] = await db.client.select().from(integrations).where(eq(integrations.id, s.integrationId));
    expect(integration).toMatchObject({ status: 'connected', credentials: expect.any(String) });

    await holder.release();
    await deliver();
    expect(await audit()).toMatchObject({ status: 'processed', outcome: 'erased', attempts: 2 });
    expect(await customersOf(s.workspaceId)).toHaveLength(0);
  });

  it('a website identity event answers 503 without storing the event, and the same event id works after release', async () => {
    const workspaceId = await workspace();
    await moduleRef.get(IntegrationService).connect(workspaceId, 'website_tracking');
    const keys = moduleRef.get(WebsiteTrackingKeyService);
    const { writeKey } = await keys.generate(workspaceId);
    await keys.generateIdentitySecret(workspaceId);
    await keys.setAllowedOrigins(workspaceId, ['https://lockwait.example']);
    const event = { visitorId: 'lw-v', sessionId: `lw-s-${randomUUID()}`, eventId: randomUUID(), eventType: 'identity_signal' as const, payload: { email: 'lw@lockwait.example' } };
    const send = () => moduleRef.get(WebsiteEventIngestService).ingest(workspaceId, event, { writeKey, origin: 'https://lockwait.example', ip: '203.0.113.9' });
    const stored = () => db.client.select().from(websiteEvents).where(eq(websiteEvents.workspaceId, workspaceId));

    const holder = await holdCustomerLock(workspaceId);
    const blocked = await attempt(send);
    expect({ result: blocked.result, status: blocked.status, stillHeld: holder.isHeld() }).toEqual({ result: 'rejected', status: 503, stillHeld: true });
    expect(blocked.waitedMs).toBeGreaterThanOrEqual(2_500);
    expect(await stored()).toHaveLength(0);

    await holder.release();
    await expect(send()).resolves.toEqual({ status: 'accepted' });
    expect(await stored()).toHaveLength(1);
  });

  it('a webhook blocked by the lock is rescheduled in place, keeping its retry budget, and is applied later', async () => {
    const s = await store();
    const id = await pendingWebhook(s);
    const processor = moduleRef.get(WebhookEventProcessorService);
    const holder = await holdCustomerLock(s.workspaceId);

    const before = Date.now();
    await processor.processEvent(id);
    const row = await webhookRow(id);
    expect(holder.isHeld()).toBe(true);
    expect(row).toMatchObject({ status: 'pending', retryCount: 0, claimToken: null, lockedUntil: null, processedAt: null });
    expect(row.payload).not.toBeNull();
    // Delayed: not claimable again right away, so there is no immediate retry loop.
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(before + 45_000);
    expect(await processor.processDue(10, { workspaceId: s.workspaceId })).toBe(0);
    // One lock wait, not one per in-attempt retry.
    expect(Date.now() - before).toBeLessThan(13_000);

    await holder.release();
    await db.client.update(integrationWebhookEvents).set({ nextAttemptAt: new Date(0) }).where(eq(integrationWebhookEvents.id, id));
    await processor.processEvent(id);
    expect(await webhookRow(id)).toMatchObject({ status: 'processed', retryCount: 1 });
    expect(await customersOf(s.workspaceId)).toHaveLength(1);
  });

  it('a webhook still blocked 24 hours after it arrived is dead-lettered with its payload kept', async () => {
    const s = await store();
    const id = await pendingWebhook(s, new Date(Date.now() - 25 * 60 * 60 * 1000));
    await holdCustomerLock(s.workspaceId);
    await moduleRef.get(WebhookEventProcessorService).processEvent(id);
    const row = await webhookRow(id);
    expect(row).toMatchObject({ status: 'dead_letter', claimToken: null });
    expect(row.error).toMatch(/24 hours/);
    expect(row.payload).not.toBeNull();
  });

  it('a worker that lost its claim while waiting for the lock writes no outcome', async () => {
    const s = await store();
    const id = await pendingWebhook(s);
    await holdCustomerLock(s.workspaceId);
    const processing = moduleRef.get(WebhookEventProcessorService).processEvent(id);
    // Another worker takes the delivery over while this one is waiting.
    const takeover = randomUUID();
    for (let i = 0; i < 40 && (await webhookRow(id)).status !== 'processing'; i++) await new Promise((r) => setTimeout(r, 100));
    await db.client.update(integrationWebhookEvents).set({ claimToken: takeover }).where(eq(integrationWebhookEvents.id, id));
    await processing;
    expect(await webhookRow(id)).toMatchObject({ status: 'processing', retryCount: 1, claimToken: takeover });
  });

  it('Shopify intake accepts and stores a delivery within 5 seconds while the customer lock is held', async () => {
    const s = await store();
    const holder = await holdCustomerLock(s.workspaceId);
    const body = JSON.stringify({ id: 991, email: 'intake@lockwait.example', phone: null, updated_at: '2026-01-01T00:00:00Z' });
    const headers = {
      'x-shopify-topic': 'customers/create',
      'x-shopify-shop-domain': s.domain,
      'x-shopify-webhook-id': `lw-${randomUUID()}`,
      'x-shopify-hmac-sha256': createHmac('sha256', appSecret).update(body, 'utf8').digest('base64'),
    };
    const startedAt = Date.now();
    const result = await moduleRef.get(WebhookIngestService).ingest(s.workspaceId, 'shopify', body, headers);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(holder.isHeld()).toBe(true);
    expect(result).toMatchObject({ status: 'accepted' });
    expect(await webhookRow((result as { webhookEventId: string }).webhookEventId)).toBeDefined();
  });
});
