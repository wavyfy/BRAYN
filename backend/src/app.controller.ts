import { Controller, Get } from '@nestjs/common';
import { AvailableDuringRestore, ErasureLedgerGateState } from './domains/erasure-ledger/erasure-ledger-gate.state';
import { Public } from './common/auth/public.decorator';
import { ServiceUnavailableError } from './common/errors/app-error';
import { DatabaseService } from './database/database.service';

type DependencyStatus = 'ok' | 'error' | 'not_configured';
/** `disabled`: no erasure ledger, only where recovery is not enforced (local dev/test). Never `ready` unless reconciled. */
type RecoveryStatus = 'ready' | 'not_ready' | 'disabled';

/**
 * Liveness endpoint that also reports dependency status. Always returns
 * 200 — this is liveness (is the process alive), not readiness; Render's
 * health check restarting the process because a dependency briefly
 * hiccupped would make things worse, not better. `checks` is what makes
 * the status actionable — see "26. BRAYN Deployment & Operations"
 * (Health Checks).
 *
 * Recovery readiness (doc 33) is separate: `checks.recovery` reports it, and `GET /health/ready` answers 503 until
 * this process has reconciled its database with the erasure ledger (or, where recovery is enforced, while it is
 * not configured at all). Neither exposes why — operators read the logs.
 */
// Liveness stays reachable while the restore gate is closed (doc 33).
@AvailableDuringRestore()
@Controller()
export class AppController {
  constructor(
    private readonly database: DatabaseService,
    private readonly gate: ErasureLedgerGateState,
  ) {}

  @Get('health')
  @Public()
  async health() {
    const database = await this.checkDatabase();

    return {
      status: database === 'error' ? 'degraded' : 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      checks: { database, recovery: this.recoveryStatus() },
    };
  }

  /** Readiness: 200 only when this process may serve customer data (restore gate open). */
  @Get('health/ready')
  @Public()
  ready() {
    const recovery = this.recoveryStatus();
    if (recovery === 'not_ready') {
      throw new ServiceUnavailableError('Not ready: database recovery reconciliation is not complete.');
    }
    return { status: 'ready', checks: { recovery } };
  }

  private recoveryStatus(): RecoveryStatus {
    if (!this.gate.isOpen()) return 'not_ready';
    return this.gate.current.state === 'disabled' ? 'disabled' : 'ready';
  }

  private async checkDatabase(): Promise<DependencyStatus> {
    if (!this.database.isConfigured()) {
      return 'not_configured';
    }

    try {
      await this.database.ping();
      return 'ok';
    } catch {
      return 'error';
    }
  }
}
