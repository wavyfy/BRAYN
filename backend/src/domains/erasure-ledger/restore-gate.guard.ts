import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ServiceUnavailableError } from '../../common/errors/app-error';
import { AVAILABLE_DURING_RESTORE_KEY, ErasureLedgerGateState } from './erasure-ledger-gate.state';

/**
 * Global guard: while the erasure-ledger gate is closed (restore detected, reconciliation not finished, or ledger
 * failed verification) every route answers 503 except those marked @AvailableDuringRestore, so a restored database
 * never serves an erased person's data or starts imports before the lost erasures are replayed.
 */
@Injectable()
export class RestoreGateGuard implements CanActivate {
  constructor(
    private readonly gate: ErasureLedgerGateState,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (this.gate.isOpen()) return true;
    const allowed = this.reflector.getAllAndOverride<boolean>(AVAILABLE_DURING_RESTORE_KEY, [context.getHandler(), context.getClass()]);
    if (allowed) return true;
    throw new ServiceUnavailableError('BRAYN is reconciling its database after a restore. Try again shortly.');
  }
}
