import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { commerceProducts } from '../../database/schema/commerce-products';
import { commerceProductVariants } from '../../database/schema/commerce-product-variants';
import { ProductService, type NormalizedProduct } from './product.service';
import { IntegrationService } from '../integration/integration.service';
import { ShopifyAdapter } from '../integration/providers/shopify/shopify.adapter';

/**
 * Out-of-order product writes (Shopify guarantees no webhook order) against real Postgres: the guard is a
 * conflict condition plus row locks, which mocks cannot prove. Deliberately no AppModule — booting the app would
 * start the webhook poller. Two throwaway workspaces, deleted in afterAll.
 */
describe('Product source-version ordering (real DB)', { timeout: 90_000 }, () => {
  const database = new DatabaseService({ get: () => process.env.DATABASE_URL } as unknown as ConfigService<never, true>);
  const products = new ProductService(database);
  const workspaceA = randomUUID();
  const workspaceB = randomUUID();
  const integrationA = randomUUID();
  const integrationB = randomUUID();
  const workspaceC = randomUUID(); // erased by the shop/redact test
  const integrationC = randomUUID();

  const T1 = new Date('2026-03-01T10:00:00Z');
  const T2 = new Date('2026-03-01T11:00:00Z');
  const T3 = new Date('2026-03-01T12:00:00Z');

  /** Version `n` of a product: every mutable field carries `n`, so a mixed or stale row is visible. */
  function version(externalId: string, n: number, at: Date | null, variantAt: Date | null = at, variantIds = [`${externalId}-v1`]): NormalizedProduct {
    return {
      externalId,
      title: `title-${n}`,
      sourceUpdatedAt: at,
      variants: variantIds.map((id) => ({ externalId: id, sku: `sku-${n}`, price: `${n}.00`, inventoryQuantity: n, sourceUpdatedAt: variantAt })),
    };
  }

  const write = (...batch: NormalizedProduct[]) => products.upsertMany(workspaceA, integrationA, 'shopify', batch);

  async function stored(externalId: string, workspaceId = workspaceA) {
    const rows = await database.client
      .select()
      .from(commerceProducts)
      .where(and(eq(commerceProducts.workspaceId, workspaceId), eq(commerceProducts.externalId, externalId)));
    const variants = rows.length
      ? await database.client.select().from(commerceProductVariants).where(eq(commerceProductVariants.productId, rows[0].id))
      : [];
    return {
      rowCount: rows.length,
      title: rows[0]?.title,
      at: rows[0]?.sourceUpdatedAt?.toISOString() ?? null,
      variants: variants
        .sort((a, b) => a.externalId.localeCompare(b.externalId))
        .map((v) => ({ id: v.externalId, sku: v.sku, price: v.price, qty: v.inventoryQuantity, at: v.sourceUpdatedAt?.toISOString() ?? null })),
    };
  }

  /** What `stored` looks like when version `n` is fully applied. */
  const fully = (externalId: string, n: number, at: Date | null) => ({
    rowCount: 1,
    title: `title-${n}`,
    at: at?.toISOString() ?? null,
    variants: [{ id: `${externalId}-v1`, sku: `sku-${n}`, price: `${n}.00`, qty: n, at: at?.toISOString() ?? null }],
  });

  /** Gates are opened after every test, even a failed one, so no transaction is left holding locks. */
  const heldGates: (() => void)[] = [];
  afterEach(() => heldGates.splice(0).forEach((open) => open()));

  /** The same database, but a writer using it waits just before writing variants, inside whatever transaction it holds. */
  function pauseBeforeVariantWrite() {
    let release!: () => void;
    let reachedVariants!: (backendPid: number) => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    heldGates.push(() => release());
    /** Resolves, with the writer's Postgres backend pid, once it is paused holding its product row locks. */
    const reached = new Promise<number>((resolve) => (reachedVariants = resolve));
    const pausing = (client: DatabaseService['client']): DatabaseService['client'] =>
      new Proxy(client, {
        get(target, key) {
          if (key !== 'insert') {
            const value = Reflect.get(target, key) as unknown;
            return typeof value === 'function' ? value.bind(target) : value;
          }
          return (table: unknown) => {
            if (table !== commerceProductVariants) return target.insert(table as typeof commerceProducts);
            return {
              values: (rows: never) => ({
                onConflictDoUpdate: async (config: never) => {
                  const { rows: self } = await target.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
                  reachedVariants(self[0].pid);
                  await gate;
                  await target.insert(commerceProductVariants).values(rows).onConflictDoUpdate(config);
                },
              }),
            };
          };
        },
      });
    const slowDatabase = {
      get client() {
        return pausing(database.client);
      },
      transaction: <T>(fn: (tx: DatabaseService['client']) => Promise<T>) => database.transaction((tx) => fn(pausing(tx))),
    } as unknown as DatabaseService;
    return { slowDatabase, reached, release };
  }

  /** Resolves with the SQL of a statement blocked BY that backend (other test files share this database). Fails after 30 s. */
  async function waitForSessionBlockedBy(backendPid: number): Promise<string> {
    for (let attempt = 0; attempt < 120; attempt++) {
      const { rows } = await database.client.execute<{ query: string }>(
        sql`select query from pg_stat_activity where ${backendPid}::int = any(pg_blocking_pids(pid))`,
      );
      if (rows.length > 0) return rows[0].query;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('nothing ever waited on the paused writer, so the overlap was not exercised');
  }

  /** The pid of a session (other than `except`) blocked by any of `blockers`. Fails after 30 s. */
  async function blockedPid(blockers: number[], except = 0): Promise<number> {
    const list = sql.join(blockers.map((pid) => sql`${pid}::int`), sql`, `);
    for (let attempt = 0; attempt < 120; attempt++) {
      const { rows } = await database.client.execute<{ pid: number }>(sql`select pid from pg_stat_activity where pg_blocking_pids(pid) && array[${list}] and pid <> ${except}::int`);
      if (rows.length > 0) return rows[0].pid;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('the writers never overlapped, so the lock order was not exercised');
  }

  beforeAll(async () => {
    if (!database.isConfigured()) throw new Error('DATABASE_URL is not configured — this integration test requires a real database.');
    await database.client.insert(workspaces).values([
      { id: workspaceA, name: 'product-ordering test A' },
      { id: workspaceB, name: 'product-ordering test B' },
      { id: workspaceC, name: 'product-ordering test C' },
    ]);
    await database.client.insert(integrations).values([
      { id: integrationA, workspaceId: workspaceA, provider: 'shopify', status: 'disconnected' },
      { id: integrationB, workspaceId: workspaceB, provider: 'shopify', status: 'disconnected' },
      { id: integrationC, workspaceId: workspaceC, provider: 'shopify', status: 'disconnected' },
    ]);
  }, 90_000);

  afterAll(async () => {
    const ids = [workspaceA, workspaceB, workspaceC];
    await database.client.delete(commerceProductVariants).where(inArray(commerceProductVariants.workspaceId, ids));
    await database.client.delete(commerceProducts).where(inArray(commerceProducts.workspaceId, ids));
    await database.client.delete(integrations).where(inArray(integrations.workspaceId, ids));
    await database.client.delete(workspaces).where(inArray(workspaces.id, ids));
    await database.onModuleDestroy();
  }, 90_000);

  it('an older version never overwrites a newer product or its variants', async () => {
    await write(version('older', 2, T2));
    await write(version('older', 1, T1));
    expect(await stored('older')).toEqual(fully('older', 2, T2));
  });

  it('a newer version applies, and a late older delivery (e.g. create after update) is ignored', async () => {
    await write(version('create-late', 2, T2)); // products/update arrives first
    await write(version('create-late', 1, T1)); // then products/create
    expect(await stored('create-late')).toEqual(fully('create-late', 2, T2));
    await write(version('create-late', 3, T3));
    expect(await stored('create-late')).toEqual(fully('create-late', 3, T3));
  });

  it('a version without a timestamp never overwrites a versioned row or erases its version', async () => {
    await write(version('no-time', 2, T2));
    await write(version('no-time', 1, null));
    expect(await stored('no-time')).toEqual(fully('no-time', 2, T2));
    await write(version('no-time', 1, T1)); // the stored version must still be there to reject this
    expect(await stored('no-time')).toEqual(fully('no-time', 2, T2));
  });

  // The webhook path as it really runs: the adapter parses the body, and the payload is stored as JSON before it is applied.
  it.each([
    ['missing', undefined],
    ['unparseable', 'not-a-date'],
    ['empty', ''],
    ['null', null],
  ])('a Shopify products/update whose updated_at is %s cannot overwrite a versioned row', async (label, updatedAt) => {
    const id = `shopify-${label}`;
    const adapter = new ShopifyAdapter(undefined as never, undefined as never);
    const body = JSON.stringify({
      id,
      title: 'title-1',
      updated_at: updatedAt,
      variants: [{ id: `${id}-v1`, sku: 'sku-1', price: '1.00', inventory_quantity: 1, updated_at: updatedAt }],
    });
    const event = adapter.parseWebhookEvent(body, { 'x-shopify-topic': 'products/update' }) as unknown as { payload?: { data: NormalizedProduct }; data?: NormalizedProduct };
    const data = JSON.parse(JSON.stringify((event.payload ?? event).data)) as NormalizedProduct;

    // Guard against a vacuous pass: the parser really produced this product, with no usable newer version.
    expect(data).toMatchObject({ externalId: id, title: 'title-1', variants: [{ externalId: `${id}-v1`, sku: 'sku-1' }] });
    expect(data.sourceUpdatedAt === null || new Date(data.sourceUpdatedAt).getTime() < T2.getTime()).toBe(true);
    // The processor revives ISO strings into Dates before applying a stored payload.
    const revive = (at: unknown) => (typeof at === 'string' ? new Date(at) : null);
    data.sourceUpdatedAt = revive(data.sourceUpdatedAt);
    data.variants = data.variants.map((v) => ({ ...v, sourceUpdatedAt: revive(v.sourceUpdatedAt) }));

    await write(version(id, 2, T2));
    await write(data);
    expect(await stored(id)).toEqual(fully(id, 2, T2));
  });

  it('an in-memory invalid date (import/sync path) fails the whole write and changes nothing', async () => {
    await write(version('invalid-date', 2, T2));
    await expect(write(version('invalid-date-sibling', 1, T1), version('invalid-date', 1, new Date('not-a-date')))).rejects.toThrow();
    expect(await stored('invalid-date')).toEqual(fully('invalid-date', 2, T2));
    expect((await stored('invalid-date-sibling')).rowCount).toBe(0);
  });

  it('when the database rejects the variant write, the product write is rolled back with it', async () => {
    await write(version('atomic', 1, T1));
    // The same variant twice in one statement is refused by Postgres, after the product row has already been written.
    await expect(write(version('atomic', 2, T2, T2, ['atomic-v1', 'atomic-v1']))).rejects.toThrow();
    expect(await stored('atomic')).toEqual(fully('atomic', 1, T1));
  });

  it('a product write in flight does not deadlock Shopify shop/redact erasure, and the erasure wins (forced overlap)', async () => {
    const writeC = (service: ProductService, n: number, at: Date) => service.upsertMany(workspaceC, integrationC, 'shopify', [version('redact', n, at)]);
    await writeC(products, 1, T1);
    const { slowDatabase, reached, release } = pauseBeforeVariantWrite();
    const integrationService = new (IntegrationService as unknown as new (database: DatabaseService) => IntegrationService)(database);

    const writer = writeC(new ProductService(slowDatabase), 2, T2); // holds the product row lock
    const writerPid = await reached;
    const erasure = integrationService.eraseIntegrationForShopRedact(integrationC);
    const outcomes = Promise.allSettled([writer, erasure]);
    // A fixed sleep is not enough: release only once Postgres shows the erasure actually waiting for the writer's lock.
    const blockedOn = await waitForSessionBlockedBy(writerPid);
    release();

    expect((await outcomes).map((outcome) => outcome.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await stored('redact', workspaceC)).rowCount).toBe(0);
    const variants = await database.client.select().from(commerceProductVariants).where(eq(commerceProductVariants.workspaceId, workspaceC));
    expect(variants).toEqual([]);
    expect(blockedOn).toContain('pg_advisory_xact_lock'); // the overlap really happened
  });

  it('a row with no stored version accepts the next write, versioned or not', async () => {
    await write(version('unversioned', 1, null));
    await write(version('unversioned', 2, null));
    expect(await stored('unversioned')).toEqual(fully('unversioned', 2, null));
    await write(version('unversioned', 3, T3));
    expect(await stored('unversioned')).toEqual(fully('unversioned', 3, T3));
  });

  it('equal versions re-apply (last write wins), so retries, re-imports and same-second changes are not dropped', async () => {
    await write(version('equal', 1, T2));
    await write(version('equal', 2, T2));
    expect(await stored('equal')).toEqual(fully('equal', 2, T2));
  });

  it('a duplicate delivery changes nothing and creates no extra rows', async () => {
    await write(version('dup', 1, T1));
    await write(version('dup', 1, T1));
    expect(await stored('dup')).toEqual(fully('dup', 1, T1));
  });

  it('a stale payload does not add back a variant the newer version no longer has', async () => {
    await write(version('gone', 2, T2));
    await write(version('gone', 1, T1, T1, ['gone-v1', 'gone-v-removed']));
    expect(await stored('gone')).toEqual(fully('gone', 2, T2));
  });

  it('a variant keeps its newer version even when the product version is equal', async () => {
    await write(version('variant-ver', 2, T2, T2));
    await write(version('variant-ver', 1, T2, T1));
    const result = await stored('variant-ver');
    expect(result.variants).toEqual(fully('variant-ver', 2, T2).variants);
  });

  it('a new variant on a newer version is added', async () => {
    await write(version('grow', 1, T1));
    await write(version('grow', 2, T2, T2, ['grow-v1', 'grow-v2']));
    expect((await stored('grow')).variants.map((v) => [v.id, v.qty])).toEqual([
      ['grow-v1', 2],
      ['grow-v2', 2],
    ]);
  });

  it('in one batch, a stale product is skipped while a fresh one is applied', async () => {
    await write(version('batch-stale', 2, T2), version('batch-fresh', 1, T1));
    await write(version('batch-stale', 1, T1), version('batch-fresh', 3, T3));
    expect(await stored('batch-stale')).toEqual(fully('batch-stale', 2, T2));
    expect(await stored('batch-fresh')).toEqual(fully('batch-fresh', 3, T3));
  });

  it('an older writer paused between product and variant writes cannot overwrite a newer one (forced race)', async () => {
    await write(version('race', 1, T1));

    const { slowDatabase, reached, release } = pauseBeforeVariantWrite();

    const older = new ProductService(slowDatabase).upsertMany(workspaceA, integrationA, 'shopify', [version('race', 2, T2)]);
    const olderPid = await reached;
    const newer = write(version('race', 3, T3));
    // Without serialization the newer writer would finish instead of waiting, and this wait fails the test.
    await waitForSessionBlockedBy(olderPid);
    release();
    await Promise.all([older, newer]);

    expect(await stored('race')).toEqual(fully('race', 3, T3));
  });

  it('many concurrent versions converge on the newest, with product and variants from the same version', async () => {
    for (let round = 0; round < 3; round++) {
      const id = `storm-${round}`;
      const order = [4, 7, 1, 8, 3, 6, 2, 5];
      await Promise.all(order.map((n) => write(version(id, n, new Date(T1.getTime() + n * 1000)))));
      expect(await stored(id)).toEqual(fully(id, 8, new Date(T1.getTime() + 8000)));
    }
  });

  it('concurrent batches listing the same products in opposite order do not deadlock (forced overlap)', async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `lock-${String(i).padStart(2, '0')}`);
    await write(...ids.map((id) => version(id, 1, T1)));

    // A third transaction holds a middle row. Without a fixed lock order, each writer takes its own end of the list and
    // then waits here; once released, each needs a row the other holds.
    let writers!: Promise<PromiseSettledResult<unknown>[]>;
    await database.transaction(async (tx) => {
      const holderPid = (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0].pid;
      await tx
        .select()
        .from(commerceProducts)
        .where(and(eq(commerceProducts.workspaceId, workspaceA), eq(commerceProducts.externalId, 'lock-06')))
        .for('update');
      const ascending = write(...ids.map((id) => version(id, 2, T2)));
      writers = Promise.allSettled([ascending]);
      const ascendingPid = await blockedPid([holderPid]);
      const descending = write(...[...ids].reverse().map((id) => version(id, 3, T3)));
      writers = Promise.allSettled([ascending, descending]);
      await blockedPid([holderPid, ascendingPid], ascendingPid);
    });

    expect((await writers).map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
    for (const id of ids) expect(await stored(id)).toEqual(fully(id, 3, T3));
  });

  it('ordering is per workspace: the same external ids in another workspace are independent', async () => {
    await write(version('shared', 3, T3));
    await products.upsertMany(workspaceB, integrationB, 'shopify', [version('shared', 1, T1)]);
    expect(await stored('shared', workspaceB)).toEqual(fully('shared', 1, T1));
    await products.upsertMany(workspaceB, integrationB, 'shopify', [version('shared', 2, T2)]);
    await write(version('shared', 1, T1));
    expect(await stored('shared', workspaceB)).toEqual(fully('shared', 2, T2));
    expect(await stored('shared')).toEqual(fully('shared', 3, T3));
  });
});
