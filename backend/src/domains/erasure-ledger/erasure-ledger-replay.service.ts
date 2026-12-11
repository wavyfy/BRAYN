import { Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { NotFoundError } from '../../common/errors/app-error';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseService } from '../../database/database.service';
import { lockWithin } from '../../database/lock-wait';
import { WORKSPACE_LOCK_WAIT_MS } from '../workspace/workspace-membership.service';
import { integrations } from '../../database/schema/integrations';
import { workspaceAiCredentials } from '../../database/schema/workspace-ai-credentials';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { workspaces } from '../../database/schema/workspaces';
import type { WorkspaceRole } from '../workspace/dto/add-member.schema';
import { ErasedIdentifierService, emailIdentifier, orderIdentifier, sourceIdentifier } from '../commerce/erased-identifier.service';
import { CustomerErasureService } from '../integration/customer-erasure.service';
import { IntegrationService, type RedactionTombstones } from '../integration/integration.service';
import { REVOCATION_KINDS, type StoredErasureLedgerEntry } from './erasure-ledger.entry';
import { ErasureLedgerService } from './erasure-ledger.service';

export const REPLAY_ACTOR = 'system:erasure-ledger-replay';

export type ReplayResult =
  | 'erased'
  | 'revoked'
  | 'subject_absent'
  | 'workspace_absent'
  | 'tombstones_restored'
  | 'unconfirmed_not_replayed'
  | 'aborted_not_replayed'
  | 'abort_recorded'
  | 'already_decided'
  | 'kept_last_owner'
  | 'planned';

/** Only an entry replay actually put into effect is confirmed; a skipped one must stay unconfirmed. */
const CONFIRMED_BY_REPLAY: readonly ReplayResult[] = ['erased', 'revoked', 'tombstones_restored', 'kept_last_owner'];

export interface ReplayOutcome {
  eventId: string;
  seq: number;
  kind: string;
  result: ReplayResult;
}

export interface ReplayReport {
  dryRun: boolean;
  outcomes: ReplayOutcome[];
  /** The first entry that failed; replay stops there so later entries never run ahead of an earlier one. */
  failed: { eventId: string; seq: number; error: string } | null;
  /** Unapplied entries not attempted because replay stopped. */
  remaining: number;
}

/**
 * Re-applies operations a restored (or crashed) database lost: ledger entries without an `erasure_ledger_applied`
 * marker, in seq order, each in its own transaction together with its marker. An interrupted replay resumes where it
 * stopped; a finished one is a no-op. Refuses to run when the ledger fails verification (broken chain, tail missing
 * against the independent checkpoint, or markers here that the ledger lacks).
 *
 * Erasures are replayed whenever unapplied. Revocations only when the ledger confirms they committed; an unconfirmed
 * one is recorded `unconfirmed_not_replayed` (it failed, or crashed before it could be confirmed — logged). AI key
 * retirements are the exception: replayed unless a `revocation_aborted` record says they rolled back, so a retirement
 * that committed but was never confirmed is not lost across a restore. A skipped intent is never confirmed here, so a
 * later restore cannot turn it into a confirmed one. An AI key retirement is only replayed once RETIREMENT_SETTLE_MS
 * old (unless confirmed), and claims its marker before deleting: if the origin or a settlement decided it meanwhile,
 * replay leaves the key alone (`already_decided`).
 */
@Injectable()
export class ErasureLedgerReplayService {
  constructor(
    private readonly ledger: ErasureLedgerService,
    private readonly database: DatabaseService,
    private readonly integrationService: IntegrationService,
    private readonly customerErasure: CustomerErasureService,
    private readonly erasedIdentifiers: ErasedIdentifierService,
    private readonly logger: StructuredLoggerService,
  ) {}

  /**
   * `acceptUnverified`: operator-only (never the gate) — event ids of membership revocations recorded before entries
   * carried a key id, that matched no member here, which the operator has checked were made with the current secret.
   */
  async replay(options: { apply: boolean; graceMs?: number; acceptUnverified?: readonly string[] }): Promise<ReplayReport> {
    const status = await this.ledger.status({ graceMs: options.graceMs ?? 0 });
    if (!status.integrityOk) {
      throw new Error(
        `Erasure ledger failed verification (chain problems: ${status.chainProblems.length}, checkpoint mismatch: ${status.checkpointMismatch}, markers missing from ledger: ${status.markersMissingFromLedger.length}); replay refused.`,
      );
    }
    const todo = [...status.unapplied].sort((a, b) => a.seq - b.seq);
    const report: ReplayReport = { dryRun: !options.apply, outcomes: [], failed: null, remaining: 0 };
    for (let index = 0; index < todo.length; index++) {
      const entry = todo[index]!;
      if (!options.apply) {
        report.outcomes.push({ eventId: entry.eventId, seq: entry.seq, kind: entry.body.kind, result: 'planned' });
        continue;
      }
      try {
        const result = await this.applyOne(
          entry,
          status.confirmations.has(entry.eventId),
          status.aborted.has(entry.eventId),
          options.acceptUnverified?.includes(entry.eventId) ?? false,
        );
        report.outcomes.push({ eventId: entry.eventId, seq: entry.seq, kind: entry.body.kind, result });
        if (CONFIRMED_BY_REPLAY.includes(result)) await this.ledger.confirm(entry.eventId);
      } catch (error) {
        report.failed = { eventId: entry.eventId, seq: entry.seq, error: error instanceof Error ? error.message : String(error) };
        report.remaining = todo.length - index - 1;
        this.logger.event('error', 'Erasure-ledger replay stopped at a failed entry', 'ErasureLedgerReplay', {
          eventId: entry.eventId,
          seq: entry.seq,
          remaining: report.remaining,
        });
        break;
      }
    }
    return report;
  }

  /** Applies one entry with its marker, in one transaction. */
  async applyOne(entry: StoredErasureLedgerEntry, confirmed: boolean, aborted = false, acceptUnverified = false): Promise<ReplayResult> {
    const body = entry.body;
    const mark = (note: string | null) => this.database.transaction((tx) => this.ledger.markApplied(tx, entry, 'replay', note));
    const markIn = (tx: NodePgDatabase) => this.ledger.markApplied(tx, entry, 'replay');

    const [workspace] = await this.database.client.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, body.workspaceId));
    if (!workspace) {
      // Nothing of this workspace exists in the restored database: nothing to erase, protect or revoke here.
      await mark('workspace_absent');
      return 'workspace_absent';
    }
    if (body.kind === 'revocation_aborted') {
      await mark('abort_record');
      return 'abort_recorded';
    }
    if (body.kind === 'ai_credential_revocation' && aborted) {
      await mark('aborted_not_replayed');
      return 'aborted_not_replayed';
    }
    if (REVOCATION_KINDS.includes(body.kind) && body.kind !== 'ai_credential_revocation' && !confirmed) {
      this.logger.event('warn', 'Unconfirmed revocation not replayed (it may never have committed)', 'ErasureLedgerReplay', {
        eventId: entry.eventId,
        kind: body.kind,
      });
      await mark('unconfirmed_not_replayed');
      return 'unconfirmed_not_replayed';
    }

    switch (body.kind) {
      case 'person_erasure':
        try {
          await this.customerErasure.eraseCanonicalCustomer(body.workspaceId, body.canonicalCustomerId, REPLAY_ACTOR, { inTransaction: markIn });
          return 'erased';
        } catch (error) {
          if (!(error instanceof NotFoundError)) throw error;
          await mark('subject_absent');
          return 'subject_absent';
        }

      case 'shop_redact': {
        const owner = await this.integrationOwner(body.integrationId);
        if (owner === undefined) {
          await mark('subject_absent');
          return 'subject_absent';
        }
        this.assertSameWorkspace(owner, body.workspaceId, entry);
        await this.integrationService.eraseIntegrationForShopRedact(body.integrationId, { inTransaction: markIn });
        return 'erased';
      }

      case 'customers_redact': {
        const owner = await this.integrationOwner(body.integrationId);
        if (owner === undefined) {
          await mark('subject_absent');
          return 'subject_absent';
        }
        this.assertSameWorkspace(owner, body.workspaceId, entry);
        const sources = new Set(body.tombstones.filter((t) => t.kind === 'source').map((t) => t.valueHmac));
        const orders = new Set(body.tombstones.filter((t) => t.kind === 'order').map((t) => t.valueHmac));
        const ids = await this.integrationService.listSourceExternalIds(body.workspaceId, body.integrationId);
        // Keyed hashes are per workspace, so a row of another workspace can never match even with equal ids.
        const hashOf = (identifier: Parameters<ErasedIdentifierService['hmacsFor']>[1][number]) =>
          this.erasedIdentifiers.hmacsFor(body.workspaceId, [identifier])[0]!;
        const customers = ids.customers.filter((row) => sources.has(hashOf(sourceIdentifier(row.provider, row.externalId)))).map((row) => row.externalId);
        const matchedOrders = ids.orders.filter((row) => orders.has(hashOf(orderIdentifier(row.provider, row.externalId)))).map((row) => row.externalId);
        // Same shape as the live path: lock, then the request's own block-list rows (here: the stored hashes) plus any
        // stored e-mail found while purging, all in the purge's transaction.
        const tombstones: RedactionTombstones = {
          lock: (tx) => this.erasedIdentifiers.lockExclusive(tx, body.workspaceId),
          record: async (tx, extraEmails) => {
            await this.erasedIdentifiers.recordHashed(tx, body.workspaceId, body.tombstones);
            await this.erasedIdentifiers.record(tx, body.workspaceId, extraEmails.flatMap((email) => emailIdentifier(email) ?? []));
          },
        };
        const targets = customers.length > 0 ? customers : [undefined];
        for (let i = 0; i < targets.length; i++) {
          await this.integrationService.purgeCommerceCustomer(
            body.workspaceId,
            body.integrationId,
            targets[i],
            i === 0 ? matchedOrders : [],
            tombstones,
            i === targets.length - 1 ? { inTransaction: markIn } : {},
          );
        }
        return customers.length > 0 || matchedOrders.length > 0 ? 'erased' : 'subject_absent';
      }

      case 'tombstones':
        await this.database.transaction(async (tx) => {
          await this.erasedIdentifiers.recordHashed(tx, body.workspaceId, body.tombstones);
          await markIn(tx);
        });
        return 'tombstones_restored';

      case 'integration_revocation':
        return this.database.transaction(async (tx) => {
          const [row] = await tx
            .select({ workspaceId: integrations.workspaceId })
            .from(integrations)
            .where(eq(integrations.id, body.integrationId))
            .for('update');
          if (!row) {
            await this.ledger.markApplied(tx, entry, 'replay', 'subject_absent');
            return 'subject_absent' as const;
          }
          this.assertSameWorkspace(row.workspaceId, body.workspaceId, entry);
          // Same effect as IntegrationService.disconnect: the restored credentials are cleared again.
          await tx
            .update(integrations)
            .set({ status: 'disconnected', lastSyncError: null, credentials: null })
            .where(eq(integrations.id, body.integrationId));
          await markIn(tx);
          return 'revoked' as const;
        });

      case 'membership_revocation':
        if (!this.ledger.hasSubjectSecret()) {
          // Without the secret no member can be matched, and settling the entry as `subject_absent` would let a
          // revoked member back in. Fail closed: replay stops here and the restore gate stays closed.
          this.logger.event('error', 'Membership revocation replay refused: ERASURE_HMAC_SECRET is not configured', 'ErasureLedgerReplay', {
            eventId: entry.eventId,
            workspaceId: body.workspaceId,
          });
          throw new Error(`Ledger entry ${entry.eventId} needs ERASURE_HMAC_SECRET to be replayed; refusing to skip it.`);
        }
        if (body.keyId !== undefined && body.keyId !== this.ledger.subjectKeyId()) {
          // Recorded under another secret (rotated, or another backend configured differently): no member could match,
          // and `subject_absent` would let a revoked member back in. Fail closed. Key ids are fingerprints, not secrets.
          this.logger.event('error', 'Membership revocation replay refused: recorded under a different ERASURE_HMAC_SECRET', 'ErasureLedgerReplay', {
            eventId: entry.eventId,
            workspaceId: body.workspaceId,
            entryKeyId: body.keyId,
            configuredKeyId: this.ledger.subjectKeyId(),
          });
          throw new Error(`Ledger entry ${entry.eventId} was recorded under a different ERASURE_HMAC_SECRET; refusing to skip it.`);
        }
        return this.database.transaction(async (tx) => {
          // Same bounded workspace-row lock as WorkspaceMembershipService, so owner counts are read consistently.
          await lockWithin(tx, WORKSPACE_LOCK_WAIT_MS, 'workspace-membership', () =>
            tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, body.workspaceId)).for('no key update'),
          );
          const members = await tx
            .select({ userId: workspaceMemberships.userId, role: workspaceMemberships.role })
            .from(workspaceMemberships)
            .where(eq(workspaceMemberships.workspaceId, body.workspaceId));
          const subject = members.find((member) => this.ledger.subjectHmac(body.workspaceId, member.userId) === body.subjectHmac);
          const changesRole = body.action === 'removed' || subject?.role === body.fromRole;
          if (!subject && body.keyId === undefined) {
            // Legacy entry without a key id: no match may only mean another secret. Settled only by an operator.
            if (!acceptUnverified) {
              this.logger.event('error', 'Membership revocation replay refused: legacy entry without a key id matched no member', 'ErasureLedgerReplay', {
                eventId: entry.eventId,
                workspaceId: body.workspaceId,
              });
              throw new Error(
                `Ledger entry ${entry.eventId} has no key id and matched no member; it cannot be verified against ERASURE_HMAC_SECRET. An operator must confirm it (erasure-ledger replay --apply --accept-unverified ${entry.eventId}).`,
              );
            }
            await this.ledger.markApplied(tx, entry, 'replay', 'subject_absent_unverified_operator');
            return 'subject_absent' as const;
          }
          if (!subject || !changesRole) {
            await this.ledger.markApplied(tx, entry, 'replay', 'subject_absent');
            return 'subject_absent' as const;
          }
          const owners = members.filter((member) => member.role === 'owner').length;
          if (subject.role === 'owner' && body.toRole !== 'owner' && owners <= 1) {
            // Never leave a restored workspace without an owner; the operator decides (logged).
            this.logger.event('error', 'Membership revocation not replayed: it would remove the last owner', 'ErasureLedgerReplay', {
              eventId: entry.eventId,
              workspaceId: body.workspaceId,
            });
            await this.ledger.markApplied(tx, entry, 'replay', 'kept_last_owner');
            return 'kept_last_owner' as const;
          }
          const where = and(eq(workspaceMemberships.workspaceId, body.workspaceId), eq(workspaceMemberships.userId, subject.userId));
          if (body.action === 'removed') {
            await tx.delete(workspaceMemberships).where(where);
          } else {
            await tx
              .update(workspaceMemberships)
              .set({ role: body.toRole as WorkspaceRole })
              .where(where);
          }
          await markIn(tx);
          return 'revoked' as const;
        });

      case 'ai_credential_revocation':
        return this.database.transaction(async (tx) => {
          const [row] = await tx
            .select({ workspaceId: workspaceAiCredentials.workspaceId, version: workspaceAiCredentials.version })
            .from(workspaceAiCredentials)
            .where(eq(workspaceAiCredentials.id, body.credentialId))
            .for('update');
          if (!row) {
            await this.ledger.markApplied(tx, entry, 'replay', 'subject_absent');
            return 'subject_absent' as const;
          }
          this.assertSameWorkspace(row.workspaceId, body.workspaceId, entry);
          // A newer key (saved after this retirement, so with a higher version on the same row) is never touched. A key
          // re-added after a revoke has a new row id and is never matched at all.
          if (body.action === 'replaced' && row.version > body.version) {
            await this.ledger.markApplied(tx, entry, 'replay', 'newer_credential_kept');
            return 'subject_absent' as const;
          }
          // Claim the outcome first (row lock already held, same order as the live change): if the change itself or its
          // settlement decided it in this database meanwhile, the key is not ours to delete.
          if (!(await this.ledger.claimMarker(tx, entry, 'replay'))) return 'already_decided' as const;
          // The restored row holds a retired key: delete it (not mark it invalid), so no retired ciphertext survives
          // and a model change cannot re-validate it. The owner adds a key again.
          await tx
            .delete(workspaceAiCredentials)
            .where(and(eq(workspaceAiCredentials.id, body.credentialId), eq(workspaceAiCredentials.workspaceId, body.workspaceId)));
          return 'revoked' as const;
        });
    }
  }

  private async integrationOwner(integrationId: string): Promise<string | undefined> {
    const [row] = await this.database.client
      .select({ workspaceId: integrations.workspaceId })
      .from(integrations)
      .where(eq(integrations.id, integrationId));
    return row?.workspaceId;
  }

  /** A ledger entry may only ever act on its own workspace's rows. */
  private assertSameWorkspace(owner: string, expected: string, entry: StoredErasureLedgerEntry): void {
    if (owner !== expected) {
      throw new Error(`Ledger entry ${entry.eventId} names a subject of another workspace; refusing to replay it.`);
    }
  }
}
