import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { CommerceModule } from '../commerce/commerce.module';
import { IntegrationModule } from '../integration/integration.module';
import { ErasureLedgerGateService } from './erasure-ledger-gate.service';
import { ErasureLedgerReplayService } from './erasure-ledger-replay.service';
import { RestoreGateGuard } from './restore-gate.guard';

/** Replay and the restore gate (needs Integration for the erasure methods it re-runs). */
@Module({
  imports: [CommerceModule, IntegrationModule],
  providers: [ErasureLedgerReplayService, ErasureLedgerGateService, { provide: APP_GUARD, useClass: RestoreGateGuard }],
  exports: [ErasureLedgerReplayService, ErasureLedgerGateService],
})
export class ErasureLedgerModule {}
