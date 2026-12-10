import { Injectable, SetMetadata } from '@nestjs/common';

export type GateState = 'disabled' | 'initializing' | 'open' | 'closed';

/**
 * Whether the application may serve customer data and run writers. Closed while the database is not reconciled with
 * the erasure ledger (a restore was detected, or the ledger failed verification). `disabled` = no ledger configured
 * (development/tests): nothing to check against, so it does not block.
 */
@Injectable()
export class ErasureLedgerGateState {
  private state: GateState = 'disabled';
  private why: string | null = null;

  get current(): { state: GateState; reason: string | null } {
    return { state: this.state, reason: this.why };
  }

  isOpen(): boolean {
    return this.state === 'open' || this.state === 'disabled';
  }

  set(state: GateState, reason: string | null = null): void {
    this.state = state;
    this.why = reason;
  }
}

export const AVAILABLE_DURING_RESTORE_KEY = 'availableDuringRestore';
/** Routes that stay reachable while the gate is closed: health and erasure/revocation intake from Shopify. */
export const AvailableDuringRestore = () => SetMetadata(AVAILABLE_DURING_RESTORE_KEY, true);
