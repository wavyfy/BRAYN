import { Injectable, Optional } from '@nestjs/common';
import { and, count, eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { DatabaseService } from '../../database/database.service';
import { lockWithin } from '../../database/lock-wait';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { workspaces } from '../../database/schema/workspaces';
import { workspaceMembershipAuditLog } from '../../database/schema/workspace-membership-audit-log';
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '../../common/errors/app-error';
import { RequestContext } from '../../common/logging/request-context';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import type { WorkspaceRole } from './dto/add-member.schema';
import { ErasureLedgerService } from '../erasure-ledger/erasure-ledger.service';

type WorkspaceAdminAuditAction = 'member_added' | 'member_removed' | 'role_changed' | 'ownership_transferred';

/** How long a membership change waits for another one on the same workspace before answering "busy, retry" (503). */
export const WORKSPACE_LOCK_WAIT_MS = 5_000;

@Injectable()
export class WorkspaceMembershipService {
  constructor(
    private readonly database: DatabaseService,
    private readonly logger: StructuredLoggerService,
    // Optional only so unit tests can build the service by hand; the app always provides it (ErasureLedgerCoreModule).
    @Optional() private readonly ledger?: ErasureLedgerService,
  ) {}

  /**
   * Runs a membership revocation through the erasure ledger (doc 33) so a database restore cannot bring the access back.
   * `change` gets `mark(tx)` to call inside its transaction once the change really happened. Without the ledger, the
   * erasure secret, or a current membership to revoke, the change runs unrecorded; the ledger never blocks it.
   */
  private async revoking<T>(
    workspaceId: string,
    userId: string,
    action: 'removed' | 'role_changed',
    toRole: WorkspaceRole | null,
    /** `previous`: the role found under the lock (role changes). */
    change: (mark: (tx: NodePgDatabase, previous?: WorkspaceRole) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const subjectHmac = this.ledger?.subjectHmac(workspaceId, userId);
    if (this.ledger?.isConfigured() && !subjectHmac) {
      // Never blocked (security first), but a restore could undo this change: make it visible.
      this.logger.event('error', 'Membership change NOT recorded in the erasure ledger: ERASURE_HMAC_SECRET is not configured', 'WorkspaceMembership', {
        workspaceId,
        action,
      });
    }
    const current = this.ledger && subjectHmac ? await this.findMembership(workspaceId, userId) : null;
    if (!this.ledger || !subjectHmac || !current || (action === 'role_changed' && current.role === toRole)) {
      return change(async () => undefined);
    }
    const fromRole = action === 'removed' ? null : current.role;
    // keyId binds the entry to this secret: replay under another secret refuses it instead of finding no member.
    const keyId = this.ledger.subjectKeyId() ?? undefined;
    return this.ledger.runRevocation(
      { kind: 'membership_revocation', workspaceId, subjectHmac, keyId, action, fromRole, toRole },
      // `fromRole` was read outside the lock: if the role changed meanwhile, the entry stays unmarked and is never replayed.
      (mark) => change(async (tx, previous) => (action === 'removed' || previous === fromRole ? mark(tx) : undefined)),
    );
  }

  /**
   * The first owner of a workspace that has no members yet (workspace creation and the demo seed) — the only way a
   * membership is written without an acting member. Refused once anyone belongs to the workspace.
   */
  async addInitialOwner(workspaceId: string, userId: string) {
    return this.database.transaction(async (tx) => {
      await this.lockWorkspace(tx, workspaceId);
      const [existing] = await tx
        .select()
        .from(workspaceMemberships)
        .where(eq(workspaceMemberships.workspaceId, workspaceId))
        .limit(1);
      if (existing) {
        throw new ConflictError('This workspace already has members.');
      }

      const [membership] = await tx.insert(workspaceMemberships).values({ workspaceId, userId, role: 'owner' }).returning();
      return membership;
    });
  }

  async addMember(workspaceId: string, actorUserId: string, userId: string, role: WorkspaceRole) {
    const { result: membership, actorRole } = await this.withMemberLock(workspaceId, actorUserId, async (tx, actorRole) => {
      this.assertMayChangeOwnership(actorRole, role);

      const [inserted] = await tx
        .insert(workspaceMemberships)
        .values({ workspaceId, userId, role })
        .onConflictDoNothing()
        .returning();
      if (!inserted) {
        throw new ConflictError('This user is already a member of the workspace.');
      }
      return inserted;
    });

    await this.recordAudit(workspaceId, actorRole, 'member_added', userId, { role });
    return membership;
  }

  async listByWorkspace(workspaceId: string) {
    return this.database.client
      .select()
      .from(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspaceId));
  }

  /** The workspaces a user belongs to, with their role in each — doc 19 "Access a workspace". */
  async listByUser(userId: string) {
    return this.database.client
      .select({ id: workspaces.id, name: workspaces.name, role: workspaceMemberships.role })
      .from(workspaceMemberships)
      .innerJoin(workspaces, eq(workspaceMemberships.workspaceId, workspaces.id))
      .where(eq(workspaceMemberships.userId, userId));
  }

  async findMembership(workspaceId: string, userId: string, db: NodePgDatabase = this.database.client) {
    const [membership] = await db
      .select()
      .from(workspaceMemberships)
      .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, userId)))
      .limit(1);

    return membership ?? null;
  }

  /** Doc 28 "User/role management": owner Full, admin Manage — but only an owner may remove an owner. */
  async removeMember(workspaceId: string, actorUserId: string, userId: string) {
    const { result: removedRole, actorRole } = await this.revoking(workspaceId, userId, 'removed', null, (mark) =>
      this.withMemberLock(workspaceId, actorUserId, async (tx, actorRole) => {
        const membership = await this.findMembership(workspaceId, userId, tx);
        if (!membership) {
          throw new NotFoundError('This user is not a member of the workspace.');
        }
        this.assertMayChangeOwnership(actorRole, membership.role);
        if (membership.role === 'owner') {
          await this.assertNotLastOwner(tx, workspaceId);
        }

        await tx
          .delete(workspaceMemberships)
          .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, userId)));
        await mark(tx);
        return membership.role;
      }),
    );

    await this.recordAudit(workspaceId, actorRole, 'member_removed', userId, { role: removedRole });
  }

  /** Doc 28 "User/role management": owner Full, admin Manage — but only an owner may grant or change the owner role. */
  async updateRole(workspaceId: string, actorUserId: string, userId: string, role: WorkspaceRole) {
    const {
      result: { previousRole, updated },
      actorRole,
    } = await this.revoking(workspaceId, userId, 'role_changed', role, (mark) =>
      this.withMemberLock(workspaceId, actorUserId, async (tx, actorRole) => {
        const membership = await this.findMembership(workspaceId, userId, tx);
        if (!membership) {
          throw new NotFoundError('This user is not a member of the workspace.');
        }
        this.assertMayChangeOwnership(actorRole, membership.role, role);
        if (membership.role === 'owner' && role !== 'owner') {
          await this.assertNotLastOwner(tx, workspaceId);
        }

        const [row] = await tx
          .update(workspaceMemberships)
          .set({ role })
          .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, userId)))
          .returning();
        if (membership.role !== role) await mark(tx, membership.role);
        return { previousRole: membership.role, updated: row };
      }),
    );

    // Only an actual change is an auditable "role changed" event — a caller re-submitting the
    // same role (e.g. an owner keeping owner) didn't change anything to record.
    if (previousRole !== role) {
      await this.recordAudit(workspaceId, actorRole, 'role_changed', userId, { fromRole: previousRole, toRole: role });
    }

    return updated;
  }

  /**
   * Doc 28 "Permission Changes": the final owner can't be removed/demoted
   * unless ownership is transferred first — this is that transfer. Runs in
   * a transaction so the workspace is never briefly ownerless.
   */
  async transferOwnership(workspaceId: string, fromUserId: string, toUserId: string) {
    if (fromUserId === toUserId) {
      throw new ValidationError('You already own this workspace.');
    }

    const { result: updated, actorRole } = await this.withMemberLock(workspaceId, fromUserId, async (tx, actorRole) => {
      // The guard saw an owner before the lock was taken; a transfer or demotion may have happened since.
      if (actorRole !== 'owner') {
        throw new UnauthorizedError('Only a workspace owner can change ownership.');
      }
      const target = await this.findMembership(workspaceId, toUserId, tx);
      if (!target) {
        throw new NotFoundError('This user is not a member of the workspace.');
      }

      await tx
        .update(workspaceMemberships)
        .set({ role: 'admin' })
        .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, fromUserId)));

      const [promoted] = await tx
        .update(workspaceMemberships)
        .set({ role: 'owner' })
        .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.userId, toUserId)))
        .returning();

      return promoted;
    });

    // Recorded after the transaction commits, in its own best-effort write — an audit failure
    // must never roll back an ownership transfer that has already genuinely happened.
    await this.recordAudit(workspaceId, actorRole, 'ownership_transferred', toUserId, { fromUserId });
    return updated;
  }

  /**
   * Every change to an existing workspace's memberships runs here. The workspace row lock makes them take turns, and
   * the acting member's role is read again *after* the lock: the guard's earlier read can be stale by then. Without
   * both, two requests could each pass the last-owner check and leave no owner.
   */
  private async withMemberLock<T>(
    workspaceId: string,
    actorUserId: string,
    change: (tx: NodePgDatabase, actorRole: WorkspaceRole) => Promise<T>,
  ): Promise<{ result: T; actorRole: WorkspaceRole }> {
    return this.database.transaction(async (tx) => {
      await this.lockWorkspace(tx, workspaceId);
      const actor = await this.findMembership(workspaceId, actorUserId, tx);
      if (!actor || (actor.role !== 'owner' && actor.role !== 'admin')) {
        throw new UnauthorizedError('Your role does not permit this action.');
      }
      return { result: await change(tx, actor.role), actorRole: actor.role };
    });
  }

  /**
   * `no key update`: serializes membership changes without blocking inserts that only reference the workspace.
   * The wait is bounded because every waiter holds a pooled connection; on timeout `LockBusyError` rolls the
   * transaction back before anything is written.
   */
  private async lockWorkspace(tx: NodePgDatabase, workspaceId: string): Promise<void> {
    await lockWithin(tx, WORKSPACE_LOCK_WAIT_MS, 'workspace-membership', () =>
      tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('no key update'),
    );
  }

  /** Doc 28 "Owner-only operations remain restricted": granting, changing or removing ownership needs an owner. */
  private assertMayChangeOwnership(actorRole: WorkspaceRole, ...rolesTouched: WorkspaceRole[]): void {
    if (actorRole !== 'owner' && rolesTouched.includes('owner')) {
      throw new UnauthorizedError('Only a workspace owner can change ownership.');
    }
  }

  /**
   * Doc18 Audit — "Permission changes", "Administrative changes". Best-
   * effort, same convention as `MerchantBusinessAnalystService.recordProtectedAccess`:
   * caught and logged, never thrown — an audit-trail failure must not
   * undo or block an administrative change that already succeeded, and
   * must never become a reason a caller could retry into doing something
   * they otherwise couldn't (this method runs strictly after success, it
   * never gates it).
   */
  private async recordAudit(
    workspaceId: string,
    /** The actor's role as verified under the workspace lock — the guard's earlier read can be stale. */
    actorRole: WorkspaceRole,
    action: WorkspaceAdminAuditAction,
    targetUserId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    const store = RequestContext.get();
    if (!store?.actorUserId || !store?.actorRole) {
      return;
    }

    try {
      await this.database.client.insert(workspaceMembershipAuditLog).values({
        workspaceId,
        actorUserId: store.actorUserId,
        actorRole,
        action,
        targetUserId,
        metadata,
      });
    } catch (error) {
      this.logger.event('error', 'Failed to record workspace administrative audit event', 'WorkspaceMembershipService', {
        errorType: error instanceof Error ? error.constructor.name : typeof error,
      });
    }
  }

  /** A workspace must always keep at least one owner able to manage it. */
  private async assertNotLastOwner(tx: NodePgDatabase, workspaceId: string) {
    const [row] = await tx
      .select({ owners: count() })
      .from(workspaceMemberships)
      .where(and(eq(workspaceMemberships.workspaceId, workspaceId), eq(workspaceMemberships.role, 'owner')));

    if ((row?.owners ?? 0) <= 1) {
      throw new ConflictError('A workspace must have at least one owner.');
    }
  }
}
