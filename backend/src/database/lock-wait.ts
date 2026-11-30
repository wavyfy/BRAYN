import { sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { HttpStatus } from '@nestjs/common';
import { AppError } from '../common/errors/app-error';
import { ErrorCode } from '../common/errors/error-codes';
import { StructuredLoggerService } from '../common/logging/structured-logger.service';

/**
 * Bounded waits for the erasure advisory locks. Every acquisition of `catalog-erasure:` or `customer-erasure:` goes
 * through `lockWithin`, so no caller can wait for one without a limit.
 */

/** Writers: webhook processing, imports, sync, reconciliation. */
export const WRITER_LOCK_WAIT_MS = 5_000;
/** Merchant person erasure (a dashboard request). */
export const MERCHANT_ERASURE_LOCK_WAIT_MS = 5_000;
/** Public website identity events. */
export const WEBSITE_LOCK_WAIT_MS = 3_000;
/** Total lock waiting one Shopify shop/redact delivery may spend, across every lock it takes. */
export const ERASURE_LOCK_BUDGET_MS = 3_000;

/** The lock stayed busy for the whole wait. Nothing was written by the transaction that asked for it; retry later. */
export class LockBusyError extends AppError {
  constructor(public readonly lock: string) {
    super(ErrorCode.SERVICE_UNAVAILABLE, 'This data is temporarily busy. Please try again shortly.', HttpStatus.SERVICE_UNAVAILABLE);
  }
}

/** Waiting time shared by several lock acquisitions. Only time spent acquiring is charged to it. */
export class LockBudget {
  constructor(public remainingMs: number = ERASURE_LOCK_BUDGET_MS) {}
}

const logger = new StructuredLoggerService();
/** Per-process timeouts by lock name, written into each log line so occurrences can be counted. */
const timeouts = new Map<string, number>();

/**
 * Runs `acquire` (one lock statement) with `lock_timeout` set to at most `limit`, inside the transaction `tx`.
 * - A stricter limit already in force is kept.
 * - After success the previous setting is put back, so the limit covers this lock only.
 * - After a failure the transaction is aborted: nothing more is sent on it, and its rollback restores the setting.
 * Postgres 55P03 becomes `LockBusyError`; every other error passes through unchanged.
 */
export async function lockWithin(
  tx: Pick<NodePgDatabase, 'execute'>,
  limit: number | LockBudget,
  lock: string,
  acquire: () => Promise<unknown>,
): Promise<void> {
  const budget = typeof limit === 'number' ? undefined : limit;
  // Never 0: Postgres reads lock_timeout 0 as "wait forever". A spent budget still takes a lock that is free.
  const limitMs = Math.max(1, Math.floor(typeof limit === 'number' ? limit : limit.remainingMs));
  // One statement reads the limit in force (milliseconds, 0 = none) and tightens it only if ours is stricter.
  const current = await tx.execute(sql`
    select setting,
      case when setting::bigint = 0 or ${limitMs}::bigint < setting::bigint
        then set_config('lock_timeout', ${`${limitMs}ms`}, true) end
    from pg_settings where name = 'lock_timeout'`);
  const previousMs = Number((current.rows[0] as { setting: string }).setting);
  const tighten = previousMs === 0 || limitMs < previousMs;

  const startedAt = Date.now();
  try {
    await acquire();
  } catch (error) {
    if ((error as { code?: unknown }).code !== '55P03') throw error;
    const occurrences = (timeouts.get(lock) ?? 0) + 1;
    timeouts.set(lock, occurrences);
    logger.event('warn', 'Lock wait timed out', 'LockWait', {
      lock,
      limitMs: tighten ? limitMs : previousMs,
      waitedMs: Date.now() - startedAt,
      occurrences,
    });
    throw new LockBusyError(lock);
  }
  if (budget) budget.remainingMs = Math.max(0, budget.remainingMs - (Date.now() - startedAt));

  if (tighten) {
    await tx.execute(sql`select set_config('lock_timeout', ${`${previousMs}ms`}, true)`);
  }
}
