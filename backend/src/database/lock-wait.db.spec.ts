import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import type { ConfigService } from '@nestjs/config';
import { DatabaseService } from './database.service';
import { LockBudget, LockBusyError, lockWithin } from './lock-wait';

/** The bounded lock acquisition helper on real Postgres: advisory locks only, no rows are read or written. */
describe('lockWithin (real DB)', { timeout: 60_000 }, () => {
  const database = new DatabaseService({ get: () => process.env.DATABASE_URL } as unknown as ConfigService<never, true>);
  type Client = DatabaseService['client'];
  const releases: (() => Promise<void>)[] = [];

  afterEach(async () => {
    await Promise.all(releases.splice(0).map((release) => release()));
  });
  afterAll(async () => {
    await database.onModuleDestroy();
  });

  const take = (tx: Client, key: string) => () => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const timeoutSetting = async (client: Client) => (await client.execute<{ v: string }>(sql`select current_setting('lock_timeout') as v`)).rows[0]!.v;
  const setLocal = (tx: Client, value: string) => tx.execute(sql`select set_config('lock_timeout', ${value}, true)`);

  /** Holds `key` from a second connection; lets go on release, or after `forMs`. */
  async function hold(key: string, forMs = 15_000) {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    let locked!: () => void;
    const reached = new Promise<void>((resolve) => (locked = resolve));
    const done = database.transaction(async (tx) => {
      await take(tx, key)();
      locked();
      const timer = setTimeout(open, forMs);
      await opened;
      clearTimeout(timer);
    });
    await reached;
    const release = async () => {
      open();
      await done;
    };
    releases.push(release);
    return release;
  }

  it('restores the previous setting after acquiring: unset, looser and stricter alike', async () => {
    await database.transaction(async (tx) => {
      const unset = await timeoutSetting(tx);
      await lockWithin(tx, 1_234, 'test', take(tx, randomUUID()));
      expect(await timeoutSetting(tx)).toBe(unset);
      for (const previous of ['20s', '700ms']) {
        await setLocal(tx, previous);
        await lockWithin(tx, 1_234, 'test', take(tx, randomUUID()));
        expect(await timeoutSetting(tx)).toBe(previous);
      }
    });
  });

  it('applies its limit while acquiring, and never loosens a stricter one', async () => {
    const during = async (previous: string, limitMs: number) =>
      database.transaction(async (tx) => {
        await setLocal(tx, previous);
        let seen = '';
        await lockWithin(tx, limitMs, 'test', async () => {
          seen = await timeoutSetting(tx);
        });
        return seen;
      });
    expect(await during('0', 5_000)).toBe('5s');
    expect(await during('20s', 5_000)).toBe('5s');
    expect(await during('700ms', 5_000)).toBe('700ms');

    const key = randomUUID();
    await hold(key);
    const startedAt = Date.now();
    await expect(
      database.transaction(async (tx) => {
        await setLocal(tx, '700ms');
        await lockWithin(tx, 10_000, 'test', take(tx, key));
      }),
    ).rejects.toBeInstanceOf(LockBusyError);
    expect(Date.now() - startedAt).toBeLessThan(9_000);
  });

  it('a failed acquisition surfaces as LockBusyError (not 25P02), rolls back, and leaves the connection clean', async () => {
    const key = randomUUID();
    const release = await hold(key);
    const before = await timeoutSetting(database.client);
    const error = await database
      .transaction(async (tx) => {
        await lockWithin(tx, 500, 'test', take(tx, key));
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(error).toBeInstanceOf(LockBusyError);
    expect((error as LockBusyError).getStatus()).toBe(503);
    expect(await timeoutSetting(database.client)).toBe(before);
    await release();
    await database.transaction((tx) => lockWithin(tx, 500, 'test', take(tx, key)).then(() => undefined));
  });

  it('logs each timeout as one structured line with a running count and no lock key or ids', async () => {
    const key = randomUUID();
    await hold(key);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (let i = 0; i < 2; i++) {
      await expect(database.transaction((tx) => lockWithin(tx, 300, 'log-test', take(tx, key)))).rejects.toBeInstanceOf(LockBusyError);
    }
    const lines = log.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('Lock wait timed out'));
    log.mockRestore();
    expect(lines.map((line) => JSON.parse(line))).toMatchObject([
      { level: 'warn', context: 'LockWait', lock: 'log-test', limitMs: 300, occurrences: 1, waitedMs: expect.any(Number) },
      { lock: 'log-test', occurrences: 2 },
    ]);
    expect(lines.join('')).not.toContain(key);
  });

  it('passes every other database error through unchanged', async () => {
    await expect(
      database.transaction((tx) => lockWithin(tx, 500, 'test', () => tx.execute(sql`select 1 / 0`)).then(() => undefined)),
    ).rejects.toMatchObject({ code: '22012' });
  });

  it('shares one wait budget across several locks', async () => {
    const [first, second] = [randomUUID(), randomUUID()];
    const releaseFirst = await hold(first);
    await hold(second);
    const budget = new LockBudget(3_000);
    let waitedOnFirst = 0;
    let secondStarted = 0;
    await expect(
      database.transaction(async (tx) => {
        await lockWithin(tx, budget, 'test', () => {
          // The first lock frees 1.5 s after this acquisition starts, so the wait does not depend on test latency.
          setTimeout(() => void releaseFirst(), 1_500);
          return take(tx, first)();
        });
        waitedOnFirst = 3_000 - budget.remainingMs;
        secondStarted = Date.now();
        await lockWithin(tx, budget, 'test', take(tx, second));
      }),
    ).rejects.toBeInstanceOf(LockBusyError);
    expect(waitedOnFirst).toBeGreaterThan(500);
    // The second lock only gets what the first one left, not a fresh 3 seconds.
    expect(Date.now() - secondStarted).toBeLessThan(3_000 - waitedOnFirst + 1_200);
  });

  it('a spent budget still takes a free lock and never turns into an unlimited wait', async () => {
    const budget = new LockBudget(0);
    await database.transaction((tx) => lockWithin(tx, budget, 'test', take(tx, randomUUID())).then(() => undefined));
    const key = randomUUID();
    await hold(key);
    const startedAt = Date.now();
    await expect(
      database.transaction((tx) => lockWithin(tx, budget, 'test', take(tx, key)).then(() => undefined)),
    ).rejects.toBeInstanceOf(LockBusyError);
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });
});
