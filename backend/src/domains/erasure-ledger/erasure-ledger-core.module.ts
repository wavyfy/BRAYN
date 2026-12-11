import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.schema';
import { ErasureLedgerGateState, recoveryEnforcement } from './erasure-ledger-gate.state';
import { ERASURE_LEDGER_CHECKPOINT, ERASURE_LEDGER_SINK, ErasureLedgerService } from './erasure-ledger.service';
import { InMemoryErasureLedgerSink, PostgresErasureLedgerSink, PostgresHeadCheckpointStore } from './erasure-ledger.sink';

/**
 * Ledger, checkpoint and gate state, global so the erasure and revocation paths (Integration, Workspace) can use them
 * without importing the replay side (which imports Integration).
 *
 * Unset ERASURE_LEDGER_DATABASE_URL: production and development get NO ledger (erasures fail closed with 503); tests
 * (NODE_ENV=test) get a process-local in-memory ledger so the erasure paths stay testable. Never a fallback in production.
 */
@Global()
@Module({
  providers: [
    {
      provide: ERASURE_LEDGER_SINK,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const url = config.get('ERASURE_LEDGER_DATABASE_URL', { infer: true });
        if (url) return new PostgresErasureLedgerSink(url, config.get('DATABASE_URL', { infer: true }));
        return config.get('NODE_ENV', { infer: true }) === 'test' ? new InMemoryErasureLedgerSink() : null;
      },
    },
    {
      provide: ERASURE_LEDGER_CHECKPOINT,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const url = config.get('ERASURE_LEDGER_CHECKPOINT_DATABASE_URL', { infer: true });
        return url
          ? new PostgresHeadCheckpointStore(url, [config.get('DATABASE_URL', { infer: true }), config.get('ERASURE_LEDGER_DATABASE_URL', { infer: true })])
          : null;
      },
    },
    ErasureLedgerService,
    {
      provide: ErasureLedgerGateState,
      useFactory: () => {
        const { enforced, reason } = recoveryEnforcement(process.env);
        return new ErasureLedgerGateState(enforced, reason);
      },
    },
  ],
  exports: [ErasureLedgerService, ErasureLedgerGateState],
})
export class ErasureLedgerCoreModule {}
