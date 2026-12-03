import { describe, expect, it, vi } from 'vitest';
import { ReconciliationProcessorService } from './reconciliation-processor.service';
import type { DomainEvent } from '../../common/events/domain-event';
import type { CustomerService } from '../commerce/customer.service';
import type { ProductService } from '../commerce/product.service';
import type { OrderService } from '../commerce/order.service';
import type { CollectionService } from '../commerce/collection.service';
import type { IdentityResolutionService } from '../identity-resolution/identity-resolution.service';
import type { ReconciliationRunService } from './reconciliation-run.service';
import type { IntegrationService } from './integration.service';
import type { ProviderRegistry } from './provider-registry.service';
import type { CustomerPage, OrderPage, ProductPage, ProviderAdapter } from './provider-adapter.interface';

function makeReconciliationRunService() {
  return {
    recordProgress: vi.fn(async () => undefined),
    completeReconciliationRun: vi.fn(async () => undefined),
    failReconciliationRun: vi.fn(async () => undefined),
  };
}

function makeProductService(): ProductService {
  return {
    findExistingUpdatedAt: vi.fn(async () => new Map()),
    upsertMany: vi.fn(async (_ws, _int, _p, products) => ({ productsWritten: products.length, variantsWritten: 0 })),
  } as unknown as ProductService;
}

function makeOrderService(): OrderService {
  return {
    findExistingUpdatedAt: vi.fn(async () => new Map()),
    upsertMany: vi.fn(async (_ws, _int, _p, orders) => ({ ordersWritten: orders.length, lineItemsWritten: 0 })),
  } as unknown as OrderService;
}

function makeCollectionService(): CollectionService {
  return {
    findExistingUpdatedAt: vi.fn(async () => new Map()),
    upsertMany: vi.fn(async (_ws, _int, _p, collections) => collections.length),
    upsertCollects: vi.fn(async (_ws, _int, _p, collects) => collects.length),
  } as unknown as CollectionService;
}

function makeIdentityResolutionService(): IdentityResolutionService {
  return { resolveMany: vi.fn(async () => undefined) } as unknown as IdentityResolutionService;
}

function makeEvent(overrides: Partial<DomainEvent<{ provider: 'shopify'; runId: string }>> = {}) {
  return {
    id: 'evt_1',
    type: 'integration.reconciliation.requested',
    version: 1,
    workspaceId: 'ws_1',
    entityId: 'int_1',
    occurredAt: '2026-01-01T00:00:00Z',
    payload: { provider: 'shopify', runId: 'run_1' },
    ...overrides,
  } as DomainEvent<{ provider: 'shopify'; runId: string }>;
}

const credentials = { shopDomain: 'acme.myshopify.com', accessToken: 'shpat_x' };

describe('ReconciliationProcessorService', () => {
  it('detects a missing record (not in BRAYN yet) and repairs it via upsert', async () => {
    const page: CustomerPage = {
      customers: [{ externalId: '1', email: 'a@x.com', firstName: 'A', lastName: 'A', phone: null, sourceUpdatedAt: new Date('2026-01-02T00:00:00Z'), sourceCreatedAt: null }],
      nextCursor: null,
    };
    const fetchCustomers = vi.fn(async () => page);
    const registry = { get: vi.fn(() => ({ fetchCustomers }) as unknown as ProviderAdapter) } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const customerService = {
      findExistingUpdatedAt: vi.fn(async () => new Map()),
      upsertMany: vi.fn(async () => 1),
    } as unknown as CustomerService;
    const identityResolutionService = makeIdentityResolutionService();
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      makeProductService(),
      makeOrderService(),
      makeCollectionService(),
      identityResolutionService,
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(customerService.upsertMany).toHaveBeenCalledWith('ws_1', 'int_1', 'shopify', page.customers);
    expect(identityResolutionService.resolveMany).toHaveBeenCalledWith('ws_1', 'shopify', page.customers.map((c) => c.externalId));
    expect(reconciliationRunService.recordProgress).toHaveBeenCalledWith('run_1', {
      recordsChecked: 1,
      discrepanciesFound: 1,
      discrepanciesRepaired: 1,
    });
    expect(reconciliationRunService.completeReconciliationRun).toHaveBeenCalledWith('run_1', 0);
  });

  it('detects a changed record (newer sourceUpdatedAt than what BRAYN has) and repairs it', async () => {
    const page: CustomerPage = {
      customers: [{ externalId: '1', email: 'a@x.com', firstName: 'A', lastName: 'A', phone: null, sourceUpdatedAt: new Date('2026-01-02T00:00:00Z'), sourceCreatedAt: null }],
      nextCursor: null,
    };
    const fetchCustomers = vi.fn(async () => page);
    const registry = { get: vi.fn(() => ({ fetchCustomers }) as unknown as ProviderAdapter) } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const customerService = {
      findExistingUpdatedAt: vi.fn(async () => new Map([['1', new Date('2026-01-01T00:00:00Z')]])),
      upsertMany: vi.fn(async () => 1),
    } as unknown as CustomerService;
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      makeProductService(),
      makeOrderService(),
      makeCollectionService(),
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(reconciliationRunService.recordProgress).toHaveBeenCalledWith('run_1', {
      recordsChecked: 1,
      discrepanciesFound: 1,
      discrepanciesRepaired: 1,
    });
  });

  it('does not count a record as a discrepancy when its sourceUpdatedAt matches what BRAYN already has', async () => {
    const sameTimestamp = new Date('2026-01-01T00:00:00Z');
    const page: CustomerPage = {
      customers: [{ externalId: '1', email: 'a@x.com', firstName: 'A', lastName: 'A', phone: null, sourceUpdatedAt: sameTimestamp, sourceCreatedAt: null }],
      nextCursor: null,
    };
    const fetchCustomers = vi.fn(async () => page);
    const registry = { get: vi.fn(() => ({ fetchCustomers }) as unknown as ProviderAdapter) } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const customerService = {
      findExistingUpdatedAt: vi.fn(async () => new Map([['1', sameTimestamp]])),
      upsertMany: vi.fn(async () => 1),
    } as unknown as CustomerService;
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      makeProductService(),
      makeOrderService(),
      makeCollectionService(),
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(reconciliationRunService.recordProgress).toHaveBeenCalledWith('run_1', {
      recordsChecked: 1,
      discrepanciesFound: 0,
      discrepanciesRepaired: 0,
    });
  });

  it('fails the run without fetching when no credentials are stored', async () => {
    const registry = { get: vi.fn() } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => null) } as unknown as IntegrationService;
    const customerService = { findExistingUpdatedAt: vi.fn(), upsertMany: vi.fn() } as unknown as CustomerService;
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      makeProductService(),
      makeOrderService(),
      makeCollectionService(),
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(reconciliationRunService.failReconciliationRun).toHaveBeenCalledWith('run_1', expect.stringContaining('No credentials'));
    expect(registry.get).not.toHaveBeenCalled();
  });

  it('fails the run when a page fetch throws', async () => {
    const fetchCustomers = vi.fn(async () => {
      throw new Error('Shopify customer fetch failed with status 500.');
    });
    const registry = { get: vi.fn(() => ({ fetchCustomers }) as unknown as ProviderAdapter) } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const customerService = { findExistingUpdatedAt: vi.fn(), upsertMany: vi.fn() } as unknown as CustomerService;
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      makeProductService(),
      makeOrderService(),
      makeCollectionService(),
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(reconciliationRunService.failReconciliationRun).toHaveBeenCalledWith('run_1', 'Shopify customer fetch failed with status 500.');
    expect(reconciliationRunService.completeReconciliationRun).not.toHaveBeenCalled();
  });

  it('counts a discrepancy as found but not repaired when the repair upsert throws, and still completes the run', async () => {
    const page: CustomerPage = {
      customers: [{ externalId: '1', email: null, firstName: null, lastName: null, phone: null, sourceUpdatedAt: new Date(), sourceCreatedAt: null }],
      nextCursor: null,
    };
    const fetchCustomers = vi.fn(async () => page);
    const registry = { get: vi.fn(() => ({ fetchCustomers }) as unknown as ProviderAdapter) } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const customerService = {
      findExistingUpdatedAt: vi.fn(async () => new Map()),
      upsertMany: vi.fn(async () => {
        throw new Error('constraint violation');
      }),
    } as unknown as CustomerService;
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      makeProductService(),
      makeOrderService(),
      makeCollectionService(),
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(reconciliationRunService.recordProgress).toHaveBeenCalledWith('run_1', {
      recordsChecked: 1,
      discrepanciesFound: 1,
      discrepanciesRepaired: 0,
    });
    expect(reconciliationRunService.completeReconciliationRun).toHaveBeenCalledWith('run_1', 1);
  });

  it('reconciles customers, then products, then orders in the same run, with cumulative progress', async () => {
    const customerPage: CustomerPage = {
      customers: [{ externalId: '1', email: null, firstName: null, lastName: null, phone: null, sourceUpdatedAt: null, sourceCreatedAt: null }],
      nextCursor: null,
    };
    const productPage: ProductPage = {
      products: [{ externalId: '55', title: 'Tee', sourceUpdatedAt: null, variants: [] }],
      nextCursor: null,
    };
    const orderPage: OrderPage = {
      orders: [{ externalId: '900', customerExternalId: '1', totalPrice: '19.99', sourceUpdatedAt: null, sourceCreatedAt: null, lineItems: [], refunds: [], fulfillments: [] }],
      nextCursor: null,
    };
    const callOrder: string[] = [];
    const fetchCustomers = vi.fn(async () => {
      callOrder.push('customers');
      return customerPage;
    });
    const fetchProducts = vi.fn(async () => {
      callOrder.push('products');
      return productPage;
    });
    const fetchOrders = vi.fn(async () => {
      callOrder.push('orders');
      return orderPage;
    });
    const registry = {
      get: vi.fn(() => ({ fetchCustomers, fetchProducts, fetchOrders }) as unknown as ProviderAdapter),
    } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const customerService = {
      findExistingUpdatedAt: vi.fn(async () => new Map()),
      upsertMany: vi.fn(async () => 1),
    } as unknown as CustomerService;
    const productService = makeProductService();
    const orderService = makeOrderService();
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      productService,
      orderService,
      makeCollectionService(),
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(callOrder).toEqual(['customers', 'products', 'orders']);
    // findExistingUpdatedAt returns an empty map for every resource here, so each fetched record counts as missing.
    expect(reconciliationRunService.recordProgress).toHaveBeenNthCalledWith(3, 'run_1', {
      recordsChecked: 3,
      discrepanciesFound: 3,
      discrepanciesRepaired: 3,
    });
    expect(reconciliationRunService.completeReconciliationRun).toHaveBeenCalledWith('run_1', 0);
  });

  it('skips product and order reconciliation entirely when the adapter does not support them', async () => {
    const customerPage: CustomerPage = { customers: [], nextCursor: null };
    const fetchCustomers = vi.fn(async () => customerPage);
    const registry = { get: vi.fn(() => ({ fetchCustomers }) as unknown as ProviderAdapter) } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const customerService = { findExistingUpdatedAt: vi.fn(async () => new Map()), upsertMany: vi.fn(async () => 0) } as unknown as CustomerService;
    const productService = makeProductService();
    const orderService = makeOrderService();
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      customerService,
      productService,
      orderService,
      makeCollectionService(),
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(productService.upsertMany).not.toHaveBeenCalled();
    expect(orderService.upsertMany).not.toHaveBeenCalled();
    expect(reconciliationRunService.completeReconciliationRun).toHaveBeenCalledWith('run_1', 0);
  });

  it('reconciles collections, then collects, last of all — after orders', async () => {
    const callOrder: string[] = [];
    const fetchCustomers = vi.fn(async () => {
      callOrder.push('customers');
      return { customers: [], nextCursor: null } as CustomerPage;
    });
    const fetchProducts = vi.fn(async () => {
      callOrder.push('products');
      return { products: [], nextCursor: null } as ProductPage;
    });
    const fetchOrders = vi.fn(async () => {
      callOrder.push('orders');
      return { orders: [], nextCursor: null } as OrderPage;
    });
    const collectionPage = { collections: [{ externalId: '10', title: 'Summer Sale', sourceUpdatedAt: new Date('2026-01-02T00:00:00Z') }], nextCursor: null };
    const collectPage = { collects: [{ externalId: '500', collectionExternalId: '10', productExternalId: '55' }], nextCursor: null };
    const fetchCollections = vi.fn(async () => {
      callOrder.push('collections');
      return collectionPage;
    });
    const fetchCollects = vi.fn(async () => {
      callOrder.push('collects');
      return collectPage;
    });
    const registry = {
      get: vi.fn(() => ({ fetchCustomers, fetchProducts, fetchOrders, fetchCollections, fetchCollects }) as unknown as ProviderAdapter),
    } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const collectionService = makeCollectionService();
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      { findExistingUpdatedAt: vi.fn(async () => new Map()), upsertMany: vi.fn(async () => 0) } as unknown as CustomerService,
      makeProductService(),
      makeOrderService(),
      collectionService,
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(callOrder).toEqual(['customers', 'products', 'orders', 'collections', 'collects']);
    expect(collectionService.upsertMany).toHaveBeenCalledWith('ws_1', 'int_1', 'shopify', collectionPage.collections);
    expect(collectionService.upsertCollects).toHaveBeenCalledWith('ws_1', 'int_1', 'shopify', collectPage.collects);
    expect(reconciliationRunService.completeReconciliationRun).toHaveBeenCalledWith('run_1', 0);
  });

  it('counts a collect page as checked/repaired without a discrepancy count — Collect has no sourceUpdatedAt to compare', async () => {
    const fetchCustomers = vi.fn(async () => ({ customers: [], nextCursor: null }) as CustomerPage);
    const collectPage = { collects: [{ externalId: '500', collectionExternalId: '10', productExternalId: '55' }], nextCursor: null };
    const fetchCollects = vi.fn(async () => collectPage);
    const registry = {
      get: vi.fn(() => ({ fetchCustomers, fetchCollects }) as unknown as ProviderAdapter),
    } as unknown as ProviderRegistry;
    const reconciliationRunService = makeReconciliationRunService();
    const integrationService = { getCredentials: vi.fn(async () => credentials) } as unknown as IntegrationService;
    const collectionService = makeCollectionService();
    const processor = new ReconciliationProcessorService(
      registry,
      reconciliationRunService as unknown as ReconciliationRunService,
      integrationService,
      { findExistingUpdatedAt: vi.fn(async () => new Map()), upsertMany: vi.fn(async () => 0) } as unknown as CustomerService,
      makeProductService(),
      makeOrderService(),
      collectionService,
      makeIdentityResolutionService(),
    );

    await processor.handleReconciliationRequested(makeEvent());

    expect(reconciliationRunService.recordProgress).toHaveBeenLastCalledWith('run_1', {
      recordsChecked: 1,
      discrepanciesFound: 0,
      discrepanciesRepaired: 1,
    });
  });
});
