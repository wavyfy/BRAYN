import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { eq, inArray } from 'drizzle-orm';
import type { Pool } from 'pg';
import { DatabaseModule } from '../../database/database.module';
import { DatabaseService } from '../../database/database.service';
import { LockBusyError } from '../../database/lock-wait';
import { loadConfiguration } from '../../config/configuration';
import type { Env } from '../../config/env.schema';
import { workspaces } from '../../database/schema/workspaces';
import { erasedCustomerIdentifiers } from '../../database/schema/erased-customer-identifiers';
import { ErasedIdentifierService, emailIdentifier } from './erased-identifier.service';
import { lockCatalogForErasure, lockCatalogForWrite } from './product.service';

const poolOf = (service: DatabaseService): Pool => (service as unknown as { connect(): { pool: Pool } }).connect().pool;

/**
 * Every erasure-lock wait is bounded (person erasure, shop redaction, ingestion writers), keeps its ordering and
 * tenant isolation, rolls back cleanly, and never strands pooled connections. Needs a disposable local Postgres.
 */
describe('Erasure lock bounds (real DB)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let erased: ErasedIdentifierService;
  const wsA = randomUUID();
  const wsB = randomUUID();
  const SECRET = 'c'.repeat(64);

  /** Holds a transaction open (and whatever lock `take` acquired) until `release()`. */
  async function hold(take: (tx: Parameters<Parameters<DatabaseService['transaction']>[0]>[0]) => Promise<unknown>) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let ready!: () => void;
    const acquired = new Promise<void>((resolve) => (ready = resolve));
    const done = db.transaction(async (tx) => {
      await take(tx);
      ready();
      await gate;
    });
    await acquired;
    return { release: () => release(), done };
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [ConfigModule.forRoot({ isGlobal: true, load: [loadConfiguration] }), DatabaseModule] }).compile();
    db = moduleRef.get(DatabaseService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this test requires a disposable database.');
    const host = new URL(poolOf(db).options.connectionString as string).hostname;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new Error(`Refusing to run against ${host}: not a local disposable database.`);
    erased = new ErasedIdentifierService({ get: (key: string) => (key === 'ERASURE_HMAC_SECRET' ? SECRET : undefined) } as unknown as ConfigService<Env, true>);
    await db.client.insert(workspaces).values([
      { id: wsA, name: 'Lock Bounds A' },
      { id: wsB, name: 'Lock Bounds B' },
    ]);
  });

  afterAll(async () => {
    if (db?.isConfigured()) {
      await db.client.delete(erasedCustomerIdentifiers).where(inArray(erasedCustomerIdentifiers.workspaceId, [wsA, wsB]));
      await db.client.delete(workspaces).where(inArray(workspaces.id, [wsA, wsB]));
    }
    await moduleRef?.close();
  });

  const timed = async (fn: () => Promise<unknown>) => {
    const started = Date.now();
    const error = await fn().then(() => undefined, (e: unknown) => e);
    return { error, ms: Date.now() - started };
  };

  it('a writer (shared) waits a bounded time behind a person erasure (exclusive), writes nothing, and succeeds once it commits', async () => {
    const erasure = await hold((tx) => erased.lockExclusive(tx, wsA));
    const { error, ms } = await timed(() =>
      db.transaction(async (tx) => {
        await erased.record(tx, wsB, [emailIdentifier('rollback-probe@example.com')!]); // a write BEFORE the lock...
        await erased.lockShared(tx, wsA, 400); // ...that must be rolled back when the lock times out
      }),
    );
    expect(error).toBeInstanceOf(LockBusyError);
    expect(ms).toBeLessThan(3000);
    expect(await db.client.select().from(erasedCustomerIdentifiers).where(eq(erasedCustomerIdentifiers.workspaceId, wsB))).toHaveLength(0);

    erasure.release();
    await erasure.done;
    await expect(db.transaction((tx) => erased.lockShared(tx, wsA, 400))).resolves.toBeUndefined();
  });

  it('a person erasure (exclusive) waits a bounded time behind an in-flight writer, then runs after it commits', async () => {
    const writer = await hold((tx) => erased.lockShared(tx, wsA));
    const { error, ms } = await timed(() => db.transaction((tx) => erased.lockExclusive(tx, wsA, 400)));
    expect(error).toBeInstanceOf(LockBusyError);
    expect(ms).toBeLessThan(3000);
    writer.release();
    await writer.done;
    await expect(db.transaction((tx) => erased.lockExclusive(tx, wsA, 400))).resolves.toBeUndefined();
  });

  it('ordering: a queued erasure still blocks LATER writers (no starvation of the erasure), and they too give up within their bound', async () => {
    const early = await hold((tx) => erased.lockShared(tx, wsA));
    const erasure = db.transaction((tx) => erased.lockExclusive(tx, wsA, 5000)); // queued behind `early`
    await new Promise((resolve) => setTimeout(resolve, 200));
    const late = await timed(() => db.transaction((tx) => erased.lockShared(tx, wsA, 400)));
    expect(late.error).toBeInstanceOf(LockBusyError); // queued exclusive is ahead of it
    early.release();
    await early.done;
    await expect(erasure).resolves.toBeUndefined(); // the erasure got through once the early writer committed
  });

  it('tenant isolation: an erasure of workspace A never delays workspace B', async () => {
    const erasure = await hold((tx) => erased.lockExclusive(tx, wsA));
    const { error, ms } = await timed(() => db.transaction((tx) => erased.lockShared(tx, wsB, 400)));
    expect(error).toBeUndefined();
    expect(ms).toBeLessThan(400);
    erasure.release();
    await erasure.done;
  });

  it('catalog erasure waits a bounded time behind a product write and vice versa', async () => {
    const integrationId = randomUUID();
    const write = await hold((tx) => lockCatalogForWrite(tx, integrationId, 400));
    expect((await timed(() => db.transaction((tx) => lockCatalogForErasure(tx, integrationId, 400)))).error).toBeInstanceOf(LockBusyError);
    write.release();
    await write.done;

    const erasure = await hold((tx) => lockCatalogForErasure(tx, integrationId, 400));
    expect((await timed(() => db.transaction((tx) => lockCatalogForWrite(tx, integrationId, 400)))).error).toMatchObject({ code: '55P03' });
    erasure.release();
    await erasure.done;
  });

  it('pool exhaustion: a flood of blocked writers all give up in time, free every connection, and the pool serves queries again', async () => {
    const pool = poolOf(db);
    const erasure = await hold((tx) => erased.lockExclusive(tx, wsA));
    const flood = Array.from({ length: (pool.options.max ?? 10) + 5 }, () => timed(() => db.transaction((tx) => erased.lockShared(tx, wsA, 300))));
    const results = await Promise.all(flood);
    expect(results.every((r) => r.error instanceof LockBusyError || /timeout exceeded when trying to connect/.test(String((r.error as Error)?.message)))).toBe(true);
    expect(Math.max(...results.map((r) => r.ms))).toBeLessThan(15_000);
    erasure.release();
    await erasure.done;

    expect(pool.waitingCount).toBe(0);
    await expect(db.ping()).resolves.toBeUndefined();
    await expect(db.transaction((tx) => erased.lockShared(tx, wsA, 400))).resolves.toBeUndefined();
  });
});
