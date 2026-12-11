import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { ErasureLedgerReplayService } from '../domains/erasure-ledger/erasure-ledger-replay.service';
import { ErasureLedgerService } from '../domains/erasure-ledger/erasure-ledger.service';

/**
 * Restore-safe erasure ledger, operator commands (doc 33). Prints counts, ids and hashes only — never personal data.
 *
 *   status [--grace-minutes N]               compare the ledger (and its independent head checkpoint) with this database
 *   replay --dry-run [--grace-minutes N]     list what a replay would apply (read-only)
 *   replay --apply [--grace-minutes N]       apply lost erasures and confirmed revocations
 *     [--accept-unverified <eventId>]...     settle a membership revocation recorded before entries carried a key id
 *                                            that matches no member here. Only after checking that ERASURE_HMAC_SECRET
 *                                            is the one it was recorded with: otherwise this lets a revoked member back.
 *
 * Replay refuses a ledger that fails verification (broken chain, tail missing against the checkpoint, markers here
 * that the ledger lacks). The running backend does the same automatically behind its restore gate; this is for
 * operators, and is safe alongside it (every step is idempotent).
 *
 * Run from `backend/` after `nest build`: `node dist/scripts/erasure-ledger.js status`.
 */
async function main() {
  const [command, ...args] = process.argv.slice(2);
  const flag = (name: string) => args.includes(name);
  const value = (name: string) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const graceMs = Number(value('--grace-minutes') ?? 10) * 60_000;

  const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error', 'warn'] });
  try {
    if (command === 'status') {
      const status = await app.get(ErasureLedgerService).status({ graceMs });
      console.log(
        JSON.stringify(
          {
            integrityOk: status.integrityOk,
            chainProblems: status.chainProblems,
            checkpointMismatch: status.checkpointMismatch,
            checkpoint: status.checkpoint,
            head: status.head,
            markersMissingFromLedger: status.markersMissingFromLedger,
            total: status.total,
            restoreDetected: status.restoreDetected.length,
            unconfirmedApplied: status.unconfirmedApplied.length,
            unapplied: status.unapplied.map((e) => ({ seq: e.seq, eventId: e.eventId, kind: e.body.kind, recordedAt: e.recordedAt })),
            pending: status.pending.length,
          },
          null,
          2,
        ),
      );
      process.exitCode = status.integrityOk && status.unapplied.length === 0 ? 0 : 2;
    } else if (command === 'replay') {
      const apply = flag('--apply');
      if (apply === flag('--dry-run')) throw new Error('Pass exactly one of --dry-run or --apply.');
      const acceptUnverified = args.flatMap((arg, index) => (args[index - 1] === '--accept-unverified' ? [arg] : []));
      if (acceptUnverified.length > 0 && !apply) throw new Error('--accept-unverified needs --apply.');
      const report = await app.get(ErasureLedgerReplayService).replay({ apply, graceMs, acceptUnverified });
      console.log(JSON.stringify(report, null, 2));
      process.exitCode = report.failed ? 2 : 0;
    } else {
      throw new Error('Usage: erasure-ledger status | replay --dry-run | replay --apply');
    }
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
