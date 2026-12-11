import { Pool } from 'pg';
import {
  GENESIS_HASH,
  entryHash,
  sameEntry,
  validateEntry,
  type ErasureLedgerEntry,
  type StoredErasureLedgerEntry,
} from './erasure-ledger.entry';

/**
 * Where the erasure ledger lives. It must sit OUTSIDE the primary database's restore boundary: a point-in-time restore
 * of the primary database must not be able to roll the ledger back.
 */
export interface ErasureLedgerSink {
  /**
   * False for the process-local test ledger: it is gone after a restart, so there is nothing to reconcile against and
   * no applied markers are written for it (they would only look like a truncated ledger to a durable one later).
   */
  readonly durable: boolean;
  /** Appends `entry`, or returns the stored one if its eventId is already there with the same content. */
  append(entry: ErasureLedgerEntry): Promise<StoredErasureLedgerEntry>;
  /** Every entry in seq order. */
  readAll(): Promise<StoredErasureLedgerEntry[]>;
  /** Records that the entry's effect committed in the primary database. Idempotent. */
  confirm(eventId: string): Promise<void>;
  /** Event ids with a confirmation. */
  readConfirmations(): Promise<Set<string>>;
  close(): Promise<void>;
}

export interface LedgerHead {
  seq: number;
  entryHash: string;
}

/**
 * The ledger head, recorded in a THIRD store, independent of both the primary database and the ledger. A ledger whose
 * tail was cut (or rolled back by a restore of the ledger store) no longer reaches the latest checkpoint.
 */
export interface LedgerHeadCheckpointStore {
  record(head: LedgerHead): Promise<void>;
  /** The highest checkpoint, or null if none was ever recorded. */
  latest(): Promise<LedgerHead | null>;
  close(): Promise<void>;
}

export class ErasureLedgerConflictError extends Error {
  constructor(eventId: string) {
    super(`Erasure-ledger event ${eventId} already exists with different content.`);
  }
}

/** Process-local ledger for tests. `failNext` simulates an unavailable store. */
export class InMemoryErasureLedgerSink implements ErasureLedgerSink {
  readonly durable = false;
  private readonly entries: StoredErasureLedgerEntry[] = [];
  private readonly confirmations = new Set<string>();
  failNext = 0;

  async append(entry: ErasureLedgerEntry): Promise<StoredErasureLedgerEntry> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('erasure ledger unavailable (simulated)');
    }
    validateEntry(entry);
    const existing = this.entries.find((stored) => stored.eventId === entry.eventId);
    if (existing) {
      if (!sameEntry(existing, entry)) throw new ErasureLedgerConflictError(entry.eventId);
      return structuredClone(existing);
    }
    const prevHash = this.entries.at(-1)?.entryHash ?? GENESIS_HASH;
    const stored = { ...structuredClone(entry), seq: this.entries.length + 1, prevHash, entryHash: entryHash(prevHash, entry) };
    this.entries.push(stored);
    return structuredClone(stored);
  }

  async readAll(): Promise<StoredErasureLedgerEntry[]> {
    return structuredClone(this.entries);
  }

  async confirm(eventId: string): Promise<void> {
    this.confirmations.add(eventId);
  }

  async readConfirmations(): Promise<Set<string>> {
    return new Set(this.confirmations);
  }

  /** Test hook: what an attacker or a bad restore of the ledger store could do. */
  tamper(mutate: (entries: StoredErasureLedgerEntry[]) => void): void {
    mutate(this.entries);
  }

  async close(): Promise<void> {}
}

export class InMemoryHeadCheckpointStore implements LedgerHeadCheckpointStore {
  private best: LedgerHead | null = null;

  async record(head: LedgerHead): Promise<void> {
    if (!this.best || head.seq > this.best.seq) this.best = { ...head };
  }

  async latest(): Promise<LedgerHead | null> {
    return this.best ? { ...this.best } : null;
  }

  async close(): Promise<void> {}
}

/** Rejects UPDATE, DELETE and TRUNCATE on `table`, so the store itself keeps it append-only. */
const appendOnly = (table: string) => `
create or replace function ${table}_append_only() returns trigger language plpgsql as $$
begin
  raise exception '${table} is append-only';
end $$;
drop trigger if exists ${table}_no_update_delete on ${table};
create trigger ${table}_no_update_delete before update or delete on ${table}
  for each row execute function ${table}_append_only();
drop trigger if exists ${table}_no_truncate on ${table};
create trigger ${table}_no_truncate before truncate on ${table}
  for each statement execute function ${table}_append_only();
`;

const LEDGER_SCHEMA_SQL = `
create table if not exists erasure_ledger (
  seq bigint primary key,
  event_id text not null unique,
  recorded_at timestamptz not null,
  body jsonb not null,
  prev_hash text not null,
  entry_hash text not null
);
${appendOnly('erasure_ledger')}
create table if not exists erasure_ledger_confirmations (
  event_id text primary key,
  confirmed_at timestamptz not null default now()
);
${appendOnly('erasure_ledger_confirmations')}
`;

const CHECKPOINT_SCHEMA_SQL = `
create table if not exists erasure_ledger_head (
  seq bigint primary key,
  entry_hash text not null,
  recorded_at timestamptz not null default now()
);
${appendOnly('erasure_ledger_head')}
`;

interface Row {
  seq: string;
  event_id: string;
  recorded_at: Date;
  body: ErasureLedgerEntry['body'];
  prev_hash: string;
  entry_hash: string;
}

const toEntry = (row: Row): StoredErasureLedgerEntry => ({
  seq: Number(row.seq),
  eventId: row.event_id,
  recordedAt: row.recorded_at.toISOString(),
  body: row.body,
  prevHash: row.prev_hash,
  entryHash: row.entry_hash,
});

export interface PostgresStoreOptions {
  /** Statement and connect timeout. Shopify gives a compliance delivery 5 s in total, so the default is 2 s. */
  timeoutMs?: number;
}

/** A small pool to a store that is refused when it is one of `forbidden` (same host, port and database). */
function independentPool(url: string, forbidden: Array<string | undefined>, label: string, options: PostgresStoreOptions): Pool {
  for (const other of forbidden) {
    if (other && sameDatabase(url, other)) {
      throw new Error(`${label} must be stored independently of the application database and of the other ledger stores.`);
    }
  }
  const timeout = options.timeoutMs ?? 2_000;
  const pool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: timeout, statement_timeout: timeout });
  // An idle-client error must not crash the process; the next call fails and the caller decides (fail closed or log).
  pool.on('error', () => undefined);
  return pool;
}

/**
 * Ledger in a PostgreSQL database that is NOT the application database. Appends are serialized with a
 * transaction-scoped advisory lock so the hash chain has no forks. `recordedAt` is normalized to
 * `Date.toISOString()` before hashing so a read-back (timestamptz) verifies.
 */
export class PostgresErasureLedgerSink implements ErasureLedgerSink {
  readonly durable = true;
  private readonly pool: Pool;
  private schemaReady: Promise<void> | undefined;

  constructor(ledgerUrl: string, applicationDatabaseUrl: string | undefined, options: PostgresStoreOptions = {}) {
    this.pool = independentPool(ledgerUrl, [applicationDatabaseUrl], 'ERASURE_LEDGER_DATABASE_URL', options);
  }

  private ensureSchema(): Promise<void> {
    this.schemaReady ??= this.pool.query(LEDGER_SCHEMA_SQL).then(
      () => undefined,
      (error: unknown) => {
        this.schemaReady = undefined;
        throw error;
      },
    );
    return this.schemaReady;
  }

  async append(input: ErasureLedgerEntry): Promise<StoredErasureLedgerEntry> {
    validateEntry(input);
    const entry: ErasureLedgerEntry = { ...input, recordedAt: new Date(input.recordedAt).toISOString() };
    await this.ensureSchema();
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query(`select pg_advisory_xact_lock(hashtextextended('brayn-erasure-ledger-append', 0))`);
      const existing = await client.query<Row>('select * from erasure_ledger where event_id = $1', [entry.eventId]);
      if (existing.rows[0]) {
        await client.query('commit');
        const stored = toEntry(existing.rows[0]);
        if (!sameEntry(stored, entry)) throw new ErasureLedgerConflictError(entry.eventId);
        return stored;
      }
      const head = await client.query<Row>('select seq, entry_hash from erasure_ledger order by seq desc limit 1');
      const seq = head.rows[0] ? Number(head.rows[0].seq) + 1 : 1;
      const prevHash = head.rows[0]?.entry_hash ?? GENESIS_HASH;
      const hash = entryHash(prevHash, entry);
      await client.query(
        'insert into erasure_ledger (seq, event_id, recorded_at, body, prev_hash, entry_hash) values ($1, $2, $3, $4, $5, $6)',
        [seq, entry.eventId, entry.recordedAt, JSON.stringify(entry.body), prevHash, hash],
      );
      await client.query('commit');
      return { ...entry, seq, prevHash, entryHash: hash };
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async readAll(): Promise<StoredErasureLedgerEntry[]> {
    await this.ensureSchema();
    const result = await this.pool.query<Row>('select * from erasure_ledger order by seq');
    return result.rows.map(toEntry);
  }

  async confirm(eventId: string): Promise<void> {
    await this.ensureSchema();
    await this.pool.query('insert into erasure_ledger_confirmations (event_id) values ($1) on conflict do nothing', [eventId]);
  }

  async readConfirmations(): Promise<Set<string>> {
    await this.ensureSchema();
    const result = await this.pool.query<{ event_id: string }>('select event_id from erasure_ledger_confirmations');
    return new Set(result.rows.map((row) => row.event_id));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

/** Head checkpoints in a third PostgreSQL database (neither the application database nor the ledger's). */
export class PostgresHeadCheckpointStore implements LedgerHeadCheckpointStore {
  private readonly pool: Pool;
  private schemaReady: Promise<void> | undefined;

  constructor(checkpointUrl: string, otherUrls: Array<string | undefined>, options: PostgresStoreOptions = {}) {
    this.pool = independentPool(checkpointUrl, otherUrls, 'ERASURE_LEDGER_CHECKPOINT_DATABASE_URL', options);
  }

  private ensureSchema(): Promise<void> {
    this.schemaReady ??= this.pool.query(CHECKPOINT_SCHEMA_SQL).then(
      () => undefined,
      (error: unknown) => {
        this.schemaReady = undefined;
        throw error;
      },
    );
    return this.schemaReady;
  }

  async record(head: LedgerHead): Promise<void> {
    await this.ensureSchema();
    await this.pool.query('insert into erasure_ledger_head (seq, entry_hash) values ($1, $2) on conflict (seq) do nothing', [
      head.seq,
      head.entryHash,
    ]);
  }

  async latest(): Promise<LedgerHead | null> {
    await this.ensureSchema();
    const result = await this.pool.query<{ seq: string; entry_hash: string }>('select seq, entry_hash from erasure_ledger_head order by seq desc limit 1');
    const row = result.rows[0];
    return row ? { seq: Number(row.seq), entryHash: row.entry_hash } : null;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function sameDatabase(a: string, b: string): boolean {
  const key = (url: string) => {
    const parsed = new URL(url);
    return `${parsed.hostname.toLowerCase()}:${parsed.port || '5432'}/${decodeURIComponent(parsed.pathname.replace(/^\//, ''))}`;
  };
  try {
    return key(a) === key(b);
  } catch {
    return true; // unparseable: refuse rather than guess
  }
}
