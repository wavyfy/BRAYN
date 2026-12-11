import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import type { Env } from '../../config/env.schema';
import type { DatabaseService } from '../../database/database.service';
import { erasureLedgerApplied } from '../../database/schema/erasure-ledger-applied';
import { workspaces } from '../../database/schema/workspaces';
import { ErasureLedgerGateService } from './erasure-ledger-gate.service';
import { ErasureLedgerGateState, recoveryEnforcement } from './erasure-ledger-gate.state';
import { ErasureLedgerReplayService } from './erasure-ledger-replay.service';
import { ErasureLedgerService, revocationSubjectHmac } from './erasure-ledger.service';
import { fingerprint } from '../commerce/erased-identifier.service';
import { InMemoryErasureLedgerSink, InMemoryHeadCheckpointStore } from './erasure-ledger.sink';
import type { StoredErasureLedgerEntry } from './erasure-ledger.entry';

/**
 * Security review M1/M2 (doc 33): recovery that is not fully configured must never be treated as ready in production,
 * and a membership revocation that cannot be matched for lack of ERASURE_HMAC_SECRET must stop replay instead of being
 * settled as `subject_absent` (which would let a revoked member back in after a restore).
 */

const WS = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const SECRET = 'throwaway-local-hmac-secret-0123456789abcdef';

const makeLogger = () => ({ event: vi.fn() }) as unknown as StructuredLoggerService & { event: ReturnType<typeof vi.fn> };
const makeConfig = (env: Partial<Env>) =>
  ({ get: (key: keyof Env) => ({ ERASURE_LEDGER_GATE_INTERVAL_MS: 0, ERASURE_LEDGER_GRACE_MS: 0, ...env })[key] }) as unknown as ConfigService<Env, true>;

/** In-memory ledger that writes markers like the PostgreSQL sink does (the plain one is non-durable and skips them). */
class DurableMemorySink extends InMemoryErasureLedgerSink {
  override readonly durable = true as unknown as false;
}

/** Just enough of the database for status() and the membership replay path; records every write it is asked for. */
function fakeDatabase(markers: Array<{ eventId: string; note: string | null }>) {
  const writes: string[] = [];
  const query = (table: unknown) => (table === workspaces ? [{ id: WS }] : table === erasureLedgerApplied ? markers : []);
  const select = () => {
    let table: unknown;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => ((table = t), chain),
      where: () => chain,
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(query(table)).then(resolve, reject),
    };
    return chain;
  };
  const transaction = vi.fn(async () => {
    writes.push('transaction');
    throw new Error('the replay must not open a transaction without ERASURE_HMAC_SECRET');
  });
  return { database: { client: { select }, transaction } as unknown as DatabaseService, writes, transaction };
}

function membershipRemoval(eventId: string) {
  return {
    eventId,
    recordedAt: new Date(0).toISOString(),
    body: {
      kind: 'membership_revocation' as const,
      workspaceId: WS,
      subjectHmac: revocationSubjectHmac(SECRET, WS, USER),
      action: 'removed' as const,
      fromRole: null,
      toRole: null,
    },
  };
}

describe('ErasureLedgerGateState in production', () => {
  it('never treats disabled recovery as open in production', () => {
    expect(new ErasureLedgerGateState(true).isOpen()).toBe(false);
    expect(new ErasureLedgerGateState(false).isOpen()).toBe(true);
    const state = new ErasureLedgerGateState(true);
    state.set('open');
    expect(state.isOpen()).toBe(true);
  });
});

describe('recoveryEnforcement (M-b): which environments must have restore-safe recovery', () => {
  it.each([
    [{ NODE_ENV: 'production' }, true],
    [{ NODE_ENV: 'production', BRAYN_ENV: 'development' }, true],
    [{ BRAYN_ENV: 'production' }, true],
    [{ NODE_ENV: 'development', BRAYN_ENV: 'production' }, true],
    [{}, true], // NODE_ENV missing: a deployment that forgot it is never silently unprotected
    [{ NODE_ENV: 'staging' }, true],
    [{ NODE_ENV: 'development' }, false],
    [{ NODE_ENV: 'test' }, false],
    [{ NODE_ENV: 'development', BRAYN_ENV: 'development' }, false],
  ] as Array<[Record<string, string>, boolean]>)('%j -> enforced %s', (env, enforced) => {
    const result = recoveryEnforcement(env);
    expect(result.enforced).toBe(enforced);
    expect(result.reason).toBeTruthy();
  });

  it('start() logs the mode and its reason, and an enforced mode without a ledger stays closed', () => {
    const { enforced, reason } = recoveryEnforcement({});
    const state = new ErasureLedgerGateState(enforced, reason);
    const logger = makeLogger();
    const ledgerService = new ErasureLedgerService({} as DatabaseService, makeLogger(), makeConfig({}), null, null);
    new ErasureLedgerGateService(ledgerService, { replay: vi.fn() } as never, state, makeConfig({}), logger).start();
    expect(logger.event).toHaveBeenCalledWith('log', 'Restore-safe recovery enforced', 'ErasureLedgerGate', {
      enforced: true,
      reason: 'NODE_ENV not set to development or test',
    });
    expect(state.isOpen()).toBe(false);
  });
});

describe('ErasureLedgerGateService recovery prerequisites', () => {
  const ledger = (configured: { sink: boolean; checkpoint: boolean }) => {
    const service = new ErasureLedgerService(
      {} as DatabaseService,
      makeLogger(),
      makeConfig({}),
      configured.sink ? new DurableMemorySink() : null,
      configured.checkpoint ? new InMemoryHeadCheckpointStore() : null,
    );
    vi.spyOn(service, 'status');
    return service;
  };
  const replay = () => ({ replay: vi.fn() }) as unknown as ErasureLedgerReplayService;

  const cases: Array<[string, { sink: boolean; checkpoint: boolean }, Partial<Env>]> = [
    ['ERASURE_LEDGER_DATABASE_URL', { sink: false, checkpoint: true }, { ERASURE_HMAC_SECRET: SECRET }],
    ['ERASURE_LEDGER_CHECKPOINT_DATABASE_URL', { sink: true, checkpoint: false }, { ERASURE_HMAC_SECRET: SECRET }],
    ['ERASURE_HMAC_SECRET', { sink: true, checkpoint: true }, {}],
  ];

  it.each(cases)('production without %s: the gate closes, never reconciles and never opens', async (name, configured, env) => {
    const state = new ErasureLedgerGateState(true);
    const logger = makeLogger();
    const ledgerService = ledger(configured);
    const gate = new ErasureLedgerGateService(ledgerService, replay(), state, makeConfig({ NODE_ENV: 'production', ...env }), logger);

    gate.start();
    await gate.check();

    expect(state.isOpen()).toBe(false);
    expect(state.current.state).toBe('closed');
    expect(ledgerService.status).not.toHaveBeenCalled();
    expect(gate.missingPrerequisites()).toEqual([name]);
    // Names only: the log never carries a secret or a connection string.
    expect(logger.event).toHaveBeenCalledWith('error', expect.stringContaining('prerequisites missing'), 'ErasureLedgerGate', { missing: [name] });
    expect(JSON.stringify(logger.event.mock.calls)).not.toContain(SECRET);
  });

  it('production with everything configured reconciles before it opens', async () => {
    const state = new ErasureLedgerGateState(true);
    const ledgerService = ledger({ sink: true, checkpoint: true });
    vi.mocked(ledgerService.status).mockResolvedValue({
      integrityOk: true,
      restoreDetected: [],
      unconfirmedApplied: [],
      abortsToRecord: [],
      unapplied: [],
      unresolvedRetirements: [],
      settlingRetirements: [],
      pendingErasures: [],
    } as unknown as Awaited<ReturnType<ErasureLedgerService['status']>>);
    const gate = new ErasureLedgerGateService(ledgerService, replay(), state, makeConfig({ NODE_ENV: 'production', ERASURE_HMAC_SECRET: SECRET }), makeLogger());

    gate.start();
    expect(state.isOpen()).toBe(false);
    await gate.check();

    expect(ledgerService.status).toHaveBeenCalled();
    expect(state.current.state).toBe('open');
  });

  it('outside production a missing ledger still means disabled (open), as before', () => {
    const state = new ErasureLedgerGateState(false);
    new ErasureLedgerGateService(ledger({ sink: false, checkpoint: false }), replay(), state, makeConfig({ NODE_ENV: 'development' }), makeLogger()).start();
    expect(state.current.state).toBe('disabled');
    expect(state.isOpen()).toBe(true);
  });
});

describe('membership revocation replay without ERASURE_HMAC_SECRET', () => {
  it('refuses the entry instead of settling it as subject_absent, and touches nothing', async () => {
    const markers: Array<{ eventId: string; note: string | null }> = [];
    const { database, writes } = fakeDatabase(markers);
    const sink = new DurableMemorySink();
    const ledgerService = new ErasureLedgerService(database, makeLogger(), makeConfig({}), sink, null);
    const stored = await sink.append(membershipRemoval('membership_revocation:m1'));
    const logger = makeLogger();
    const replay = new ErasureLedgerReplayService(ledgerService, database, {} as never, {} as never, {} as never, logger);

    await expect(replay.applyOne(stored as StoredErasureLedgerEntry, true)).rejects.toThrow(/needs ERASURE_HMAC_SECRET/);

    expect(writes).toEqual([]);
    expect(markers).toEqual([]);
    expect(logger.event).toHaveBeenCalledWith('error', expect.stringContaining('ERASURE_HMAC_SECRET is not configured'), 'ErasureLedgerReplay', {
      eventId: stored.eventId,
      workspaceId: WS,
    });
  });

  it('refuses an entry recorded under a different secret (rotated, or another backend) before touching anything', async () => {
    const markers: Array<{ eventId: string; note: string | null }> = [];
    const { database, writes } = fakeDatabase(markers);
    const sink = new DurableMemorySink();
    const OTHER = 'throwaway-local-hmac-secret-rotated-0123456789';
    const ledgerService = new ErasureLedgerService(database, makeLogger(), makeConfig({ ERASURE_HMAC_SECRET: OTHER }), sink, null);
    const stored = await sink.append({ ...membershipRemoval('membership_revocation:m3'), body: { ...membershipRemoval('x').body, keyId: fingerprint(SECRET) } });
    const logger = makeLogger();
    const replay = new ErasureLedgerReplayService(ledgerService, database, {} as never, {} as never, {} as never, logger);

    await expect(replay.applyOne(stored as StoredErasureLedgerEntry, true)).rejects.toThrow(/different ERASURE_HMAC_SECRET/);
    expect(writes).toEqual([]);
    expect(markers).toEqual([]);
    expect(logger.event).toHaveBeenCalledWith('error', expect.stringContaining('different ERASURE_HMAC_SECRET'), 'ErasureLedgerReplay', {
      eventId: stored.eventId,
      workspaceId: WS,
      entryKeyId: fingerprint(SECRET),
      configuredKeyId: fingerprint(OTHER),
    });
    expect(JSON.stringify(logger.event.mock.calls)).not.toContain(SECRET);
    expect(JSON.stringify(logger.event.mock.calls)).not.toContain(OTHER);
  });

  it('after a restore, the gate stays closed and the removed member is not let back in', async () => {
    const markers: Array<{ eventId: string; note: string | null }> = [];
    const { database, writes } = fakeDatabase(markers);
    const sink = new DurableMemorySink();
    const ledgerService = new ErasureLedgerService(database, makeLogger(), makeConfig({}), sink, new InMemoryHeadCheckpointStore());
    // Committed and confirmed before the restore; the restored database has no marker for it.
    const stored = await sink.append(membershipRemoval('membership_revocation:m2'));
    await sink.confirm(stored.eventId);
    const logger = makeLogger();
    const replay = new ErasureLedgerReplayService(ledgerService, database, {} as never, {} as never, {} as never, logger);
    const state = new ErasureLedgerGateState(false);
    const gate = new ErasureLedgerGateService(ledgerService, replay, state, makeConfig({ NODE_ENV: 'development' }), logger);

    gate.start();
    await gate.check();

    expect(state.current.state).toBe('closed');
    expect(state.isOpen()).toBe(false);
    expect(writes).toEqual([]);
    expect(markers).toEqual([]);
    expect((await ledgerService.status({ graceMs: 0 })).restoreDetected.map((e) => e.eventId)).toEqual([stored.eventId]);
  });
});
