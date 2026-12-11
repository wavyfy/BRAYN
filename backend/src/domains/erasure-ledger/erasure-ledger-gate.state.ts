import { Injectable, SetMetadata } from '@nestjs/common';

export type GateState = 'disabled' | 'initializing' | 'open' | 'closed';

/**
 * Whether the application may serve customer data and run writers. Closed while the database is not reconciled with
 * the erasure ledger (a restore was detected, or the ledger failed verification). `disabled` = no ledger configured
 * (development/tests): nothing to check against, so it does not block — except where recovery is enforced (any
 * deployed environment, see `recoveryEnforcement`): recovery that is not set up is never treated as ready there (doc 33),
 * so `disabled` counts as closed.
 */
@Injectable()
export class ErasureLedgerGateState {
  private state: GateState = 'disabled';
  private why: string | null = null;

  /** Set by ErasureLedgerCoreModule from `recoveryEnforcement(process.env)`. */
  constructor(
    readonly enforced = false,
    readonly enforcementReason = 'not enforced',
  ) {}

  get current(): { state: GateState; reason: string | null } {
    return { state: this.state, reason: this.why };
  }

  /** Also the recovery-readiness signal (`GET /health/ready`). */
  isOpen(): boolean {
    return this.state === 'open' || (this.state === 'disabled' && !this.enforced);
  }

  set(state: GateState, reason: string | null = null): void {
    this.state = state;
    this.why = reason;
  }
}

export const AVAILABLE_DURING_RESTORE_KEY = 'availableDuringRestore';
/** Routes that stay reachable while the gate is closed: health and erasure/revocation intake from Shopify. */
export const AvailableDuringRestore = () => SetMetadata(AVAILABLE_DURING_RESTORE_KEY, true);

/**
 * Whether restore-safe recovery is mandatory (ledger, checkpoint and ERASURE_HMAC_SECRET required; the gate never treats
 * an unconfigured ledger as open). Read from the raw environment, because the validated NODE_ENV defaults to
 * `development` and a deployment that forgot to set it must not silently run unprotected. Only an explicit
 * NODE_ENV=development or test (and no BRAYN_ENV=production) is treated as isolated local work.
 */
export function recoveryEnforcement(env: Record<string, string | undefined>): { enforced: boolean; reason: string } {
  if (env.NODE_ENV === 'production') return { enforced: true, reason: 'NODE_ENV=production' };
  if (env.BRAYN_ENV === 'production') return { enforced: true, reason: 'BRAYN_ENV=production' };
  if (env.NODE_ENV === 'development' || env.NODE_ENV === 'test') return { enforced: false, reason: `NODE_ENV=${env.NODE_ENV}` };
  return { enforced: true, reason: 'NODE_ENV not set to development or test' };
}
