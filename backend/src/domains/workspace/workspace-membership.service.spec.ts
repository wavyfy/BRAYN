import { describe, expect, it, vi } from 'vitest';
import { WorkspaceMembershipService } from './workspace-membership.service';
import type { DatabaseService } from '../../database/database.service';
import type { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { RequestContext } from '../../common/logging/request-context';

function makeLogger(): StructuredLoggerService {
  return { event: vi.fn() } as unknown as StructuredLoggerService;
}

/** Every audited method reads the actor from RequestContext (same pattern as ReadToolsService/MerchantBusinessAnalystService) — tests that care about the audit row run inside this. */
function asOwner<T>(fn: () => Promise<T>): Promise<T> {
  return RequestContext.run({ correlationId: 'corr-1', userId: 'clerk_1', workspaceId: 'ws_1', actorUserId: 'user_1', actorRole: 'owner' }, fn);
}

function makeChain(finalResult: unknown) {
  const chain: Record<string, unknown> = {
    values: vi.fn(() => chain),
    set: vi.fn(() => chain),
    onConflictDoNothing: vi.fn(() => chain),
    returning: vi.fn(async () => finalResult),
    from: vi.fn(() => chain),
    innerJoin: vi.fn(() => chain),
    where: vi.fn(() => chain),
    for: vi.fn(() => chain),
    limit: vi.fn(async () => finalResult),
    // Drizzle's query builder is itself awaitable at any point in the
    // chain (e.g. `.where(...)` with no trailing `.limit()`) — make the
    // mock behave the same way instead of hardcoding one terminal method.
    then: (resolve: (value: unknown) => void) => resolve(finalResult),
  };
  return chain;
}

describe('WorkspaceMembershipService', () => {
  const member = (userId: string, role: string) => ({ id: `mem_${userId}`, workspaceId: 'ws_1', userId, role });

  /**
   * A transaction-scoped client. Selects are answered in call order: the workspace lock first, then (for changes by a
   * member) the acting member's current role, then whatever the operation reads.
   */
  function makeTx(actorRole: string | null, reads: unknown[] = [], writes: Record<string, unknown> = {}) {
    const results = [[{ id: 'ws_1' }], ...(actorRole === null ? [] : [[member('user_1', actorRole)]]), ...reads];
    let i = 0;
    const chains: ReturnType<typeof makeChain>[] = [];
    const select = vi.fn(() => {
      const chain = makeChain(results[i++] ?? []);
      chains.push(chain);
      return chain;
    });
    // lockWithin reads and sets lock_timeout around the workspace lock; '0' is Postgres's "no limit" default.
    const execute = vi.fn(async () => ({ rows: [{ setting: '0' }] }));
    return { tx: { select, execute, insert: vi.fn(), update: vi.fn(), delete: vi.fn(), ...writes }, chains };
  }

  function makeService(tx: unknown, client: unknown = { insert: vi.fn(() => makeChain(undefined)) }, logger = makeLogger()) {
    const database = { transaction: vi.fn((fn: (t: unknown) => unknown) => fn(tx)), client };
    return new WorkspaceMembershipService(database as unknown as DatabaseService, logger);
  }

  it('addMember() inserts and returns the created membership', async () => {
    const chain = makeChain([member('user_2', 'support')]);
    const { tx } = makeTx('admin', [], { insert: vi.fn(() => chain) });

    const result = await makeService(tx).addMember('ws_1', 'user_1', 'user_2', 'support');

    expect(result).toEqual(member('user_2', 'support'));
    expect(chain.values).toHaveBeenCalledWith({ workspaceId: 'ws_1', userId: 'user_2', role: 'support' });
  });

  it('addMember() throws a ConflictError when the user is already a member', async () => {
    const { tx } = makeTx('owner', [], { insert: vi.fn(() => makeChain([])) });

    await expect(makeService(tx).addMember('ws_1', 'user_1', 'user_2', 'support')).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('addInitialOwner() writes the first owner of an empty workspace', async () => {
    const chain = makeChain([member('user_1', 'owner')]);
    const { tx } = makeTx(null, [[]], { insert: vi.fn(() => chain) });

    await makeService(tx).addInitialOwner('ws_1', 'user_1');

    expect(chain.values).toHaveBeenCalledWith({ workspaceId: 'ws_1', userId: 'user_1', role: 'owner' });
  });

  it('addInitialOwner() is refused once the workspace has a member', async () => {
    const { tx } = makeTx(null, [[member('user_9', 'support')]]);

    await expect(makeService(tx).addInitialOwner('ws_1', 'user_1')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('listByWorkspace() returns members for the workspace', async () => {
    const members = [{ id: 'mem_1', workspaceId: 'ws_1', userId: 'user_1', role: 'owner' }];
    const chain = makeChain(members);
    const client = { select: vi.fn(() => chain) };
    const service = new WorkspaceMembershipService({ client } as unknown as DatabaseService, makeLogger());

    const result = await service.listByWorkspace('ws_1');

    expect(result).toEqual(members);
  });

  it('listByUser() returns the workspaces a user belongs to with their role', async () => {
    const rows = [{ id: 'ws_1', name: 'Acme', role: 'owner' }];
    const chain = makeChain(rows);
    const client = { select: vi.fn(() => chain) };
    const service = new WorkspaceMembershipService({ client } as unknown as DatabaseService, makeLogger());

    const result = await service.listByUser('user_1');

    expect(result).toEqual(rows);
  });

  it('findMembership() returns null when no membership exists', async () => {
    const chain = makeChain([]);
    const client = { select: vi.fn(() => chain) };
    const service = new WorkspaceMembershipService({ client } as unknown as DatabaseService, makeLogger());

    const result = await service.findMembership('ws_1', 'user_1');

    expect(result).toBeNull();
  });

  describe('ownership and last-owner rules', () => {
    it('locks the workspace row before reading any role', async () => {
      const { tx, chains } = makeTx('owner', [[member('user_2', 'support')]], { delete: vi.fn(() => makeChain(undefined)) });

      await makeService(tx).removeMember('ws_1', 'user_1', 'user_2');

      expect(chains[0].for).toHaveBeenCalledWith('no key update');
    });

    it.each(['marketing', 'support', 'analyst', 'none'])('refuses an actor who is %s by the time the lock is held', async (role) => {
      const { tx } = role === 'none' ? makeTx(null, [[]]) : makeTx(role);

      await expect(makeService(tx).removeMember('ws_1', 'user_1', 'user_2')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(tx.delete).not.toHaveBeenCalled();
    });

    it('turns a lock timeout into a retryable 503 without reading or writing any membership', async () => {
      const { tx, chains } = makeTx('owner');
      const timeout = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
      chains.length = 0;
      tx.select.mockImplementationOnce(() => ({ ...makeChain([]), from: () => ({ where: () => ({ for: () => Promise.reject(timeout) }) }) }) as never);

      const error = await makeService(tx)
        .removeMember('ws_1', 'user_1', 'user_2')
        .then(() => undefined, (e: unknown) => e);

      expect(error).toMatchObject({ code: 'SERVICE_UNAVAILABLE', lock: 'workspace-membership' });
      expect((error as { getStatus(): number }).getStatus()).toBe(503);
      expect(tx.select).toHaveBeenCalledTimes(1);
      expect(tx.delete).not.toHaveBeenCalled();
    });

    it('passes other database errors through unchanged', async () => {
      const { tx } = makeTx('owner');
      const failure = Object.assign(new Error('deadlock detected'), { code: '40P01' });
      tx.select.mockImplementationOnce(() => ({ from: () => ({ where: () => ({ for: () => Promise.reject(failure) }) }) }) as never);

      await expect(makeService(tx).removeMember('ws_1', 'user_1', 'user_2')).rejects.toBe(failure);
    });

    it('refuses an admin who adds an owner', async () => {
      const { tx } = makeTx('admin');

      await expect(makeService(tx).addMember('ws_1', 'user_1', 'user_2', 'owner')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it.each([
      ['grants owner', 'support', 'owner'],
      ['demotes an owner', 'owner', 'admin'],
      ['re-submits an owner as owner', 'owner', 'owner'],
    ] as const)('refuses an admin who %s', async (_label, current, next) => {
      const { tx } = makeTx('admin', [[member('user_2', current)]]);

      await expect(makeService(tx).updateRole('ws_1', 'user_1', 'user_2', next)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('refuses an admin who removes an owner', async () => {
      const { tx } = makeTx('admin', [[member('user_2', 'owner')]]);

      await expect(makeService(tx).removeMember('ws_1', 'user_1', 'user_2')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(tx.delete).not.toHaveBeenCalled();
    });

    it('removeMember() deletes a non-owner membership for an admin', async () => {
      const { tx } = makeTx('admin', [[member('user_2', 'support')]], { delete: vi.fn(() => makeChain(undefined)) });

      await makeService(tx).removeMember('ws_1', 'user_1', 'user_2');

      expect(tx.delete).toHaveBeenCalled();
    });

    it('removeMember() still removes, but logs an error, when the ledger is on and ERASURE_HMAC_SECRET is missing', async () => {
      const { tx } = makeTx('admin', [[member('user_2', 'support')]], { delete: vi.fn(() => makeChain(undefined)) });
      const logger = makeLogger();
      const ledger = { isConfigured: () => true, subjectHmac: () => null, runRevocation: vi.fn() };
      const database = { transaction: vi.fn((fn: (t: unknown) => unknown) => fn(tx)), client: { insert: vi.fn(() => makeChain(undefined)) } };
      const service = new WorkspaceMembershipService(database as unknown as DatabaseService, logger, ledger as never);

      await service.removeMember('ws_1', 'user_1', 'user_2');

      expect(tx.delete).toHaveBeenCalled();
      expect(ledger.runRevocation).not.toHaveBeenCalled();
      expect(logger.event).toHaveBeenCalledWith('error', expect.stringContaining('ERASURE_HMAC_SECRET is not configured'), 'WorkspaceMembership', {
        workspaceId: 'ws_1',
        action: 'removed',
      });
    });

    it('removeMember() throws NotFoundError when the membership does not exist', async () => {
      const { tx } = makeTx('owner', [[]]);

      await expect(makeService(tx).removeMember('ws_1', 'user_1', 'user_2')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('removeMember() throws ConflictError when removing the last owner', async () => {
      const { tx } = makeTx('owner', [[member('user_1', 'owner')], [{ owners: 1 }]]);

      await expect(makeService(tx).removeMember('ws_1', 'user_1', 'user_1')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(tx.delete).not.toHaveBeenCalled();
    });

    it('removeMember() lets an owner remove an owner when other owners remain', async () => {
      const { tx } = makeTx('owner', [[member('user_2', 'owner')], [{ owners: 2 }]], { delete: vi.fn(() => makeChain(undefined)) });

      await makeService(tx).removeMember('ws_1', 'user_1', 'user_2');

      expect(tx.delete).toHaveBeenCalled();
    });

    it('updateRole() updates the role for a non-owner membership', async () => {
      const updated = member('user_2', 'admin');
      const chain = makeChain([updated]);
      const { tx } = makeTx('admin', [[member('user_2', 'support')]], { update: vi.fn(() => chain) });

      expect(await makeService(tx).updateRole('ws_1', 'user_1', 'user_2', 'admin')).toEqual(updated);
      expect(chain.set).toHaveBeenCalledWith({ role: 'admin' });
    });

    it('updateRole() throws NotFoundError when the membership does not exist', async () => {
      const { tx } = makeTx('owner', [[]]);

      await expect(makeService(tx).updateRole('ws_1', 'user_1', 'user_2', 'admin')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('updateRole() throws ConflictError when demoting the last owner', async () => {
      const { tx } = makeTx('owner', [[member('user_1', 'owner')], [{ owners: 1 }]]);

      await expect(makeService(tx).updateRole('ws_1', 'user_1', 'user_1', 'admin')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('updateRole() allows an owner keeping the owner role without a last-owner check', async () => {
      const kept = member('user_1', 'owner');
      const { tx } = makeTx('owner', [[kept]], { update: vi.fn(() => makeChain([kept])) });

      expect(await makeService(tx).updateRole('ws_1', 'user_1', 'user_1', 'owner')).toEqual(kept);
    });

    it('transferOwnership() throws ValidationError when transferring to self', async () => {
      await expect(makeService({}).transferOwnership('ws_1', 'user_1', 'user_1')).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('transferOwnership() refuses a caller who is no longer owner once the lock is held', async () => {
      const { tx } = makeTx('admin', [[member('user_2', 'support')]]);

      await expect(makeService(tx).transferOwnership('ws_1', 'user_1', 'user_2')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(tx.update).not.toHaveBeenCalled();
    });

    it('transferOwnership() throws NotFoundError when the target is not a member', async () => {
      const { tx } = makeTx('owner', [[]]);

      await expect(makeService(tx).transferOwnership('ws_1', 'user_1', 'user_2')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('transferOwnership() demotes the caller and promotes the target', async () => {
      const promoted = member('user_2', 'owner');
      const demoteChain = makeChain(undefined);
      const promoteChain = makeChain([promoted]);
      const update = vi.fn().mockReturnValueOnce(demoteChain).mockReturnValueOnce(promoteChain);
      const { tx } = makeTx('owner', [[member('user_2', 'support')]], { update });

      expect(await makeService(tx).transferOwnership('ws_1', 'user_1', 'user_2')).toEqual(promoted);
      expect(demoteChain.set).toHaveBeenCalledWith({ role: 'admin' });
      expect(promoteChain.set).toHaveBeenCalledWith({ role: 'owner' });
    });
  });

  describe('administrative audit trail (doc18 — Permission changes / Administrative changes)', () => {
    const auditClient = () => {
      const chain = makeChain(undefined);
      return { chain, client: { insert: vi.fn(() => chain) } };
    };
    const addTx = () => makeTx('owner', [], { insert: vi.fn(() => makeChain([member('user_2', 'support')])) }).tx;

    it('addMember() records a member_added audit event scoped to the workspace, with no extraneous fields', async () => {
      const audit = auditClient();

      await asOwner(() => makeService(addTx(), audit.client).addMember('ws_1', 'user_1', 'user_2', 'support'));

      expect(audit.chain.values).toHaveBeenCalledWith({
        workspaceId: 'ws_1',
        actorUserId: 'user_1',
        actorRole: 'owner',
        action: 'member_added',
        targetUserId: 'user_2',
        metadata: { role: 'support' },
      });
    });

    it('removeMember() records a member_removed audit event with the removed member\'s prior role', async () => {
      const audit = auditClient();
      const { tx } = makeTx('owner', [[member('user_2', 'support')]], { delete: vi.fn(() => makeChain(undefined)) });

      await asOwner(() => makeService(tx, audit.client).removeMember('ws_1', 'user_1', 'user_2'));

      expect(audit.chain.values).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'member_removed', targetUserId: 'user_2', metadata: { role: 'support' } }),
      );
    });

    it('updateRole() records a role_changed audit event with fromRole/toRole', async () => {
      const audit = auditClient();
      const { tx } = makeTx('owner', [[member('user_2', 'support')]], { update: vi.fn(() => makeChain([member('user_2', 'admin')])) });

      await asOwner(() => makeService(tx, audit.client).updateRole('ws_1', 'user_1', 'user_2', 'admin'));

      expect(audit.chain.values).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'role_changed', targetUserId: 'user_2', metadata: { fromRole: 'support', toRole: 'admin' } }),
      );
    });

    it('updateRole() does not record an audit event when the role does not actually change', async () => {
      const audit = auditClient();
      const { tx } = makeTx('owner', [[member('user_1', 'owner')]], { update: vi.fn(() => makeChain([member('user_1', 'owner')])) });

      await asOwner(() => makeService(tx, audit.client).updateRole('ws_1', 'user_1', 'user_1', 'owner'));

      expect(audit.client.insert).not.toHaveBeenCalled();
    });

    it('records the actor role verified under the lock, not the role the guard saw', async () => {
      const audit = auditClient();
      // The guard saw an owner (RequestContext); by the time of the lock the actor is an admin.
      const { tx } = makeTx('admin', [], { insert: vi.fn(() => makeChain([member('user_2', 'support')])) });

      await asOwner(() => makeService(tx, audit.client).addMember('ws_1', 'user_1', 'user_2', 'support'));

      expect(audit.chain.values).toHaveBeenCalledWith(expect.objectContaining({ actorRole: 'admin' }));
    });

    it('records no audit event for a refused ownership change', async () => {
      const audit = auditClient();
      const { tx } = makeTx('admin', [[member('user_2', 'owner')]]);

      await expect(asOwner(() => makeService(tx, audit.client).removeMember('ws_1', 'user_1', 'user_2'))).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expect(audit.client.insert).not.toHaveBeenCalled();
    });

    it('transferOwnership() records an ownership_transferred audit event after the transaction commits', async () => {
      const audit = auditClient();
      const update = vi.fn().mockReturnValueOnce(makeChain(undefined)).mockReturnValueOnce(makeChain([member('user_2', 'owner')]));
      const { tx } = makeTx('owner', [[member('user_2', 'support')]], { update });

      await asOwner(() => makeService(tx, audit.client).transferOwnership('ws_1', 'user_1', 'user_2'));

      expect(audit.chain.values).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'ownership_transferred', targetUserId: 'user_2', metadata: { fromUserId: 'user_1' } }),
      );
    });

    it('does not fail the administrative operation when the audit write itself fails', async () => {
      const logger = makeLogger();
      const client = {
        insert: vi.fn(() => {
          throw new Error('db down');
        }),
      };

      const result = await asOwner(() => makeService(addTx(), client, logger).addMember('ws_1', 'user_1', 'user_2', 'support'));

      expect(result).toEqual(member('user_2', 'support'));
      expect(logger.event).toHaveBeenCalledWith(
        'error',
        'Failed to record workspace administrative audit event',
        'WorkspaceMembershipService',
        expect.objectContaining({ errorType: 'Error' }),
      );
    });

    it('records no audit event when there is no actor in RequestContext (no RequestContext.run wrapper)', async () => {
      const audit = auditClient();

      await makeService(addTx(), audit.client).addMember('ws_1', 'user_1', 'user_2', 'support');

      expect(audit.client.insert).not.toHaveBeenCalled();
    });

    it('never writes credentials, tokens, or secrets into audit metadata — only role/user identifiers', async () => {
      const audit = auditClient();

      await asOwner(() => makeService(addTx(), audit.client).addMember('ws_1', 'user_1', 'user_2', 'support'));

      const valuesMock = audit.chain.values as ReturnType<typeof vi.fn>;
      const auditRow = valuesMock.mock.calls[0][0] as object;
      expect(Object.keys(auditRow).sort()).toEqual(['action', 'actorRole', 'actorUserId', 'metadata', 'targetUserId', 'workspaceId'].sort());
      expect(JSON.stringify(auditRow)).not.toMatch(/token|password|secret|credential/i);
    });
  });
});
