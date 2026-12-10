import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { DatabaseService } from './database.service';

/**
 * DatabaseService.transaction against a REAL Postgres: commit, rollback, killed-connection and pool-leak behaviour.
 * Runs only against a loopback database (the CI service container or a local disposable one) — it refuses anything else.
 */
describe('DatabaseService.transaction (real DB)', { timeout: 60_000 }, () => {
  let service: DatabaseService;
  let pool: Pool;
  const table = `tx_lifecycle_${Date.now()}`;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      providers: [DatabaseService],
    }).compile();
    service = moduleRef.get(DatabaseService);
    pool = (service as unknown as { connect(): { pool: Pool } }).connect().pool;
    const target = new URL(pool.options.connectionString as string);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
      throw new Error(`Refusing to run: database host is ${target.hostname}, not a local disposable test database.`);
    }
    await service.client.execute(sql.raw(`create table ${table} (id int primary key)`));
  });

  afterAll(async () => {
    await service.client.execute(sql.raw(`drop table if exists ${table}`));
    await service.onModuleDestroy();
  });

  const rows = async () => (await service.client.execute(sql.raw(`select id from ${table} order by id`))).rows.map((row) => Number(row.id));

  it('commits on success and returns the callback result; the client goes back to the pool', async () => {
    const before = pool.totalCount;
    const result = await service.transaction(async (tx) => {
      await tx.execute(sql.raw(`insert into ${table} values (1)`));
      return 'done';
    });
    expect(result).toBe('done');
    expect(await rows()).toEqual([1]);
    expect(pool.totalCount).toBeLessThanOrEqual(Math.max(before, 1));
    expect(pool.waitingCount).toBe(0);
  });

  it('rolls back and surfaces the original error when the callback throws; the connection is reused, not destroyed', async () => {
    await service.transaction(async () => 'warm');
    const total = pool.totalCount;
    await expect(
      service.transaction(async (tx) => {
        await tx.execute(sql.raw(`insert into ${table} values (2)`));
        throw new Error('business rule');
      }),
    ).rejects.toThrow('business rule');
    expect(await rows()).toEqual([1]);
    expect(pool.totalCount).toBe(total); // release(false): healthy client kept
  });

  it('a database error inside the callback (failed statement) rolls back the whole transaction', async () => {
    await expect(
      service.transaction(async (tx) => {
        await tx.execute(sql.raw(`insert into ${table} values (3)`));
        await tx.execute(sql.raw(`insert into ${table} values (1)`)); // duplicate key
      }),
    ).rejects.toThrow();
    expect(await rows()).toEqual([1]);
  });

  it('a connection killed mid-transaction fails the call, destroys that client, and the pool keeps working with no leak', async () => {
    const idleBefore = pool.idleCount;
    await expect(
      service.transaction(async (tx) => {
        await tx.execute(sql.raw(`insert into ${table} values (4)`));
        const pid = (await tx.execute(sql`select pg_backend_pid() as pid`)).rows[0]!.pid as number;
        // Another connection terminates this transaction's backend.
        await service.client.execute(sql`select pg_terminate_backend(${pid})`);
        await tx.execute(sql.raw(`insert into ${table} values (5)`));
      }),
    ).rejects.toThrow();

    expect(await rows()).toEqual([1]);
    // Nothing is still checked out: every client is either idle or gone.
    expect(pool.totalCount - pool.idleCount).toBe(0);
    expect(pool.waitingCount).toBe(0);
    await expect(service.transaction(async () => 'recovered')).resolves.toBe('recovered');
    expect(pool.idleCount).toBeGreaterThanOrEqual(Math.min(idleBefore, 1));
  });

  it('many failing transactions in a row never leak a client (pool never exhausts)', async () => {
    const max = pool.options.max ?? 10;
    for (let i = 0; i < max * 3; i++) {
      await service.transaction(async () => {
        throw new Error('boom');
      }).catch(() => undefined);
    }
    expect(pool.totalCount - pool.idleCount).toBe(0);
    await expect(service.transaction(async () => 'still works')).resolves.toBe('still works');
  });
});
