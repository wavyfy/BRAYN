import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { integrations } from '../../database/schema/integrations';
import { canonicalCustomers } from '../../database/schema/canonical-customers';
import { commerceCustomers } from '../../database/schema/commerce-customers';
import { commerceProducts } from '../../database/schema/commerce-products';
import { commerceProductVariants } from '../../database/schema/commerce-product-variants';
import { commerceCollections } from '../../database/schema/commerce-collections';
import { commerceCollectionProducts } from '../../database/schema/commerce-collection-products';
import { revenueOpportunities } from '../../database/schema/revenue-opportunities';
import { lockCatalogForWrite, ProductService, type NormalizedProduct } from '../commerce/product.service';
import { CollectionService } from '../commerce/collection.service';
import { IntegrationService } from './integration.service';

/**
 * Row-lock behaviour of Shopify shop/redact erasure against the other writers that touch commerce products, on real
 * Postgres. Every overlap is forced with a held lock and observed in `pg_blocking_pids` — never assumed from a sleep.
 * No AppModule (booting the app would start the webhook poller). Each test uses its own throwaway workspace.
 */
describe('shop/redact erasure row locks (real DB)', { timeout: 120_000 }, () => {
  const database = new DatabaseService({ get: () => process.env.DATABASE_URL } as unknown as ConfigService<never, true>);
  type Client = DatabaseService['client'];
  const workspaceIds: string[] = [];

  /** Every transaction in these tests is bounded, so an unexpected lock wait fails instead of hanging. */
  const bounded = <T>(fn: (tx: Client) => Promise<T>): Promise<T> =>
    database.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '25s'`);
      await tx.execute(sql`set local statement_timeout = '25s'`);
      await tx.execute(sql`set local idle_in_transaction_session_timeout = '60s'`);
      return fn(tx);
    });
  const boundedDatabase = {
    get client() {
      return database.client;
    },
    transaction: bounded,
  } as unknown as DatabaseService;

  const products = new ProductService(boundedDatabase);
  // These tests hold an erasure open on purpose, for longer than a real write is willing to wait.
  products.catalogLockWaitMs = 20_000;
  const erasureService = new (IntegrationService as unknown as new (db: DatabaseService) => IntegrationService)(boundedDatabase);
  erasureService.erasureLockBudgetMs = 20_000;
  const erase = (integrationId: string) => erasureService.eraseIntegrationForShopRedact(integrationId);

  const product = (externalId: string, title: string, at: string): NormalizedProduct => ({
    externalId,
    title,
    sourceUpdatedAt: new Date(at),
    variants: [{ externalId: `${externalId}-v1`, sku: title, price: '1.00', inventoryQuantity: 1, sourceUpdatedAt: new Date(at) }],
  });

  async function seed() {
    const workspaceId = randomUUID();
    const integrationId = randomUUID();
    workspaceIds.push(workspaceId);
    await database.client.insert(workspaces).values({ id: workspaceId, name: 'redact-locking test' });
    await database.client.insert(integrations).values({ id: integrationId, workspaceId, provider: 'shopify', status: 'disconnected' });
    await products.upsertMany(workspaceId, integrationId, 'shopify', [product('p1', 't1', '2026-03-01T10:00:00Z'), product('p2', 't1', '2026-03-01T10:00:00Z')]);
    const collections = new CollectionService(database);
    await collections.upsertMany(workspaceId, integrationId, 'shopify', [{ externalId: 'c1', title: 'c1', sourceUpdatedAt: null }]);
    await collections.upsertCollects(workspaceId, integrationId, 'shopify', [
      { externalId: 'link-j', collectionExternalId: 'c1', productExternalId: 'p1' },
      { externalId: 'link-x', collectionExternalId: 'c1', productExternalId: 'p2' },
    ]);
    const rows = await database.client.select().from(commerceProducts).where(eq(commerceProducts.workspaceId, workspaceId));
    const p1 = rows.find((r) => r.externalId === 'p1')!.id;

    // A canonical customer only this integration references (erasure deletes its opportunities), and one it never touches.
    const [purged, kept] = await database.client.insert(canonicalCustomers).values([{ workspaceId }, { workspaceId }]).returning();
    await database.client.insert(commerceCustomers).values({ workspaceId, integrationId, provider: 'shopify', externalId: 'cust-1', canonicalCustomerId: purged.id });
    const opportunity = (canonicalCustomerId: string) => ({
      workspaceId,
      canonicalCustomerId,
      type: 'cross_sell' as const,
      status: 'new' as const,
      priority: 'low' as const,
      confidence: 50,
      reason: 'test',
      recommendedAction: 'test',
    });
    const [purgedOpportunity] = await database.client.insert(revenueOpportunities).values(opportunity(purged.id)).returning();
    const [keptOpportunity] = await database.client.insert(revenueOpportunities).values(opportunity(kept.id)).returning();
    return { workspaceId, integrationId, p1, purged: purged.id, kept: kept.id, purgedOpportunity: purgedOpportunity.id, keptOpportunity: keptOpportunity.id, opportunity };
  }

  /** Every held lock is released after each test, even a failed one, so nothing is left blocking the next. */
  const heldGates: (() => void)[] = [];
  const running: Promise<unknown>[] = [];
  const gate = () => {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    heldGates.push(open);
    return { open, opened };
  };
  afterEach(async () => {
    heldGates.splice(0).forEach((open) => open());
    await Promise.allSettled(running.splice(0));
  }, 120_000);
  const backendPid = async (tx: Client) => (await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)).rows[0].pid;

  /** Runs `work` in a transaction, then keeps that transaction (and its locks) open until released. */
  async function holding(work: (tx: Client) => Promise<unknown>, then?: (tx: Client) => Promise<unknown>) {
    const release = gate();
    let ready!: (pid: number) => void;
    const reached = new Promise<number>((resolve) => (ready = resolve));
    const done = bounded(async (tx) => {
      const pid = await backendPid(tx);
      await work(tx);
      ready(pid);
      await release.opened;
      await then?.(tx);
    });
    done.catch(() => undefined);
    running.push(done);
    const pid = await Promise.race([reached, done.then(() => Promise.reject(new Error('transaction ended early')))]);
    return { pid, release: release.open, done };
  }

  const lockLinkX = (workspaceId: string) =>
    holding((tx) =>
      tx.select().from(commerceCollectionProducts).where(and(eq(commerceCollectionProducts.workspaceId, workspaceId), eq(commerceCollectionProducts.externalId, 'link-x'))).for('update'),
    );

  /** Waits until some session matching `like` is blocked by `blocker`, and returns that session's pid. */
  async function blockedBy(blocker: number | number[], like: string): Promise<number> {
    const blockers = sql.join([blocker].flat().map((pid) => sql`${pid}::int`), sql`, `);
    for (let attempt = 0; attempt < 80; attempt++) {
      const { rows } = await database.client.execute<{ pid: number }>(
        sql`select pid from pg_stat_activity where pg_blocking_pids(pid) && array[${blockers}] and query ilike ${like}`,
      );
      if (rows.length > 0) return rows[0].pid;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`no session like ${like} ever waited on the blocker; the overlap was not exercised`);
  }

  /** 'ok', or the error code: Postgres (40P01 deadlock, 23503 foreign key, 55P03 row lock not available) or BRAYN's own. */
  const outcome = (promise: Promise<unknown>) => {
    const result = promise.then(
      () => 'ok',
      (error: { code?: string; cause?: { code?: string }; message?: string }) => error.cause?.code ?? error.code ?? `unknown: ${error.message}`,
    );
    running.push(result);
    return result;
  };

  async function remaining(workspaceId: string) {
    const count = async (table: typeof commerceProducts | typeof commerceProductVariants | typeof commerceCollections | typeof commerceCollectionProducts) =>
      (await database.client.select().from(table).where(eq(table.workspaceId, workspaceId))).length;
    return {
      products: await count(commerceProducts),
      variants: await count(commerceProductVariants),
      collections: await count(commerceCollections),
      links: await count(commerceCollectionProducts),
    };
  }
  const ERASED = { products: 0, variants: 0, collections: 0, links: 0 };

  afterAll(async () => {
    for (const table of [revenueOpportunities, commerceCollectionProducts, commerceCollections, commerceProductVariants, commerceProducts, commerceCustomers, canonicalCustomers, integrations]) {
      if (workspaceIds.length) await database.client.delete(table).where(inArray(table.workspaceId, workspaceIds));
    }
    if (workspaceIds.length) await database.client.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    await database.onModuleDestroy();
  }, 120_000);

  describe('which row locks each writer takes', () => {
    /** Can another transaction take this row lock right now? 'ok' or 55P03. */
    const probe = (table: 'commerce_products' | 'commerce_product_variants', workspaceId: string, externalId: string, strength: 'key share' | 'no key update') =>
      outcome(
        bounded((tx) =>
          tx.execute(sql`select 1 from ${sql.raw(table)} where workspace_id = ${workspaceId} and external_id = ${externalId} ${sql.raw(`for ${strength} nowait`)}`),
        ),
      );

    it.each([
      ['a newer', '2026-03-01T11:00:00Z'],
      ['a rejected (older)', '2026-03-01T09:00:00Z'],
    ])('%s product upsert holds a lock that blocks other writers but not foreign-key checks', async (_label, at) => {
      const s = await seed();
      const release = gate();
      let ready!: () => void;
      const reached = new Promise<void>((resolve) => (ready = resolve));
      // The real upsertMany, with its transaction held open after its last statement.
      const heldOpen = {
        transaction: <T>(fn: (tx: Client) => Promise<T>) =>
          bounded(async (tx) => {
            const result = await fn(tx);
            ready();
            await release.opened;
            return result;
          }),
      } as unknown as DatabaseService;
      const writer = new ProductService(heldOpen).upsertMany(s.workspaceId, s.integrationId, 'shopify', [product('p1', 't2', at)]);
      await reached;

      const seen = {
        productKeyShare: await probe('commerce_products', s.workspaceId, 'p1', 'key share'),
        productNoKeyUpdate: await probe('commerce_products', s.workspaceId, 'p1', 'no key update'),
      };
      release.open();
      await writer;
      expect(seen).toEqual({ productKeyShare: 'ok', productNoKeyUpdate: '55P03' });
    });

    it('while erasure is under way it holds product writes of that store only, and locks no product row early', async () => {
      const s = await seed();
      const other = await seed(); // another workspace and integration
      const holder = await lockLinkX(s.workspaceId);
      const erasure = outcome(erase(s.integrationId)); // takes the catalog lock, then waits at the collection links
      const erasurePid = await blockedBy(holder.pid, '%commerce_collection_products%');

      const rowLocks = {
        keyShare: await probe('commerce_products', s.workspaceId, 'p1', 'key share'),
        noKeyUpdate: await probe('commerce_products', s.workspaceId, 'p1', 'no key update'),
      };
      const otherStore = await outcome(products.upsertMany(other.workspaceId, other.integrationId, 'shopify', [product('p1', 't2', '2026-03-01T11:00:00Z')]));
      const sameStore = outcome(products.upsertMany(s.workspaceId, s.integrationId, 'shopify', [product('p1', 't2', '2026-03-01T11:00:00Z')]));
      await blockedBy(erasurePid, '%pg_advisory_xact_lock_shared%');
      holder.release();

      expect({ rowLocks, otherStore, erasure: await erasure, sameStore: await sameStore }).toEqual({
        rowLocks: { keyShare: 'ok', noKeyUpdate: 'ok' },
        otherStore: 'ok',
        erasure: 'ok',
        sameStore: 'ok', // it runs after the erasure and may store data again: the separately tracked open risk
      });
    });

    it('a write held up by an erasure gives up after a bounded wait, stores nothing, and works when retried', async () => {
      const s = await seed();
      const holder = await lockLinkX(s.workspaceId);
      const erasure = outcome(erase(s.integrationId));
      await blockedBy(holder.pid, '%commerce_collection_products%');

      const impatient = new ProductService(boundedDatabase); // the production wait
      const write = () => impatient.upsertMany(s.workspaceId, s.integrationId, 'shopify', [product('p-timeout', 't1', '2026-03-01T10:00:00Z')]);
      const startedAt = Date.now();
      const first = await outcome(write()); // the erasure is still open
      const waitedMs = Date.now() - startedAt;
      const storedMeanwhile = (await database.client.select().from(commerceProducts).where(and(eq(commerceProducts.workspaceId, s.workspaceId), eq(commerceProducts.externalId, 'p-timeout')))).length;
      holder.release();

      // A timed-out erasure lock is reported as the typed busy error (503), not the raw 55P03.
      expect({ first, storedMeanwhile, erasure: await erasure }).toEqual({ first: 'SERVICE_UNAVAILABLE', storedMeanwhile: 0, erasure: 'ok' });
      expect(waitedMs).toBeGreaterThanOrEqual(4_500);
      expect(waitedMs).toBeLessThan(20_000);
      expect(await outcome(write())).toBe('ok');
    });

    it('the wait limit covers only the catalog lock: later row locks in the same write are back on the default', async () => {
      const read = async (tx: Client) => (await tx.execute<{ v: string }>(sql`select current_setting('lock_timeout') as v`)).rows[0].v;
      await database.transaction(async (tx) => {
        const sessionDefault = await read(tx);
        await lockCatalogForWrite(tx, randomUUID(), 1_234);
        expect(await read(tx)).toBe(sessionDefault);
        expect(sessionDefault).not.toBe('1234ms');
      });
    });

    it('erasure waits for a product write already in flight, then removes what it wrote', async () => {
      const s = await seed();
      const release = gate();
      let ready!: (pid: number) => void;
      const reached = new Promise<number>((resolve) => (ready = resolve));
      const heldOpen = {
        transaction: <T>(fn: (tx: Client) => Promise<T>) =>
          bounded(async (tx) => {
            const result = await fn(tx);
            ready(await backendPid(tx));
            await release.opened;
            return result;
          }),
      } as unknown as DatabaseService;
      const writer = outcome(new ProductService(heldOpen).upsertMany(s.workspaceId, s.integrationId, 'shopify', [product('p-late', 't1', '2026-03-01T10:00:00Z')]));
      const writerPid = await reached;
      const erasure = outcome(erase(s.integrationId));
      await blockedBy(writerPid, '%pg_advisory_xact_lock(%');
      release.open();
      expect({ writer: await writer, erasure: await erasure }).toEqual({ writer: 'ok', erasure: 'ok' });
      expect(await remaining(s.workspaceId)).toEqual(ERASED);
    });
  });

  /**
   * The collection writer is one statement: it locks an existing link, is held at a second link, and runs its
   * foreign-key check on products only at the end — while erasure already waits for one of its links.
   */
  async function collectWriterDuringErasure(extra: { externalId: string; productExternalId: string }[], repoint?: string) {
    const s = await seed();
    const holder = await lockLinkX(s.workspaceId);
    let writerPid!: number;
    const writer = outcome(
      bounded(async (tx) => {
        writerPid = await backendPid(tx);
        await new CollectionService({ client: tx } as unknown as DatabaseService).upsertCollects(s.workspaceId, s.integrationId, 'shopify', [
          { externalId: 'link-j', collectionExternalId: 'c1', productExternalId: repoint ?? 'p1' },
          { externalId: 'link-x', collectionExternalId: 'c1', productExternalId: 'p2' },
          ...extra.map((link) => ({ ...link, collectionExternalId: 'c1' })),
        ]);
      }),
    );
    await blockedBy(holder.pid, 'insert into%commerce_collection_products%');
    const erasure = outcome(erase(s.integrationId));
    await blockedBy([writerPid, holder.pid], 'delete from%commerce_collection_products%');
    holder.release();
    return { s, writer: await writer, erasure: await erasure };
  }

  /** The revenue-opportunity writer is a real multi-statement transaction: it holds a row erasure needs, then references a product. */
  async function opportunityWriterDuringErasure(reference: (tx: Client, s: Awaited<ReturnType<typeof seed>>) => Promise<unknown>) {
    const s = await seed();
    const writer = await holding(
      (tx) => tx.update(revenueOpportunities).set({ evidenceAt: new Date() }).where(eq(revenueOpportunities.id, s.purgedOpportunity)),
      (tx) => reference(tx, s),
    );
    const erasure = outcome(erase(s.integrationId));
    await blockedBy(writer.pid, '%revenue_opportunities%');
    writer.release();
    return { s, writer: await outcome(writer.done), erasure: await erasure };
  }

  describe('no deadlock with writers that make foreign-key checks on products', () => {
    it('a collection link re-pointed to another product: writer and erasure both complete', async () => {
      const result = await collectWriterDuringErasure([], 'p2');
      expect({ writer: result.writer, erasure: result.erasure }).toEqual({ writer: 'ok', erasure: 'ok' });
      expect(await remaining(result.s.workspaceId)).toEqual(ERASED);
    });

    it('an existing opportunity re-pointed to a product: writer and erasure both complete', async () => {
      const result = await opportunityWriterDuringErasure((tx, s) =>
        tx.update(revenueOpportunities).set({ evidenceProductId: s.p1 }).where(eq(revenueOpportunities.id, s.keptOpportunity)),
      );
      expect({ writer: result.writer, erasure: result.erasure }).toEqual({ writer: 'ok', erasure: 'ok' });
      expect(await remaining(result.s.workspaceId)).toEqual(ERASED);
      const [kept] = await database.client.select().from(revenueOpportunities).where(eq(revenueOpportunities.id, result.s.keptOpportunity));
      expect(kept.evidenceProductId).toBeNull(); // ON DELETE SET NULL
    });

    it('a foreign-key holder at the product delete and a queued product writer: no deadlock', async () => {
      const s = await seed();
      const holder = await lockLinkX(s.workspaceId);
      const erasure = outcome(erase(s.integrationId));
      const erasurePid = await blockedBy(holder.pid, '%commerce_collection_products%');
      // A foreign-key check on p1 that stays uncommitted (KEY SHARE) …
      const referencer = await holding((tx) => tx.insert(revenueOpportunities).values({ ...s.opportunity(s.kept), type: 'upsell', evidenceProductId: s.p1 }));
      // … and a product writer queued behind the erasure.
      const writer = outcome(products.upsertMany(s.workspaceId, s.integrationId, 'shopify', [product('p1', 't2', '2026-03-01T11:00:00Z')]));
      await blockedBy(erasurePid, '%pg_advisory_xact_lock_shared%');

      holder.release();
      await blockedBy(referencer.pid, 'delete from%commerce_products%'); // the delete really met the foreign-key lock
      referencer.release();

      expect({ referencer: await outcome(referencer.done), erasure: await erasure, writer: await writer }).toEqual({ referencer: 'ok', erasure: 'ok', writer: 'ok' });
      // The queued writer runs after the erasure and may re-create the product: the separately tracked open risk
      // (writers are not fenced against an erased store), not something row-lock strength can solve.
    });
  });

  describe('a product created while erasure is already running', () => {
    it('then updated by a second writer: no deadlock with the erasure', async () => {
      const s = await seed();
      const holder = await lockLinkX(s.workspaceId);
      const erasure = outcome(erase(s.integrationId)); // has taken its locks, now waits at the collection links
      const erasurePid = await blockedBy(holder.pid, '%commerce_collection_products%');

      let firstSettled = false;
      const first = outcome(products.upsertMany(s.workspaceId, s.integrationId, 'shopify', [product('p3', 't1', '2026-03-01T10:00:00Z')])).then((r) => {
        firstSettled = true;
        return r;
      });
      // Either the first writer gets through (a product erasure has not locked now exists) or it is made to wait.
      let queued = false;
      for (let attempt = 0; attempt < 80 && !firstSettled && !queued; attempt++) {
        const { rows } = await database.client.execute(sql`select 1 from pg_stat_activity where ${erasurePid}::int = any(pg_blocking_pids(pid)) and query ilike '%pg_advisory%'`);
        queued = rows.length > 0;
        if (!queued) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      expect(firstSettled || queued).toBe(true);

      let second: Promise<string> = Promise.resolve('ok');
      if (!queued) {
        expect(await first).toBe('ok');
        // The second writer holds the new product's row lock, paused before it writes the variant.
        const release = gate();
        let ready!: (pid: number) => void;
        const reached = new Promise<number>((resolve) => (ready = resolve));
        const pausing = {
          transaction: <T>(fn: (tx: Client) => Promise<T>) =>
            bounded((tx) =>
              fn(
                new Proxy(tx, {
                  get(target, key) {
                    const value = Reflect.get(target, key) as unknown;
                    if (key !== 'insert') return typeof value === 'function' ? value.bind(target) : value;
                    return (table: unknown) =>
                      table !== commerceProductVariants
                        ? target.insert(table as typeof commerceProducts)
                        : {
                            values: (rows: never) => ({
                              onConflictDoUpdate: async (config: never) => {
                                ready(await backendPid(target));
                                await release.opened;
                                await target.insert(commerceProductVariants).values(rows).onConflictDoUpdate(config);
                              },
                            }),
                          };
                  },
                }),
              ),
            ),
        } as unknown as DatabaseService;
        second = outcome(new ProductService(pausing).upsertMany(s.workspaceId, s.integrationId, 'shopify', [product('p3', 't2', '2026-03-01T11:00:00Z')]));
        const secondPid = await reached;
        holder.release(); // erasure deletes links and variants, then needs the new product's row
        await blockedBy(secondPid, 'delete from%commerce_products%');
        release.open();
      } else {
        holder.release();
      }

      expect({ first: await first, second: await second, erasure: await erasure }).toEqual({ first: 'ok', second: 'ok', erasure: 'ok' });
    });
  });

  /**
   * A writer that ADDS a row during erasure is a separate, older race: erasure's earlier delete cannot see the new row,
   * so its later parent delete fails the foreign key. This happens with or without the product lock. What must hold:
   * never a deadlock, the failed erasure leaves nothing half-done, and running it again completes.
   */
  describe('a writer adding a referencing row mid-erasure (pre-existing race)', () => {
    const checkRolledBackThenRetried = async (s: Awaited<ReturnType<typeof seed>>) => {
      expect(await remaining(s.workspaceId)).toMatchObject({ products: 2, variants: 2, collections: 1 });
      const [opportunity] = await database.client.select().from(revenueOpportunities).where(eq(revenueOpportunities.id, s.purgedOpportunity));
      expect(opportunity).toBeDefined(); // the customer purge inside the same transaction was rolled back too
      const customers = await database.client.select().from(commerceCustomers).where(eq(commerceCustomers.workspaceId, s.workspaceId));
      expect(customers).toHaveLength(1);
      expect(await outcome(erase(s.integrationId))).toBe('ok');
      expect(await remaining(s.workspaceId)).toEqual(ERASED);
    };

    it('new collection link: the writer commits, erasure fails the foreign key, rolls back fully and succeeds on retry', async () => {
      const result = await collectWriterDuringErasure([{ externalId: 'link-new', productExternalId: 'p2' }]);
      expect({ writer: result.writer, erasure: result.erasure }).toEqual({ writer: 'ok', erasure: '23503' });
      await checkRolledBackThenRetried(result.s);
    });

    it('new opportunity: the writer commits, erasure fails the foreign key, rolls back fully and succeeds on retry', async () => {
      const result = await opportunityWriterDuringErasure((tx, s) =>
        tx.insert(revenueOpportunities).values({ ...s.opportunity(s.purged), type: 'upsell', evidenceProductId: s.p1 }),
      );
      expect({ writer: result.writer, erasure: result.erasure }).toEqual({ writer: 'ok', erasure: '23503' });
      await checkRolledBackThenRetried(result.s);
    });
  });
});
