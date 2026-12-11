import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/**
 * Lets a caller add writes to an erasure's own transaction, so they commit (or roll back) together with the erasure.
 * Used by the erasure ledger to record "this ledger entry is applied in this database" atomically with the effect:
 * after a point-in-time restore the marker and the effect are either both present or both gone.
 */
export interface ErasureTransactionOptions {
  inTransaction?: (tx: NodePgDatabase) => Promise<void>;
}

/** Runs `body`, then the caller's hook, in the same transaction `tx`. */
export async function runThenHook<T>(tx: NodePgDatabase, options: ErasureTransactionOptions, body: () => Promise<T>): Promise<T> {
  const result = await body();
  await options.inTransaction?.(tx);
  return result;
}
