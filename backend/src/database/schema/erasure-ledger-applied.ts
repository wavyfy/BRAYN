import { bigint, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const erasureLedgerAppliedSources = ['live', 'replay'] as const;

/**
 * Which erasure-ledger entries are in effect in THIS database. A row is written in the same transaction as the
 * erasure it records (see ErasureLedgerService), so after a point-in-time restore the marker and the erasure are both
 * present or both gone: an entry in the external ledger without a marker here is an erasure this database lost (or
 * one that never committed) and must be replayed before the application serves traffic.
 *
 * No foreign keys on purpose: markers must survive the deletion of the rows they talk about, and a replay may run for
 * a workspace that no longer exists.
 */
export const erasureLedgerApplied = pgTable(
  'erasure_ledger_applied',
  {
    eventId: text('event_id').primaryKey(),
    workspaceId: uuid('workspace_id').notNull(),
    kind: text('kind').notNull(),
    /** The entry's ledger seq. A marker whose seq/event the ledger no longer has means the ledger lost its tail. */
    seq: bigint('seq', { mode: 'number' }),
    source: text('source', { enum: erasureLedgerAppliedSources }).notNull(),
    /** Why a replay recorded the entry without an effect (e.g. `subject_absent`); null when the erasure ran. */
    note: text('note'),
    appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('erasure_ledger_applied_workspace_idx').on(table.workspaceId)],
);
