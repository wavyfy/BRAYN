import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// customers/redact fails closed without the erasure key (it writes tombstones), so the compliance paths need one.
vi.hoisted(() => {
  process.env.ERASURE_HMAC_SECRET ??= 'shopify-compliance-db-spec-secret-0123456789abcdef';
});
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray } from 'drizzle-orm';
import { AppModule } from '../../../../app.module';
import { DatabaseService } from '../../../../database/database.service';
import { workspaces } from '../../../../database/schema/workspaces';
import { erasedCustomerIdentifiers } from '../../../../database/schema/erased-customer-identifiers';
import { integrations } from '../../../../database/schema/integrations';
import { commerceCustomers } from '../../../../database/schema/commerce-customers';
import { commerceOrders } from '../../../../database/schema/commerce-orders';
import { customerDataRequests } from '../../../../database/schema/customer-data-requests';
import { shopifyComplianceWebhooks } from '../../../../database/schema/shopify-compliance-webhooks';
import { ConflictError } from '../../../../common/errors/app-error';
import { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import { IntegrationService } from '../../integration.service';
import { ShopifyComplianceService } from './shopify-compliance.service';
import { ShopifyUninstallService } from './shopify-uninstall.service';
import { ShopifyAdapter } from './shopify.adapter';
import type { Env } from '../../../../config/env.schema';

/** Shopify app-level webhook validation and stored shop id integrity, against the real dev DB. */
describe('Shopify webhook validation (real DB)', { timeout: 60_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let service: IntegrationService;
  let compliance: ShopifyComplianceService;
  let uninstall: ShopifyUninstallService;
  let appSecret: string;
  const workspaceIds: string[] = [];
  const shops: string[] = [];

  const newShop = () => {
    const shop = `validation-${randomUUID().slice(0, 8)}.myshopify.com`;
    shops.push(shop);
    return shop;
  };
  const newId = () => randomInt(1_000_000_000, 9_000_000_000_000);
  const creds = (shopDomain: string) => ({ shopDomain, accessToken: 'shpat_test', grantType: 'authorization_code' });
  const sign = (body: string) => createHmac('sha256', appSecret).update(body, 'utf8').digest('base64');

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    db = moduleRef.get(DatabaseService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires the real dev database.');
    const secret = moduleRef.get(ConfigService<Env, true>).get('SHOPIFY_APP_CLIENT_SECRET', { infer: true });
    if (!secret) throw new Error('SHOPIFY_APP_CLIENT_SECRET is not configured.');
    appSecret = secret;
    service = moduleRef.get(IntegrationService);
    compliance = moduleRef.get(ShopifyComplianceService);
    uninstall = moduleRef.get(ShopifyUninstallService);
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    if (db?.isConfigured() && workspaceIds.length > 0) {
      // customers/redact now writes erased-identifier rows (FK to workspaces).
      await db.client.delete(erasedCustomerIdentifiers).where(inArray(erasedCustomerIdentifiers.workspaceId, workspaceIds));
      await db.client.delete(customerDataRequests).where(inArray(customerDataRequests.workspaceId, workspaceIds));
      await db.client.delete(commerceOrders).where(inArray(commerceOrders.workspaceId, workspaceIds));
      await db.client.delete(commerceCustomers).where(inArray(commerceCustomers.workspaceId, workspaceIds));
      await db.client.delete(shopifyComplianceWebhooks).where(inArray(shopifyComplianceWebhooks.shopDomain, shops));
      await db.client.delete(integrations).where(inArray(integrations.workspaceId, workspaceIds));
      await db.client.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    }
    await moduleRef?.close();
  }, 60_000);

  const row = async (workspaceId: string) =>
    (
      await db.client
        .select()
        .from(integrations)
        .where(and(eq(integrations.workspaceId, workspaceId), eq(integrations.provider, 'shopify')))
    )[0]!;

  /** A connected store with one customer and two orders ('501', '502'). */
  async function store(shopId?: number) {
    const workspaceId = randomUUID();
    workspaceIds.push(workspaceId);
    await db.client.insert(workspaces).values({ id: workspaceId, name: 'Webhook validation spec' });
    const domain = newShop();
    expect(await service.connectStore(workspaceId, 'shopify', creds(domain), shopId === undefined ? undefined : String(shopId))).toBe('ok');
    const integrationId = (await row(workspaceId)).id;
    await db.client.insert(commerceCustomers).values({ workspaceId, integrationId, provider: 'shopify', externalId: '191167' });
    await db.client.insert(commerceOrders).values(
      ['501', '502'].map((externalId) => ({ workspaceId, integrationId, provider: 'shopify' as const, externalId })),
    );
    return { workspaceId, domain, integrationId };
  }

  const data = async (workspaceId: string) => ({
    customers: (await db.client.select().from(commerceCustomers).where(eq(commerceCustomers.workspaceId, workspaceId))).length,
    orders: (await db.client.select().from(commerceOrders).where(eq(commerceOrders.workspaceId, workspaceId)))
      .map((o) => o.externalId)
      .sort(),
  });
  const intact = { customers: 1, orders: ['501', '502'] };

  const sendUninstall = (body: string, domain: string) =>
    uninstall.handle(body, {
      'x-shopify-topic': 'app/uninstalled',
      'x-shopify-shop-domain': domain,
      'x-shopify-hmac-sha256': sign(body),
    });
  const send = (topic: string, payload: object, webhookId: string = `wh-${randomUUID()}`) => {
    const body = JSON.stringify(payload);
    return compliance.handle(topic, body, { 'x-shopify-hmac-sha256': sign(body), 'x-shopify-webhook-id': webhookId });
  };
  const audit = async (webhookId: string) =>
    (await db.client.select().from(shopifyComplianceWebhooks).where(eq(shopifyComplianceWebhooks.webhookId, webhookId)))[0]!;

  /** Shopify's documented app/uninstalled sample (a Shop resource), with only the id replaced. */
  const documentedShop = (id: number) => ({
    id,
    name: 'Super Toys',
    email: 'super@supertoys.com',
    domain: null,
    province: 'Tennessee',
    country: 'US',
    address1: '190 MacLaren Street',
    zip: '37178',
    city: 'Houston',
    source: null,
    phone: '3213213210',
    latitude: null,
    longitude: null,
    primary_locale: 'en',
    address2: null,
    created_at: null,
    updated_at: null,
    country_code: 'US',
    country_name: 'United States',
    currency: 'USD',
    customer_email: 'super@supertoys.com',
    timezone: '(GMT-05:00) Eastern Time (US & Canada)',
    iana_timezone: null,
    shop_owner: 'John Smith',
    money_format: '${{amount}}',
    money_with_currency_format: '${{amount}} USD',
    weight_unit: 'kg',
    province_code: 'TN',
    taxes_included: null,
    auto_configure_tax_inclusivity: null,
    tax_shipping: null,
    county_taxes: null,
    plan_display_name: 'Shopify Plus',
    plan_name: 'enterprise',
    has_discounts: false,
    has_gift_cards: true,
    myshopify_domain: null,
    google_apps_domain: null,
    google_apps_login_enabled: null,
    money_in_emails_format: '${{amount}}',
    money_with_currency_in_emails_format: '${{amount}} USD',
    eligible_for_payments: true,
    requires_extra_payments_agreement: false,
    password_enabled: null,
    has_storefront: true,
    finances: true,
    primary_location_id: 655441491,
    checkout_api_supported: true,
    multi_location_enabled: true,
    setup_required: false,
    pre_launch_enabled: false,
    enabled_presentment_currencies: ['USD'],
    marketing_sms_consent_enabled_at_checkout: false,
    marketing_email_consent_enabled_at_checkout: true,
    transactional_sms_disabled: false,
  });

  /** The three documented compliance body shapes. */
  const samples = (shopId: number, domain: string) => ({
    'shop/redact': { shop_id: shopId, shop_domain: domain },
    'customers/redact': {
      shop_id: shopId,
      shop_domain: domain,
      customer: { id: 191167, email: 'john@example.com', phone: '555-625-1199' },
      orders_to_redact: [501],
    },
    'customers/data_request': {
      shop_id: shopId,
      shop_domain: domain,
      orders_requested: [501],
      customer: { id: 191167, email: 'john@example.com', phone: '555-625-1199' },
      data_request: { id: 9999 },
    },
  });

  it('uninstall requires a JSON shop body with a numeric id', async () => {
    const a = await store(newId());
    const spies = [
      vi.spyOn(db.client, 'select'),
      vi.spyOn(db.client, 'update'),
      vi.spyOn(db.client, 'insert'),
      vi.spyOn(db, 'transaction'),
    ];
    const bodies = [
      'not json',
      'a=1&shop=x.myshopify.com',
      '',
      'null',
      '[{"id":1}]',
      '"1"',
      '1',
      '{}',
      JSON.stringify({ myshopify_domain: a.domain }),
      '{"id":null}',
      '{"id":0}',
      '{"id":-5}',
      '{"id":1.5}',
      '{"id":9007199254740993}',
      '{"id":""}',
      '{"id":"abc"}',
      '{"id":"1.5"}',
      '{"id":"-1"}',
      '{"id":"0"}',
      '{"id":" 1"}',
      '{"id":"9007199254740993"}',
      '{"id":true}',
      '{"id":[1]}',
      '{"id":{"id":1}}',
    ];
    for (const body of bodies) {
      await expect(sendUninstall(body, a.domain), body).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await row(a.workspaceId)).toMatchObject({ status: 'connected', credentials: expect.any(String) });
  });

  it('uninstall selects connections by payload shop id', async () => {
    const storedId = newId();
    const [legacy, a, bystander] = [await store(), await store(storedId), await store(newId())];
    const log = vi.spyOn(moduleRef.get(StructuredLoggerService), 'event');

    // A non-matching id changes nothing, including a connection without a stored id.
    await expect(sendUninstall(JSON.stringify({ id: newId() }), legacy.domain)).resolves.toEqual({ disconnected: 0 });
    expect(await row(legacy.workspaceId)).toMatchObject({ status: 'connected', credentials: expect.any(String) });
    const errors = log.mock.calls.filter((call) => call[0] === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]![3]).toEqual({ matched: 0, disconnected: 0, unmatched: 1, connectionIds: [legacy.integrationId] });

    // A matching id (digit string) disconnects its store, independently of the domain.
    await expect(sendUninstall(JSON.stringify({ id: String(storedId) }), legacy.domain)).resolves.toEqual({ disconnected: 1 });
    expect(await row(a.workspaceId)).toMatchObject({ status: 'disconnected', credentials: null });
    for (const other of [legacy, bystander]) {
      expect((await row(other.workspaceId)).status).toBe('connected');
      expect(await data(other.workspaceId)).toEqual(intact);
    }

    // Compare-and-set: a stale expected id changes nothing.
    await service.disconnect(bystander.workspaceId, 'shopify', String(newId()));
    expect(await row(bystander.workspaceId)).toMatchObject({ status: 'connected', credentials: expect.any(String) });
  });

  it('uninstall selects connections by payload shop id (regression: another stored id stays connected)', async () => {
    const a = await store(newId());
    await expect(sendUninstall(JSON.stringify({ id: newId() }), a.domain)).resolves.toEqual({ disconnected: 0 });
    expect((await row(a.workspaceId)).status).toBe('connected');
  });

  it('compliance processes each topic only with its documented shape', async () => {
    const a = await store();
    const shopId = newId();
    const docs = samples(shopId, a.domain);
    const { 'shop/redact': shopBody, 'customers/redact': redactBody, 'customers/data_request': requestBody } = docs;
    const base = { shop_id: shopId, shop_domain: a.domain };
    const mismatches: [string, object][] = [];
    for (const topic of Object.keys(docs)) {
      for (const [other, body] of Object.entries(docs)) if (other !== topic) mismatches.push([topic, body]);
    }
    mismatches.push(
      ['shop/redact', { shop_domain: a.domain }],
      ['shop/redact', { ...shopBody, shop_id: 'abc' }],
      ['shop/redact', { ...shopBody, shop_id: 0 }],
      ['shop/redact', { ...shopBody, customer: null }],
      ['shop/redact', { ...shopBody, orders_to_redact: [] }],
      ['shop/redact', { ...shopBody, orders_requested: '' }],
      ['shop/redact', { ...shopBody, data_request: null }],
      ['customers/redact', { ...redactBody, shop_id: undefined }],
      ['customers/redact', { ...base, customer: null }],
      ['customers/redact', { ...base, customer: [] }],
      ['customers/redact', { ...redactBody, orders_to_redact: null }],
      ['customers/redact', { ...redactBody, orders_to_redact: 501 }],
      ['customers/redact', { ...redactBody, data_request: null }],
      ['customers/data_request', { ...requestBody, shop_id: 1.5 }],
      ['customers/data_request', { ...requestBody, customer: undefined }],
      ['customers/data_request', { ...requestBody, data_request: undefined }],
      ['customers/data_request', { ...requestBody, data_request: 9999 }],
      ['customers/data_request', { ...requestBody, orders_to_redact: [] }],
    );

    const lookup = vi.spyOn(service, 'resolveShopHolders');
    for (const [topic, payload] of mismatches) {
      const id = `wh-${randomUUID()}`;
      const label = `${topic} ${JSON.stringify(payload)}`;
      await expect(send(topic, payload, id), label).resolves.toBeUndefined();
      const record = await audit(id);
      expect(record, label).toMatchObject({ status: 'exception', exceptionReason: 'shape_mismatch' });
      expect(record.payload, label).not.toBeNull();
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(await data(a.workspaceId)).toEqual(intact);
    expect(await row(a.workspaceId)).toMatchObject({ status: 'connected', shopifyShopId: null });
    expect(
      await db.client.select().from(customerDataRequests).where(eq(customerDataRequests.workspaceId, a.workspaceId)),
    ).toHaveLength(0);

    // Positive control: the documented samples and an e-mail-only customer are accepted.
    const accept = async (topic: string, payload: object) => {
      const id = `wh-${randomUUID()}`;
      await send(topic, payload, id);
      return audit(id);
    };
    const emailOnly = { email: 'john@example.com' };
    expect(await accept('customers/data_request', requestBody)).toMatchObject({ status: 'processed', outcome: 'recorded' });
    expect(await accept('customers/data_request', { ...requestBody, customer: emailOnly })).toMatchObject({ status: 'processed' });
    expect(await accept('customers/redact', { ...base, customer: emailOnly })).toMatchObject({ exceptionReason: 'customer_unresolved' });
    expect(await data(a.workspaceId)).toEqual(intact);
    expect(await accept('customers/redact', redactBody)).toMatchObject({ status: 'processed', outcome: 'erased' });
    expect(await data(a.workspaceId)).toEqual({ customers: 0, orders: ['502'] });
    expect(await accept('shop/redact', shopBody)).toMatchObject({ status: 'processed', outcome: 'erased' });
    expect(await data(a.workspaceId)).toEqual({ customers: 0, orders: [] });
  });

  it('compliance replay applies the same shape rule', async () => {
    const shopId = newId();
    const a = await store(shopId);
    const id = `wh-${randomUUID()}`;
    await db.client.insert(shopifyComplianceWebhooks).values({
      webhookId: id,
      topic: 'shop/redact',
      shopDomain: a.domain,
      shopId: String(shopId),
      status: 'exception',
      exceptionReason: 'unknown_shop',
      payload: service.sealJson(samples(shopId, a.domain)['customers/redact']),
    });

    expect(await compliance.replay(id)).toEqual({ status: 'exception' });
    expect(await audit(id)).toMatchObject({ exceptionReason: 'shape_mismatch' });
    expect((await audit(id)).payload).not.toBeNull();
    expect((await row(a.workspaceId)).status).toBe('connected');
    expect(await data(a.workspaceId)).toEqual(intact);
  });

  it('compliance retry of a delivery id keeps the stored request', async () => {
    const shopId = newId();
    const a = await store(shopId);
    const docs = samples(shopId, a.domain);
    const original = docs['customers/redact'];

    const failOnce = () =>
      vi.spyOn(service, 'purgeCommerceCustomer').mockRejectedValueOnce(Object.assign(new Error('simulated'), { code: '40P01' }));
    const id = `wh-${randomUUID()}`;
    failOnce();
    await expect(send('customers/redact', original, id)).rejects.toThrow('simulated');
    const before = await audit(id);
    expect(before.status).toBe('failed');

    const changed: [string, object][] = [
      ['shop/redact', docs['shop/redact']],
      ['customers/redact', { ...original, orders_to_redact: [502] }],
      ['customers/data_request', original],
    ];
    const expectRefused = async () => {
      const stored = await audit(id);
      for (const [topic, payload] of changed) {
        await expect(send(topic, payload, id), topic).rejects.toBeInstanceOf(ConflictError);
        expect(await audit(id), topic).toEqual(stored);
      }
      expect(await data(a.workspaceId)).toEqual(intact);
      expect((await row(a.workspaceId)).status).toBe('connected');
    };
    await expectRefused();
    // The same rule for an abandoned (stale) claim.
    await db.client
      .update(shopifyComplianceWebhooks)
      .set({ status: 'processing', claimedAt: new Date(Date.now() - 10 * 60 * 1000) })
      .where(eq(shopifyComplianceWebhooks.webhookId, id));
    await expectRefused();

    // An identical retry (key order is irrelevant) still works.
    const { shop_id, ...rest } = original;
    await send('customers/redact', { ...rest, shop_id }, id);
    expect(await audit(id)).toMatchObject({ status: 'processed', outcome: 'erased', attempts: 2 });
    expect(await data(a.workspaceId)).toEqual({ customers: 0, orders: ['502'] });

    // A cleared payload cannot be compared: refused.
    const cleared = `wh-${randomUUID()}`;
    failOnce();
    await expect(send('customers/redact', original, cleared)).rejects.toThrow('simulated');
    await db.client.update(shopifyComplianceWebhooks).set({ payload: null }).where(eq(shopifyComplianceWebhooks.webhookId, cleared));
    await expect(send('customers/redact', original, cleared)).rejects.toBeInstanceOf(ConflictError);
    expect(await audit(cleared)).toMatchObject({ status: 'failed', attempts: 1, payload: null });
  });

  it('compliance customer redaction without a customer id is kept for review', async () => {
    const shopId = newId();
    const [a, bystander] = [await store(shopId), await store(newId())];
    for (const customer of [{ email: 'john@example.com' }, { id: 'not-a-number' }]) {
      const id = `wh-${randomUUID()}`;
      await send('customers/redact', { shop_id: shopId, shop_domain: a.domain, customer, orders_to_redact: [501] }, id);
      const record = await audit(id);
      expect(record).toMatchObject({ status: 'exception', exceptionReason: 'customer_unresolved', matchedIntegrations: 1 });
      expect(record.payload).not.toBeNull();
    }
    expect(await data(a.workspaceId)).toEqual({ customers: 1, orders: ['502'] });
    expect(await data(bystander.workspaceId)).toEqual(intact);
  });

  it('credential update refuses a store change for a connection with a shop id', async () => {
    const shopId = newId();
    const a = await store(shopId);
    const adapter = moduleRef.get(ShopifyAdapter);
    vi.spyOn(adapter, 'verifyConnection').mockResolvedValue(true);
    const identity = vi.spyOn(adapter, 'fetchShopIdentity');
    const transaction = vi.spyOn(db, 'transaction');
    const target = newShop();
    const alias = newShop();

    const refuse = async (domain: string) => {
      identity.mockResolvedValueOnce({ shopId: String(newId()), myshopifyDomain: domain });
      const before = await row(a.workspaceId);
      await expect(service.connectCredentials(a.workspaceId, 'shopify', creds(domain))).rejects.toBeInstanceOf(ConflictError);
      expect(await row(a.workspaceId)).toEqual(before);
    };
    await refuse(target);
    await db.client.update(integrations).set({ shopDomain: null }).where(eq(integrations.id, a.integrationId));
    await refuse(target);
    await db.client.update(integrations).set({ shopDomain: a.domain, shopDomainAliases: [alias] }).where(eq(integrations.id, a.integrationId));
    await refuse(alias);
    // A failed identity read refuses the update too.
    identity.mockRejectedValueOnce(new Error('unavailable'));
    await expect(service.connectCredentials(a.workspaceId, 'shopify', creds(target))).rejects.toThrow('unavailable');
    expect((await row(a.workspaceId)).shopDomain).toBe(a.domain);

    // The stored id changing between verification and the write is refused too.
    const moved = String(newId());
    identity.mockImplementationOnce(async () => {
      await db.client.update(integrations).set({ shopifyShopId: moved }).where(eq(integrations.id, a.integrationId));
      return { shopId: String(shopId), myshopifyDomain: a.domain };
    });
    await expect(service.connectCredentials(a.workspaceId, 'shopify', creds(target))).rejects.toBeInstanceOf(ConflictError);
    expect((await row(a.workspaceId)).shopDomain).toBe(a.domain);
    await db.client.update(integrations).set({ shopifyShopId: String(shopId) }).where(eq(integrations.id, a.integrationId));

    // Same store: allowed.
    identity.mockResolvedValueOnce({ shopId: String(shopId), myshopifyDomain: target });
    await service.connectCredentials(a.workspaceId, 'shopify', creds(target));
    expect(await row(a.workspaceId)).toMatchObject({ shopDomain: target, shopifyShopId: String(shopId) });
    expect(transaction).not.toHaveBeenCalled();

    // Without a stored id there is nothing to compare: no identity read, as before.
    const legacy = await store();
    identity.mockClear();
    await service.connectCredentials(legacy.workspaceId, 'shopify', creds(legacy.domain));
    expect(identity).not.toHaveBeenCalled();
  });

  it('reconnect to another domain replaces or clears the shop id', async () => {
    const shopId = newId();
    const a = await store(shopId);

    // Same domain without an id: the stored id stays.
    expect(await service.connectStore(a.workspaceId, 'shopify', creds(a.domain.toUpperCase()))).toBe('ok');
    expect((await row(a.workspaceId)).shopifyShopId).toBe(String(shopId));

    const second = newShop();
    expect(await service.connectStore(a.workspaceId, 'shopify', creds(second))).toBe('ok');
    expect(await row(a.workspaceId)).toMatchObject({ shopDomain: second, shopifyShopId: null });

    const [third, nextId] = [newShop(), String(newId())];
    expect(await service.connectStore(a.workspaceId, 'shopify', creds(third), nextId)).toBe('ok');
    expect(await row(a.workspaceId)).toMatchObject({ shopDomain: third, shopifyShopId: nextId });

    // With no stored domain, a reconnect without an id clears the id too.
    await db.client.update(integrations).set({ shopDomain: null }).where(eq(integrations.id, a.integrationId));
    expect(await service.connectStore(a.workspaceId, 'shopify', creds(third))).toBe('ok');
    expect((await row(a.workspaceId)).shopifyShopId).toBeNull();
  });

  it('uninstall accepts the full documented shop body, including its null fields', async () => {
    const shopId = newId();
    const [a, bystander] = [await store(shopId), await store(newId())];

    await expect(sendUninstall(JSON.stringify(documentedShop(shopId)), a.domain)).resolves.toEqual({ disconnected: 1 });
    expect(await row(a.workspaceId)).toMatchObject({ status: 'disconnected', credentials: null });
    expect(await data(a.workspaceId)).toEqual(intact);
    expect((await row(bystander.workspaceId)).status).toBe('connected');
  });

  it('uninstall without a shop domain header is refused and changes nothing', async () => {
    const shopId = newId();
    const a = await store(shopId);
    const body = JSON.stringify(documentedShop(shopId));
    const lookup = vi.spyOn(service, 'resolveShopHolders');

    await expect(
      uninstall.handle(body, { 'x-shopify-topic': 'app/uninstalled', 'x-shopify-hmac-sha256': sign(body) }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(lookup).not.toHaveBeenCalled();
    expect(await row(a.workspaceId)).toMatchObject({ status: 'connected', credentials: expect.any(String) });
  });

  it('compliance accepts null contact fields, additional fields and an absent orders_requested', async () => {
    const shopId = newId();
    const a = await store(shopId);
    const customer = { id: 191167, email: null, phone: null, additional_customer_field: null };
    const base = { shop_id: shopId, shop_domain: a.domain, additional_field: { nested: [null] } };

    const requestId = `wh-${randomUUID()}`;
    await send('customers/data_request', { ...base, customer, data_request: { id: 9999, additional_request_field: 'x' } }, requestId);
    expect(await audit(requestId)).toMatchObject({ status: 'processed', outcome: 'recorded', exceptionReason: null });
    const requests = await db.client.select().from(customerDataRequests).where(eq(customerDataRequests.workspaceId, a.workspaceId));
    expect(requests).toEqual([
      expect.objectContaining({ shopifyCustomerId: '191167', customerEmail: null, ordersRequested: null }),
    ]);
    expect(await data(a.workspaceId)).toEqual(intact);

    const redactId = `wh-${randomUUID()}`;
    await send('customers/redact', { ...base, customer, orders_to_redact: [501] }, redactId);
    expect(await audit(redactId)).toMatchObject({ status: 'processed', outcome: 'erased', exceptionReason: null });
    expect(await data(a.workspaceId)).toEqual({ customers: 0, orders: ['502'] });

    const shopRedactId = `wh-${randomUUID()}`;
    await send('shop/redact', base, shopRedactId);
    expect(await audit(shopRedactId)).toMatchObject({ status: 'processed', outcome: 'erased', exceptionReason: null });
    expect(await data(a.workspaceId)).toEqual({ customers: 0, orders: [] });
  });

  // Shopify's samples show an integer shop_id; a digit string is accepted by BRAYN's own id rule.
  it('compliance accepts a digit-string shop_id and matches only that store', async () => {
    const shopId = newId();
    const [a, bystander] = [await store(shopId), await store(newId())];
    const docs = samples(shopId, a.domain);

    for (const [topic, payload] of Object.entries(docs).reverse()) {
      const id = `wh-${randomUUID()}`;
      await send(topic, { ...payload, shop_id: String(shopId) }, id);
      expect(await audit(id), topic).toMatchObject({ status: 'processed', exceptionReason: null, shopId: String(shopId), matchedIntegrations: 1 });
    }
    expect(await data(a.workspaceId)).toEqual({ customers: 0, orders: [] });
    expect(await data(bystander.workspaceId)).toEqual(intact);
  });

  it('compliance acknowledges an unknown or missing topic without storing or changing anything', async () => {
    const shopId = newId();
    const a = await store(shopId);
    const lookup = vi.spyOn(service, 'resolveShopHolders');

    for (const topic of ['customers/unknown', 'orders/create', '']) {
      const id = `wh-${randomUUID()}`;
      await expect(send(topic, samples(shopId, a.domain)['shop/redact'], id), topic).resolves.toBeUndefined();
      expect(await audit(id), topic).toBeUndefined();
    }
    expect(lookup).not.toHaveBeenCalled();
    expect(await data(a.workspaceId)).toEqual(intact);
    expect((await row(a.workspaceId)).status).toBe('connected');
  });

  it('compliance processes and audits each delivery that has no delivery id', async () => {
    const shopId = newId();
    const a = await store(shopId);
    const body = JSON.stringify(samples(shopId, a.domain)['customers/redact']);
    const deliver = () => compliance.handle('customers/redact', body, { 'x-shopify-hmac-sha256': sign(body) });

    await expect(deliver()).resolves.toBeUndefined();
    await expect(deliver()).resolves.toBeUndefined();

    const records = await db.client.select().from(shopifyComplianceWebhooks).where(eq(shopifyComplianceWebhooks.shopDomain, a.domain));
    expect(records).toHaveLength(2);
    expect(new Set(records.map((r) => r.webhookId)).size).toBe(2);
    for (const record of records) {
      expect(record).toMatchObject({ webhookId: expect.stringMatching(/^missing:/), status: 'processed', attempts: 1, payload: null });
    }
    expect(await data(a.workspaceId)).toEqual({ customers: 0, orders: ['502'] });
  });
});
