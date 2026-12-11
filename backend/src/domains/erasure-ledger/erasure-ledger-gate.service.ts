import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import type { Env } from '../../config/env.schema';
import { ErasureLedgerGateState } from './erasure-ledger-gate.state';
import { ErasureLedgerReplayService } from './erasure-ledger-replay.service';
import { ErasureLedgerService, RETIREMENT_SETTLE_MS } from './erasure-ledger.service';

/**
 * Post-restore reconciliation (doc 33). With a ledger configured, the application starts CLOSED (RestoreGateGuard
 * answers 503, the webhook poller idles) until the first check has compared this database with the ledger:
 *
 * - integrity failure (broken chain, ledger tail missing against the independent checkpoint, markers the ledger lacks):
 *   stays closed; an operator must investigate. Never auto-opens.
 * - confirmed entries not in effect here (this database was restored): stays closed, replays them, checks again, and
 *   opens only when nothing confirmed is missing.
 * - older unconfirmed intents (a crash between intent and commit): replayed (erasures) or closed out (revocations)
 *   while open; they were never reported as done.
 * - markers without a confirmation (a crash after commit): confirmations repaired.
 * - AI key retirements not in effect here and not known to have rolled back: stays closed and applies them once
 *   older than RETIREMENT_SETTLE_MS. Until this process has reconciled once, a younger one also keeps the gate closed
 *   (it may be a retirement a restore lost; a restore always restarts every instance, doc 33 §11.9) and a re-check is
 *   scheduled for when it settles; it is not applied earlier, so a change still in flight on another instance is not
 *   raced. Rolled-back retirements decided here but not yet in the ledger get their abort record appended.
 * - erasure intents younger than the grace period and not marked here: until this process has reconciled once, they
 *   keep the gate closed too (one may be an erasure that committed but was never confirmed, whose data a restore put
 *   back). Re-checked every PENDING_RECHECK_MS until each is marked (it committed) or old enough to replay, so the
 *   grace period still protects an erasure in flight on another instance, and ERASURE_LEDGER_GATE_INTERVAL_MS=0 cannot
 *   leave the gate waiting.
 *
 * A ledger that cannot be read at boot keeps the gate closed; later, a read failure keeps the last state (logged).
 * Re-checked every ERASURE_LEDGER_GATE_INTERVAL_MS (0: at boot only, plus the one-off re-checks above). Without a
 * ledger the gate is `disabled` (open), except where recovery is enforced (ErasureLedgerGateState).
 */
/** How often a not-yet-reconciled gate looks again at erasures still in flight. */
export const PENDING_RECHECK_MS = 5_000;

@Injectable()
export class ErasureLedgerGateService implements OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  /** True after the first successful reconciliation of this process. */
  private reconciled = false;
  /** One-off re-check: when the youngest unsettled retirement settles, or the next look at erasures in flight. */
  private settleTimer: NodeJS.Timeout | null = null;
  private settleAt = 0;

  constructor(
    private readonly ledger: ErasureLedgerService,
    private readonly replay: ErasureLedgerReplayService,
    private readonly gate: ErasureLedgerGateState,
    private readonly config: ConfigService<Env, true>,
    private readonly logger: StructuredLoggerService,
  ) {}

  /** Called once from main.ts before the server listens (never in tests or operator scripts). */
  start(): void {
    this.logger.event('log', `Restore-safe recovery ${this.gate.enforced ? 'enforced' : 'not enforced'}`, 'ErasureLedgerGate', {
      enforced: this.gate.enforced,
      reason: this.gate.enforcementReason,
    });
    if (this.blockedByMissingPrerequisites()) return;
    if (!this.ledger.isConfigured()) {
      this.gate.set('disabled', 'no erasure ledger configured');
      return;
    }
    this.gate.set('closed', 'awaiting first ledger reconciliation');
    void this.check();
    const interval = this.config.get('ERASURE_LEDGER_GATE_INTERVAL_MS', { infer: true });
    if (interval > 0) {
      this.timer = setInterval(() => void this.check(), interval);
      this.timer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.settleTimer) clearTimeout(this.settleTimer);
  }

  /** One reconciliation pass; concurrent calls share the running pass. */
  check(): Promise<void> {
    this.running ??= this.reconcile().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * What restore-safe recovery needs to work, by setting name (never a value). In production a missing one keeps the
   * gate closed for good: without the ledger nothing can be reconciled, without the checkpoint a cut ledger tail
   * passes verification, without ERASURE_HMAC_SECRET membership revocations can be neither recorded nor replayed.
   */
  missingPrerequisites(): string[] {
    return [
      ...(this.ledger.isConfigured() ? [] : ['ERASURE_LEDGER_DATABASE_URL']),
      ...(this.ledger.hasCheckpoint() ? [] : ['ERASURE_LEDGER_CHECKPOINT_DATABASE_URL']),
      ...(this.config.get('ERASURE_HMAC_SECRET', { infer: true }) ? [] : ['ERASURE_HMAC_SECRET']),
    ];
  }

  /** Production with a missing prerequisite: closes the gate (never opens it) and logs which settings are missing. */
  private blockedByMissingPrerequisites(): boolean {
    if (!this.gate.enforced) return false;
    const missing = this.missingPrerequisites();
    if (missing.length === 0) return false;
    this.gate.set('closed', 'restore-safe recovery is not configured');
    this.logger.event('error', 'Restore-safe recovery prerequisites missing; application kept closed', 'ErasureLedgerGate', { missing });
    return true;
  }

  private async reconcile(): Promise<void> {
    if (this.blockedByMissingPrerequisites()) return;
    const graceMs = this.config.get('ERASURE_LEDGER_GRACE_MS', { infer: true });
    try {
      let status = await this.ledger.status({ graceMs });
      if (!status.integrityOk) {
        this.gate.set('closed', 'erasure ledger failed verification');
        this.logger.event('error', 'Erasure ledger failed verification; application kept closed', 'ErasureLedgerGate', {
          chainProblems: status.chainProblems.length,
          checkpointMismatch: status.checkpointMismatch,
          markersMissingFromLedger: status.markersMissingFromLedger.length,
        });
        return;
      }
      if (status.restoreDetected.length > 0) {
        this.gate.set('closed', 'database restore detected; replaying the erasure ledger');
        this.logger.event('warn', 'Restore detected: confirmed ledger entries missing here', 'ErasureLedgerGate', {
          missing: status.restoreDetected.length,
        });
      } else if (status.unresolvedRetirements.length > 0) {
        this.gate.set('closed', 'AI key retirements to apply before opening');
        this.logger.event('warn', 'Unresolved AI key retirements not in effect here', 'ErasureLedgerGate', {
          missing: status.unresolvedRetirements.length,
        });
      }
      for (const eventId of status.unconfirmedApplied) await this.ledger.confirm(eventId);
      for (const entry of status.abortsToRecord) await this.ledger.recordAborted(entry);
      if (status.unapplied.length > 0) {
        const report = await this.replay.replay({ apply: true, graceMs });
        if (report.failed) {
          this.logger.event('error', 'Erasure-ledger replay stopped; application kept in its current state', 'ErasureLedgerGate', {
            eventId: report.failed.eventId,
            remaining: report.remaining,
          });
        }
        status = await this.ledger.status({ graceMs });
      }
      if (!status.integrityOk || status.restoreDetected.length > 0 || status.unresolvedRetirements.length > 0) {
        this.gate.set('closed', 'reconciliation incomplete');
        return;
      }
      if (!this.reconciled && (status.settlingRetirements.length > 0 || status.pendingErasures.length > 0)) {
        const at: number[] = [];
        if (status.settlingRetirements.length > 0) {
          this.gate.set('closed', 'waiting for recent AI key changes to settle');
          at.push(Math.max(...status.settlingRetirements.map((entry) => Date.parse(entry.recordedAt))) + RETIREMENT_SETTLE_MS + 1_000);
        } else {
          this.gate.set('closed', 'waiting for erasures in flight to commit or reach the grace period');
        }
        if (status.pendingErasures.length > 0) {
          const due = Math.min(...status.pendingErasures.map((entry) => Date.parse(entry.recordedAt))) + graceMs + 1_000;
          at.push(Math.min(due, Date.now() + PENDING_RECHECK_MS));
          this.logger.event('warn', 'Erasures in flight not in effect here; application kept closed until they resolve', 'ErasureLedgerGate', {
            pending: status.pendingErasures.length,
          });
        }
        this.scheduleRecheck(Math.min(...at));
        return;
      }
      this.reconciled = true;
      this.gate.set('open', 'reconciled with the erasure ledger');
    } catch (error) {
      this.logger.event('error', 'Erasure-ledger reconciliation could not run', 'ErasureLedgerGate', {
        error: error instanceof Error ? error.message : String(error),
        state: this.gate.current.state,
      });
    }
  }

  /** One re-check at `at` (or the earlier one already scheduled); independent of ERASURE_LEDGER_GATE_INTERVAL_MS. */
  private scheduleRecheck(at: number): void {
    if (this.settleTimer) {
      if (this.settleAt <= at) return;
      clearTimeout(this.settleTimer);
    }
    this.settleAt = at;
    const wait = Math.max(1_000, at - Date.now());
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      void this.check();
    }, wait);
    this.settleTimer.unref();
  }
}
