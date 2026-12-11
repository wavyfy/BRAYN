import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { ShopifyComplianceService } from './shopify-compliance.service';
import { customerDataRequests } from '../../../../database/schema/customer-data-requests';
import { ConflictError } from '../../../../common/errors/app-error';
import type { DatabaseService } from '../../../../database/database.service';
import type { IntegrationService } from '../../integration.service';
import type { ConfigService } from '@nestjs/config';
import { ServiceUnavailableError } from '../../../../common/errors/app-error';
import type { ErasedIdentifierService } from '../../../commerce/erased-identifier.service';
import type { Env } from '../../../../config/env.schema';
import type { ErasureLedgerService } from '../../../erasure-ledger/erasure-ledger.service';
import type { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';

const CLIENT_SECRET = 'shpss_test_secret';

function sign(rawBody: string, secret = CLIENT_SECRET): string {
  return createHmac('sha256', secret).update(rawBody, 'utf8').digest('base64');
}

/** `null` (not `undefined`, which TS default params would silently replace with CLIENT_SECRET) simulates an unconfigured secret. */
function makeConfig(secret: string | null = CLIENT_SECRET): ConfigService<Env, true> {
  return {
    get: (key: string) => (key === 'BRAYN_CREDENTIAL_ENCRYPTION_KEY' ? 'a'.repeat(64) : (secret ?? undefined)),
  } as unknown as ConfigService<Env, true>;
}

/** Stands in for ErasedIdentifierService: configured by default; `record`/`lockExclusive` just observe. */
function makeErased(opts: { configured?: boolean } = {}) {
  return {
    requireConfigured: vi.fn(() => {
      if (opts.configured === false) throw new ServiceUnavailableError('Customer erasure is not configured on this deployment.');
    }),
    lockExclusive: vi.fn(async () => undefined),
    record: vi.fn(async () => 0),
    tombstonesFor: vi.fn((_ws: string, ids: Array<{ kind: string }>) => ids.map((id) => ({ kind: id.kind, valueHmac: 'h', keyId: 'k' }))),
  } as unknown as ErasedIdentifierService;
}

/** Stands in for the erasure ledger: records the intent, then runs the erasure (real ledger: erasure-ledger specs). */
function makeLedger() {
  return {
    runLedgered: vi.fn((_entry: unknown, perform: (options: object) => Promise<unknown>) => perform({})),
    appendTombstones: vi.fn(async () => true),
  } as unknown as ErasureLedgerService;
}

function makeLogger(): StructuredLoggerService {
  return { event: vi.fn() } as unknown as StructuredLoggerService;
}

/**
 * `claim` = what the shopify_compliance_webhooks claim upsert returns: a row (this attempt owns the delivery) or none,
 * in which case `existingStatus` is the status of the already-recorded delivery. Real-DB behaviour of the claim is
 * covered in store-ownership.db.spec.
 */
function makeDatabase(opts: { claimed?: boolean; existingStatus?: string } = {}) {
  const claimed = opts.claimed ?? true;
  const values = vi.fn((rows: unknown) => ({
    rows,
    onConflictDoNothing: () => ({ returning: async () => (claimed ? [{ attempt: 1 }] : []) }),
    then: (resolve: (value: unknown) => unknown) => resolve(undefined),
  }));
  const insert = vi.fn(() => ({ values }));
  const where = vi.fn(() => ({
    returning: async () => [{ id: 'row_1' }],
    then: (resolve: (value: unknown) => unknown) => resolve(undefined),
  }));
  const set = vi.fn(() => ({ where }));
  const update = vi.fn(() => ({ set }));
  const select = vi.fn(() => ({
    from: () => ({ where: () => ({ limit: async () => [{ status: opts.existingStatus ?? 'processed' }] }) }),
  }));
  const client = { insert, update, select };
  const transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(client));
  return { database: { client, transaction } as unknown as DatabaseService, insert, values, set };
}

describe('ShopifyComplianceService', () => {
  it('rejects a request with a missing/invalid signature', async () => {
    const { database } = makeDatabase();
    const integrationService = { resolveShopHolders: vi.fn() } as unknown as IntegrationService;
    const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

    const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' });

    await expect(service.handle('shop/redact', rawBody, { 'x-shopify-hmac-sha256': 'not-the-right-signature' })).rejects.toMatchObject({
      code: 'UNAUTHENTICATED',
    });
  });

  it('fails closed when SHOPIFY_APP_CLIENT_SECRET is not configured', async () => {
    const { database } = makeDatabase();
    const integrationService = { resolveShopHolders: vi.fn() } as unknown as IntegrationService;
    const service = new ShopifyComplianceService(makeConfig(null), database, integrationService, makeLogger(), makeErased(), makeLedger());

    const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' });

    await expect(service.handle('shop/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) })).rejects.toMatchObject({
      code: 'PROVIDER_ERROR',
    });
  });

  describe('customers/data_request', () => {
    it('persists the request with the resolved workspace/integration when the shop is known', async () => {
      const { database, insert, values } = makeDatabase();
      const integration = { id: 'int_1', workspaceId: 'ws_1' };
      const integrationService = { resolveShopHolders: vi.fn(async () => ({ holders: [integration], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok') } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({
        shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com',
        customer: { id: 191167, email: 'jane@example.com' },
        orders_requested: [1, 2, 3],
        data_request: { id: 9999 },
      });

      await service.handle('customers/data_request', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(integrationService.resolveShopHolders).toHaveBeenCalledWith('wavyfyy.myshopify.com', '954889');
      expect(insert).toHaveBeenCalledWith(customerDataRequests);
      expect(values).toHaveBeenCalledWith([
        {
          workspaceId: 'ws_1',
          integrationId: 'int_1',
          provider: 'shopify',
          shopDomain: 'wavyfyy.myshopify.com',
          shopifyCustomerId: '191167',
          customerEmail: 'jane@example.com',
          ordersRequested: [1, 2, 3],
        },
      ]);
    });

    it('records the request once per workspace holding the store (never one picked by recency)', async () => {
      const { database, values } = makeDatabase();
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [
          { id: 'int_old', workspaceId: 'ws_old', status: 'disconnected' },
          { id: 'int_live', workspaceId: 'ws_live', status: 'connected' },
        ], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com', customer: { id: 7 }, data_request: { id: 1 } });
      await service.handle('customers/data_request', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(values).toHaveBeenCalledWith([
        expect.objectContaining({ workspaceId: 'ws_old', integrationId: 'int_old' }),
        expect.objectContaining({ workspaceId: 'ws_live', integrationId: 'int_live' }),
      ]);
    });

    it('persists the request with null workspace/integration when the shop is unrecognized, and still acknowledges', async () => {
      const { database, values } = makeDatabase();
      const integrationService = { resolveShopHolders: vi.fn(async () => ({ holders: [], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok') } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'unknown.myshopify.com', customer: { id: 1 }, data_request: { id: 1 } });

      await expect(service.handle('customers/data_request', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) })).resolves.toBeUndefined();

      expect(values).toHaveBeenCalledWith([expect.objectContaining({ workspaceId: null, integrationId: null })]);
    });

    it('never logs the customer email or id — only shopDomain and a resolved flag', async () => {
      const { database } = makeDatabase();
      const integration = { id: 'int_1', workspaceId: 'ws_1' };
      const integrationService = { resolveShopHolders: vi.fn(async () => ({ holders: [integration], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok') } as unknown as IntegrationService;
      const logger = makeLogger();
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, logger, makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com', customer: { id: 191167, email: 'jane@example.com' }, data_request: { id: 1 } });
      await service.handle('customers/data_request', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(logger.event).toHaveBeenCalledWith('log', expect.any(String), 'ShopifyComplianceService', {
        shopDomain: 'wavyfyy.myshopify.com',
        resolved: true,
        matchedIntegrations: 1,
      });
      expect(JSON.stringify((logger.event as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('jane@example.com');
      expect(JSON.stringify((logger.event as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('191167');
    });
  });

  describe('customers/redact', () => {
    it('erases the customer via IntegrationService.purgeCommerceCustomer when the shop is known', async () => {
      const { database } = makeDatabase();
      const integration = { id: 'int_1', workspaceId: 'ws_1' };
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [integration], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        purgeCommerceCustomer: vi.fn(async () => ({ found: true, canonicalCustomerRemoved: true, ordersErased: 0 })),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com', customer: { id: 191167, email: 'jane@example.com' } });
      await service.handle('customers/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(integrationService.purgeCommerceCustomer).toHaveBeenCalledWith('ws_1', 'int_1', '191167', [], expect.any(Object), expect.any(Object));
    });

    it('does nothing (but still acknowledges) when the shop is unrecognized', async () => {
      const { database } = makeDatabase();
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        purgeCommerceCustomer: vi.fn(),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'unknown.myshopify.com', customer: { id: 1 } });
      await expect(service.handle('customers/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) })).resolves.toBeUndefined();

      expect(integrationService.purgeCommerceCustomer).not.toHaveBeenCalled();
    });

    it('an email-only request erases nothing but still blocks the email, and stays an open customer_unresolved exception', async () => {
      const { database, set } = makeDatabase();
      const integration = { id: 'int_1', workspaceId: 'ws_1' };
      const erased = makeErased();
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [integration], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        purgeCommerceCustomer: vi.fn(async (_w: string, _i: string, _e: unknown, _o: unknown, hook: { lock: (tx: unknown) => Promise<void>; record: (tx: unknown, e: string[]) => Promise<void> }) => {
          const tx = { execute: vi.fn(async () => ({ rows: [{ setting: '0' }] })) };
          await hook.lock(tx);
          await hook.record(tx, []);
          return { found: false, canonicalCustomerRemoved: false, ordersErased: 0 };
        }),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), erased, makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com', customer: { email: ' Jane@Example.com ' } });
      await service.handle('customers/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(integrationService.purgeCommerceCustomer).toHaveBeenCalledWith('ws_1', 'int_1', undefined, [], expect.any(Object), expect.any(Object));
      expect(erased.record).toHaveBeenCalledWith(expect.anything(), 'ws_1', [{ kind: 'email', value: 'jane@example.com' }]);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'exception', exceptionReason: 'customer_unresolved' }));
    });

    it('an email-only request fails closed without ERASURE_HMAC_SECRET, like every other redact', async () => {
      const { database } = makeDatabase();
      const purge = vi.fn();
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [{ id: 'int_1', workspaceId: 'ws_1' }], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        purgeCommerceCustomer: purge,
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased({ configured: false }), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com', customer: { email: 'jane@example.com' } });
      await expect(service.handle('customers/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
      expect(purge).not.toHaveBeenCalled();
    });

    it('a request with no id, no orders and no email touches nothing and stays an exception', async () => {
      const { database, set } = makeDatabase();
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [{ id: 'int_1', workspaceId: 'ws_1' }], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        purgeCommerceCustomer: vi.fn(),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com', customer: {} });
      await service.handle('customers/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(integrationService.purgeCommerceCustomer).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: 'exception', exceptionReason: 'customer_unresolved' }));
    });
  });

  describe('shop/redact', () => {
    it('erases the integration via IntegrationService.eraseIntegrationForShopRedact when the shop is known', async () => {
      const { database } = makeDatabase();
      const integration = { id: 'int_1', workspaceId: 'ws_1' };
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [integration], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        eraseIntegrationForShopRedact: vi.fn(async () => ({ found: true })),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' });
      await service.handle('shop/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(integrationService.eraseIntegrationForShopRedact).toHaveBeenCalledWith('int_1', expect.any(Object));
    });

    it('erases every integration that holds the store, live or disconnected', async () => {
      const { database } = makeDatabase();
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [
          { id: 'int_old', workspaceId: 'ws_old', status: 'disconnected' },
          { id: 'int_live', workspaceId: 'ws_live', status: 'connected' },
        ], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        eraseIntegrationForShopRedact: vi.fn(async () => ({ found: true })),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' });
      await service.handle('shop/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) });

      expect(integrationService.eraseIntegrationForShopRedact).toHaveBeenNthCalledWith(1, 'int_old', expect.any(Object));
      expect(integrationService.eraseIntegrationForShopRedact).toHaveBeenNthCalledWith(2, 'int_live', expect.any(Object));
    });

    it('does nothing (but still acknowledges) when the shop is unrecognized', async () => {
      const { database } = makeDatabase();
      const integrationService = {
        resolveShopHolders: vi.fn(async () => ({ holders: [], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        eraseIntegrationForShopRedact: vi.fn(),
      } as unknown as IntegrationService;
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      const rawBody = JSON.stringify({ shop_id: 954889, shop_domain: 'unknown.myshopify.com' });
      await expect(service.handle('shop/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) })).resolves.toBeUndefined();

      expect(integrationService.eraseIntegrationForShopRedact).not.toHaveBeenCalled();
    });
  });

  describe('retry contract (claim by X-Shopify-Webhook-Id)', () => {
    const shopKnown = () =>
      ({
        resolveShopHolders: vi.fn(async () => ({ holders: [{ id: 'int_1', workspaceId: 'ws_1', status: 'connected', shopifyShopId: null }], conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        eraseIntegrationForShopRedact: vi.fn(async () => ({ found: true })),
        purgeCommerceCustomer: vi.fn(async () => ({ found: true, canonicalCustomerRemoved: false, ordersErased: 2 })),
      }) as unknown as IntegrationService;
    const deliver = (service: ShopifyComplianceService, topic: string, payload: object) => {
      const rawBody = JSON.stringify(payload);
      return service.handle(topic, rawBody, { 'x-shopify-hmac-sha256': sign(rawBody), 'x-shopify-webhook-id': 'wh_1' });
    };

    it('a redelivery of an already-processed webhook is acknowledged without doing the work again', async () => {
      const { database } = makeDatabase({ claimed: false, existingStatus: 'processed' });
      const integrationService = shopKnown();
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      await expect(deliver(service, 'shop/redact', { shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' })).resolves.toBeUndefined();
      expect(integrationService.eraseIntegrationForShopRedact).not.toHaveBeenCalled();
    });

    it('a redelivery while an attempt is still running is answered 409 (Shopify retries later), with no work done', async () => {
      const { database } = makeDatabase({ claimed: false, existingStatus: 'processing' });
      const integrationService = shopKnown();
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      await expect(deliver(service, 'shop/redact', { shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' })).rejects.toBeInstanceOf(ConflictError);
      expect(integrationService.eraseIntegrationForShopRedact).not.toHaveBeenCalled();
    });

    it('a failed erasure is recorded as failed (error category only) and rethrown, so Shopify redelivers', async () => {
      const { database, set } = makeDatabase();
      const integrationService = shopKnown();
      vi.mocked(integrationService.eraseIntegrationForShopRedact).mockRejectedValueOnce(
        Object.assign(new Error('deadlock detected on row jane@example.com'), { code: '40P01' }),
      );
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      await expect(deliver(service, 'shop/redact', { shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' })).rejects.toThrow('deadlock');
      expect(set).toHaveBeenCalledWith({ status: 'failed', error: '40P01' });
    });

    it('customers/redact passes orders_to_redact through, so orders are erased even when the customer row is unknown', async () => {
      const { database } = makeDatabase();
      const integrationService = shopKnown();
      const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

      await deliver(service, 'customers/redact', { shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com', customer: { email: 'jane@example.com' }, orders_to_redact: [299938, 280263] });
      expect(integrationService.purgeCommerceCustomer).toHaveBeenCalledWith('ws_1', 'int_1', undefined, ['299938', '280263'], expect.any(Object), expect.any(Object));
    });
  });

  describe('customers/redact — erased-identifier tombstones', () => {
    const SHOP = { shop_id: 954889, shop_domain: 'wavyfyy.myshopify.com' };
    const deliver = (service: ShopifyComplianceService, topic: string, payload: object) => {
      const rawBody = JSON.stringify(payload);
      return service.handle(topic, rawBody, { 'x-shopify-hmac-sha256': sign(rawBody), 'x-shopify-webhook-id': 'wh_1' });
    };
    /** A transaction stand-in for lockWithin's `set_config` statements (no lock_timeout in force). */
    const fakeTx = () => ({ execute: vi.fn(async () => ({ rows: [{ setting: '0' }] })) });
    /** purgeCommerceCustomer stub that runs the tombstone hook the way the real transaction does. */
    function purgeRunningHook(storedEmail?: string) {
      return vi.fn(async (workspaceId: string, _i: string, _e: unknown, _o: unknown, tombstones: { lock: (tx: unknown) => Promise<void>; record: (tx: unknown, e: string[]) => Promise<void> }) => {
        const tx = fakeTx();
        await tombstones.lock(tx);
        await tombstones.record(tx, []);
        if (storedEmail) await tombstones.record(tx, [storedEmail]);
        return { found: true, canonicalCustomerRemoved: false, ordersErased: 0, workspaceId };
      });
    }
    const holders = (...workspaceIds: string[]) =>
      workspaceIds.map((workspaceId, i) => ({ id: `int_${i + 1}`, workspaceId }));
    const known = (rows: { id: string; workspaceId: string }[], purge: unknown) =>
      ({
        resolveShopHolders: vi.fn(async () => ({ holders: rows, conflicts: [] })),
        recordShopifyShopId: vi.fn(async () => 'ok'),
        purgeCommerceCustomer: purge,
      }) as unknown as IntegrationService;

    it('blocks the Shopify customer id, every listed order id and the normalized request email, under the holder workspace', async () => {
      const { database } = makeDatabase();
      const erased = makeErased();
      const service = new ShopifyComplianceService(makeConfig(), database, known(holders('ws_1'), purgeRunningHook()), makeLogger(), erased, makeLedger());

      await deliver(service, 'customers/redact', { ...SHOP, customer: { id: 191167, email: '  Jane@Example.COM ' }, orders_to_redact: [299938, 280263] });

      expect(erased.lockExclusive).toHaveBeenCalledWith(expect.anything(), 'ws_1');
      expect(erased.record).toHaveBeenCalledWith(expect.anything(), 'ws_1', [
        { kind: 'source', value: 'shopify\u0000191167' },
        { kind: 'order', value: 'shopify\u0000299938' },
        { kind: 'order', value: 'shopify\u0000280263' },
        { kind: 'email', value: 'jane@example.com' },
      ]);
    });

    it('also blocks the email stored on the customer row when it differs from the request', async () => {
      const { database } = makeDatabase();
      const erased = makeErased();
      const service = new ShopifyComplianceService(makeConfig(), database, known(holders('ws_1'), purgeRunningHook('Old@Example.com')), makeLogger(), erased, makeLedger());

      await deliver(service, 'customers/redact', { ...SHOP, customer: { id: 5, email: 'new@example.com' } });

      expect(erased.record).toHaveBeenCalledWith(expect.anything(), 'ws_1', expect.arrayContaining([{ kind: 'email', value: 'old@example.com' }, { kind: 'email', value: 'new@example.com' }]));
    });

    it('blocks per workspace: each holder only writes under its own workspace id', async () => {
      const { database } = makeDatabase();
      const erased = makeErased();
      const service = new ShopifyComplianceService(makeConfig(), database, known(holders('ws_1', 'ws_2'), purgeRunningHook()), makeLogger(), erased, makeLedger());

      await deliver(service, 'customers/redact', { ...SHOP, customer: { id: 7 } });

      const workspaces = vi.mocked(erased.record).mock.calls.map((call) => call[1]);
      expect(new Set(workspaces)).toEqual(new Set(['ws_1', 'ws_2']));
      expect(vi.mocked(erased.lockExclusive).mock.calls.map((call) => call[1])).toEqual(['ws_1', 'ws_2']);
    });

    it('fails closed before any deletion when ERASURE_HMAC_SECRET is missing: delivery marked failed, Shopify retries', async () => {
      const { database, set } = makeDatabase();
      const purge = vi.fn();
      const service = new ShopifyComplianceService(makeConfig(), database, known(holders('ws_1'), purge), makeLogger(), makeErased({ configured: false }), makeLedger());

      await expect(deliver(service, 'customers/redact', { ...SHOP, customer: { id: 7, email: 'jane@example.com' } })).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

      expect(purge).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith({ status: 'failed', error: 'SERVICE_UNAVAILABLE' });
    });

    it('a failed purge (tombstones are in its transaction) surfaces for retry and records nothing outside it', async () => {
      const { database } = makeDatabase();
      const erased = makeErased();
      const purge = vi.fn(async () => {
        throw new Error('deadlock detected');
      });
      const service = new ShopifyComplianceService(makeConfig(), database, known(holders('ws_1'), purge), makeLogger(), erased, makeLedger());

      await expect(deliver(service, 'customers/redact', { ...SHOP, customer: { id: 7 } })).rejects.toThrow('deadlock');
      // The block list is only ever written through the hook inside purgeCommerceCustomer's transaction.
      expect(erased.record).not.toHaveBeenCalled();
    });

    it('never logs the customer’s email, id or order ids', async () => {
      const { database } = makeDatabase();
      const logger = makeLogger();
      const service = new ShopifyComplianceService(makeConfig(), database, known(holders('ws_1'), purgeRunningHook('stored@example.com')), logger, makeErased(), makeLedger());

      await deliver(service, 'customers/redact', { ...SHOP, customer: { id: 191167, email: 'jane@example.com' }, orders_to_redact: [299938] });

      const logged = JSON.stringify(vi.mocked(logger.event).mock.calls);
      for (const secret of ['jane@example.com', 'stored@example.com', '191167', '299938']) expect(logged).not.toContain(secret);
    });
  });

  it('throws ValidationError on a malformed (non-JSON) body', async () => {
    const { database } = makeDatabase();
    const integrationService = { resolveShopHolders: vi.fn() } as unknown as IntegrationService;
    const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

    const rawBody = 'not json';
    await expect(service.handle('shop/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('throws ValidationError when shop_domain is missing', async () => {
    const { database } = makeDatabase();
    const integrationService = { resolveShopHolders: vi.fn() } as unknown as IntegrationService;
    const service = new ShopifyComplianceService(makeConfig(), database, integrationService, makeLogger(), makeErased(), makeLedger());

    const rawBody = JSON.stringify({});
    await expect(service.handle('shop/redact', rawBody, { 'x-shopify-hmac-sha256': sign(rawBody) })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});
