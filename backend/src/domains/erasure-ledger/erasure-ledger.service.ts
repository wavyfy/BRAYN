import { createHmac, randomUUID } from 'node:crypto';
import { Inject, Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { ServiceUnavailableError } from '../../common/errors/app-error';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import type { Env } from '../../config/env.schema';
import { DatabaseService } from '../../database/database.service';
import { erasureLedgerApplied } from '../../database/schema/erasure-ledger-applied';
import { fingerprint, type HashedTombstone } from '../commerce/erased-identifier.service';
import type { ErasureTransactionOptions } from '../integration/erasure-transaction-hook';
import { ERASURE_KINDS, verifyChain, type ChainProblem, type ErasureLedgerBody, type ErasureLedgerKind, type ErasureLedgerEntry, type StoredErasureLedgerEntry } from './erasure-ledger.entry';
import type { ErasureLedgerSink, LedgerHead, LedgerHeadCheckpointStore } from './erasure-ledger.sink';

export const ERASURE_LEDGER_SINK = Symbol('ERASURE_LEDGER_SINK');
export const ERASURE_LEDGER_CHECKPOINT = Symbol('ERASURE_LEDGER_CHECKPOINT');

export interface LedgerStatus {
  /** Chain intact, reaches the independent checkpoint, and every marker in this database is in the ledger. */
  integrityOk: boolean;
  chainProblems: ChainProblem[];
  /** The independent checkpoint is ahead of (or differs from) the ledger: the ledger lost its tail. */
  checkpointMismatch: boolean;
  checkpoint: LedgerHead | null;
  head: LedgerHead | null;
  /** Markers in this database whose event the ledger does not have: the ledger was cut or rolled back. */
  markersMissingFromLedger: string[];
  total: number;
  /** Confirmed as committed, but not in effect here: this database lost committed work (a restore). */
  restoreDetected: StoredErasureLedgerEntry[];
  /** Older than the grace period, not in effect here (includes `restoreDetected`): lost or never committed. */
  unapplied: StoredErasureLedgerEntry[];
  /** Younger than the grace period, not yet marked: most likely still committing. */
  pending: StoredErasureLedgerEntry[];
  /**
   * The erasures among `pending` (not `tombstones`: those are in effect wherever their erasure is). After a restore one
   * may be an erasure that committed but was never confirmed, so its data is back here: the gate does not open on its
   * first reconciliation until these are marked (committed elsewhere) or old enough to replay.
   */
  pendingErasures: StoredErasureLedgerEntry[];
  /** In effect here but not confirmed in the ledger (a crash after commit): confirmation can be repaired. */
  unconfirmedApplied: string[];
  confirmations: Set<string>;
}

/** Erasure kinds whose unmarked, not-yet-due intent keeps a not-yet-reconciled gate closed (see `pendingErasures`). */
const PENDING_BLOCKS_OPENING: readonly ErasureLedgerKind[] = ERASURE_KINDS.filter((kind) => kind !== 'tombstones');

/** Keyed hash of a member's user id for a revocation entry (the ledger never stores the id itself). */
export function revocationSubjectHmac(secret: string, workspaceId: string, userId: string): string {
  return createHmac('sha256', secret).update(['brayn-revocation-v1', workspaceId, userId].join('\u0000')).digest('hex');
}

/**
 * The restore-safe erasure ledger (doc 33). Protocol per operation:
 *
 * 1. intent: the entry is appended to the external ledger (and the head to the independent checkpoint) BEFORE any
 *    destructive work;
 * 2. applied: the operation's own transaction inserts `erasure_ledger_applied` (marker and effect commit together);
 * 3. confirmed: after the commit, the ledger records a confirmation.
 *
 * Erasures are fail-closed at step 1 (503; Shopify or the merchant retries). A crash between 1 and 2 leaves an
 * unapplied intent, which ErasureLedgerGateService retries after the grace period. A crash between 2 and 3 leaves an
 * unconfirmed marker, which the gate re-confirms. Success is reported only after step 2 committed.
 *
 * Revocations (disconnect, uninstall, member removal, role change) are never blocked by the ledger: if step 1 fails
 * the revocation still runs (security first) and an error is logged, because a restore could then resurrect it.
 */
@Injectable()
export class ErasureLedgerService implements OnModuleDestroy {
  constructor(
    private readonly database: DatabaseService,
    private readonly logger: StructuredLoggerService,
    private readonly config: ConfigService<Env, true>,
    @Optional() @Inject(ERASURE_LEDGER_SINK) private readonly sink: ErasureLedgerSink | null = null,
    @Optional() @Inject(ERASURE_LEDGER_CHECKPOINT) private readonly checkpoint: LedgerHeadCheckpointStore | null = null,
  ) {}

  isConfigured(): boolean {
    return this.sink !== null;
  }

  hasCheckpoint(): boolean {
    return this.checkpoint !== null;
  }

  async onModuleDestroy(): Promise<void> {
    await this.sink?.close();
    await this.checkpoint?.close();
  }

  /** Step 1, fail closed. Ledger append plus head checkpoint; either failing refuses the operation. */
  async append(entry: ErasureLedgerEntry): Promise<StoredErasureLedgerEntry> {
    if (!this.sink) {
      throw new ServiceUnavailableError('The erasure ledger is not configured; erasure is refused until it is.');
    }
    try {
      const stored = await this.sink.append(entry);
      await this.checkpoint?.record({ seq: stored.seq, entryHash: stored.entryHash });
      return stored;
    } catch (error) {
      this.logger.event('error', 'Erasure ledger append failed; operation refused', 'ErasureLedger', {
        eventId: entry.eventId,
        kind: entry.body.kind,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new ServiceUnavailableError('The erasure ledger is unavailable; the erasure was not performed. Retry later.');
    }
  }

  /** Step 2. Call inside the transaction that performs the operation. Idempotent. */
  async markApplied(
    tx: NodePgDatabase,
    entry: ErasureLedgerEntry & { seq?: number },
    source: 'live' | 'replay',
    note: string | null = null,
  ): Promise<void> {
    if (!this.sink?.durable) return;
    await tx
      .insert(erasureLedgerApplied)
      .values({ eventId: entry.eventId, workspaceId: entry.body.workspaceId, kind: entry.body.kind, seq: entry.seq ?? null, source, note })
      .onConflictDoNothing();
  }

  /** Step 3, best effort: a missing confirmation is repaired by the gate from the marker. */
  async confirm(eventId: string): Promise<void> {
    try {
      await this.sink?.confirm(eventId);
    } catch (error) {
      this.logger.event('warn', 'Erasure ledger confirmation failed; the gate will repair it', 'ErasureLedger', {
        eventId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * An erasure: intent → `perform` (pass the given options to the erasure method so the marker commits in its
   * transaction) → confirmation. If the append fails, `perform` never runs. Returns only after `perform` committed.
   */
  async runLedgered<T>(entry: ErasureLedgerEntry, perform: (options: ErasureTransactionOptions) => Promise<T>): Promise<T> {
    const stored = await this.append(entry);
    const result = await perform({ inTransaction: (tx) => this.markApplied(tx, stored, 'live') });
    await this.confirm(stored.eventId);
    return result;
  }

  /**
   * A security revocation. `perform` gets `mark(tx)` and must call it inside its transaction only if the revocation
   * really changed something; only then is it confirmed (and so ever replayed). Never blocked by the ledger.
   */
  async runRevocation<T>(
    body: Extract<ErasureLedgerBody, { kind: 'integration_revocation' | 'membership_revocation' | 'ai_credential_revocation' }>,
    perform: (mark: (tx: NodePgDatabase) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const entry: ErasureLedgerEntry = { eventId: `${body.kind}:${randomUUID()}`, recordedAt: new Date().toISOString(), body };
    let stored: StoredErasureLedgerEntry | null = null;
    try {
      stored = await this.append(entry);
    } catch {
      this.logger.event('error', 'Security revocation NOT recorded in the erasure ledger; a restore could undo it', 'ErasureLedger', {
        kind: body.kind,
        workspaceId: body.workspaceId,
      });
    }
    let marked = false;
    const result = await perform(async (tx) => {
      if (!stored) return;
      marked = true;
      await this.markApplied(tx, stored, 'live');
    });
    if (stored && marked) await this.confirm(stored.eventId);
    return result;
  }

  /** Whether ERASURE_HMAC_SECRET is set (membership revocations can be recorded and replayed). */
  hasSubjectSecret(): boolean {
    return Boolean(this.config.get('ERASURE_HMAC_SECRET', { infer: true }));
  }

  /** Non-secret id of the configured ERASURE_HMAC_SECRET (`keyId` of membership revocations), or null when missing. */
  subjectKeyId(): string | null {
    const secret = this.config.get('ERASURE_HMAC_SECRET', { infer: true });
    return secret ? fingerprint(secret) : null;
  }

  /** The keyed hash of a member's user id, or null when ERASURE_HMAC_SECRET is missing. */
  subjectHmac(workspaceId: string, userId: string): string | null {
    const secret = this.config.get('ERASURE_HMAC_SECRET', { infer: true });
    return secret ? revocationSubjectHmac(secret, workspaceId, userId) : null;
  }

  /**
   * After an erasure committed: records the block-list rows it wrote that the intent did not already carry, so a
   * restore can put them back. Best effort: the intent alone is enough to replay the erasure.
   */
  async appendTombstones(forEventId: string, workspaceId: string, tombstones: HashedTombstone[]): Promise<boolean> {
    if (tombstones.length === 0 || !this.sink) return true;
    const entry: ErasureLedgerEntry = {
      eventId: `${forEventId}:tombstones`.slice(0, 200),
      recordedAt: new Date().toISOString(),
      body: { kind: 'tombstones', workspaceId, forEventId, tombstones },
    };
    try {
      const stored = await this.append(entry);
      await this.database.transaction((tx) => this.markApplied(tx, stored, 'live'));
      await this.confirm(stored.eventId);
      return true;
    } catch {
      this.logger.event('error', 'Erasure tombstones not recorded in the ledger; a restore may not block re-import', 'ErasureLedger', {
        forEventId,
        workspaceId,
      });
      return false;
    }
  }

  /** Reads the ledger, confirmations and checkpoint, and compares them with this database's markers. Read-only. */
  async status(options: { graceMs: number; now?: Date }): Promise<LedgerStatus> {
    if (!this.sink) {
      throw new ServiceUnavailableError('The erasure ledger is not configured.');
    }
    const [entries, confirmations, checkpoint] = await Promise.all([
      this.sink.readAll(),
      this.sink.readConfirmations(),
      this.checkpoint ? this.checkpoint.latest() : Promise.resolve(null),
    ]);
    const chain = verifyChain(entries, checkpoint ?? undefined);
    const markers = await this.database.client.select({ eventId: erasureLedgerApplied.eventId, note: erasureLedgerApplied.note }).from(erasureLedgerApplied);
    const marked = new Set(markers.map((row) => row.eventId));
    // A marker with a note had no effect here (skipped, subject absent): never confirmed, or a restore would apply it.
    const inEffect = new Set(markers.filter((row) => row.note === null).map((row) => row.eventId));
    const inLedger = new Set(entries.map((entry) => entry.eventId));
    const markersMissingFromLedger = [...marked].filter((eventId) => !inLedger.has(eventId));
    const cutoff = (options.now ?? new Date()).getTime() - options.graceMs;
    const missing = entries.filter((entry) => !marked.has(entry.eventId));
    const restoreDetected = missing.filter((entry) => confirmations.has(entry.eventId));
    return {
      integrityOk: chain.problems.length === 0 && !chain.headMismatch && markersMissingFromLedger.length === 0,
      chainProblems: chain.problems,
      checkpointMismatch: chain.headMismatch,
      checkpoint,
      head: chain.head,
      markersMissingFromLedger,
      total: entries.length,
      restoreDetected,
      unapplied: missing.filter((entry) => confirmations.has(entry.eventId) || Date.parse(entry.recordedAt) <= cutoff),
      pending: missing.filter((entry) => !confirmations.has(entry.eventId) && Date.parse(entry.recordedAt) > cutoff),
      pendingErasures: missing.filter(
        (entry) => !confirmations.has(entry.eventId) && Date.parse(entry.recordedAt) > cutoff && PENDING_BLOCKS_OPENING.includes(entry.body.kind),
      ),
      unconfirmedApplied: entries.filter((entry) => inEffect.has(entry.eventId) && !confirmations.has(entry.eventId)).map((entry) => entry.eventId),
      confirmations,
    };
  }
}
