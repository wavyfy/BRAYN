import { describe, expect, it, vi } from 'vitest';
import type { DatabaseService } from '../../database/database.service';
import type { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { canonicalJson, validateEntry, verifyChain, type ErasureLedgerEntry } from './erasure-ledger.entry';
import type { ExecutionContext } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Reflector } from '@nestjs/core';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { ServiceUnavailableError } from '../../common/errors/app-error';
import type { Env } from '../../config/env.schema';
import { complianceLedgerEventId } from '../integration/providers/shopify/shopify-compliance.service';
import { ErasureLedgerGateState } from './erasure-ledger-gate.state';
import { RestoreGateGuard } from './restore-gate.guard';
import {
  ErasureLedgerConflictError,
  InMemoryErasureLedgerSink,
  InMemoryHeadCheckpointStore,
  PostgresErasureLedgerSink,
  type LedgerHeadCheckpointStore,
} from './erasure-ledger.sink';
import { ErasureLedgerService } from './erasure-ledger.service';

const WS = '11111111-1111-4111-8111-111111111111';
const CUSTOMER = '22222222-2222-4222-8222-222222222222';
const entry = (eventId: string, overrides: Partial<ErasureLedgerEntry> = {}): ErasureLedgerEntry => ({
  eventId,
  recordedAt: '2026-12-11T00:00:00.000Z',
  body: { kind: 'person_erasure', workspaceId: WS, canonicalCustomerId: CUSTOMER },
  ...overrides,
});
const logger = { event: vi.fn() } as unknown as StructuredLoggerService;

describe('erasure ledger entries and chain', () => {
  it('hashes key order independently', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { f: 1, e: 0 }], c: null } })).toBe('{"a":{"c":null,"d":[2,{"e":0,"f":1}]},"b":1}');
  });

  it('rejects malformed entries, including anything that could carry raw personal data', () => {
    expect(() => validateEntry(entry('bad id with spaces'))).toThrow('eventId');
    expect(() => validateEntry(entry('e1', { body: { kind: 'person_erasure', workspaceId: 'x', canonicalCustomerId: CUSTOMER } }))).toThrow('workspaceId');
    expect(() =>
      validateEntry(
        entry('e1', {
          body: { kind: 'tombstones', workspaceId: WS, forEventId: 'e0', tombstones: [{ kind: 'email', valueHmac: 'jane@example.com', keyId: '0123456789abcdef' }] },
        }),
      ),
    ).toThrow('valueHmac');
    const aiKey = { kind: 'ai_credential_revocation', workspaceId: WS, credentialId: CUSTOMER, version: 2, action: 'replaced' } as const;
    expect(() => validateEntry(entry('e1', { body: aiKey }))).not.toThrow();
    expect(() => validateEntry(entry('e1', { body: { ...aiKey, credentialId: 'sk-not-an-id' } }))).toThrow('credentialId');
    expect(() => validateEntry(entry('e1', { body: { ...aiKey, version: 0 } }))).toThrow('version');
    expect(() => validateEntry(entry('e1', { body: { ...aiKey, version: 1.5 } }))).toThrow('version');
    expect(() => validateEntry(entry('e1', { body: { ...aiKey, action: 'disabled' as 'revoked' } }))).toThrow('action');
  });

  it('appends idempotently by event id and refuses a different body under the same id', async () => {
    const sink = new InMemoryErasureLedgerSink();
    const first = await sink.append(entry('e1'));
    const again = await sink.append(entry('e1', { recordedAt: '2026-12-12T00:00:00.000Z' }));
    expect(again.seq).toBe(first.seq);
    expect(await sink.readAll()).toHaveLength(1);
    await expect(
      sink.append(entry('e1', { body: { kind: 'person_erasure', workspaceId: WS, canonicalCustomerId: '33333333-3333-4333-8333-333333333333' } })),
    ).rejects.toBeInstanceOf(ErasureLedgerConflictError);
  });

  it('detects an edited, removed or cut-off entry', async () => {
    const sink = new InMemoryErasureLedgerSink();
    for (const id of ['e1', 'e2', 'e3']) await sink.append(entry(id));
    const intact = await sink.readAll();
    const head = { seq: 3, entryHash: intact[2]!.entryHash };
    expect(verifyChain(intact, head).ok).toBe(true);

    const edited = structuredClone(intact);
    (edited[1]!.body as { canonicalCustomerId: string }).canonicalCustomerId = '33333333-3333-4333-8333-333333333333';
    expect(verifyChain(edited).problems).toContainEqual({ seq: 2, problem: 'entry_hash_mismatch' });

    const removed = [intact[0]!, intact[2]!];
    expect(verifyChain(removed).ok).toBe(false);

    const cut = intact.slice(0, 2);
    expect(verifyChain(cut).ok).toBe(true); // a cut tail looks valid on its own…
    expect(verifyChain(cut, head)).toMatchObject({ ok: false, headMismatch: true }); // …but not against the kept head
  });

  it('refuses a ledger URL that is the application database', () => {
    expect(() => new PostgresErasureLedgerSink('postgresql://u:p@db.example:5432/app', 'postgresql://x:y@DB.example/app')).toThrow(
      'must be stored independently',
    );
  });
});

describe('ErasureLedgerService', () => {
  const database = {} as DatabaseService;
  const config = { get: () => 'throwaway-local-hmac-secret' } as unknown as ConfigService<Env, true>;
  const make = (sink: InMemoryErasureLedgerSink | null, checkpoint: LedgerHeadCheckpointStore | null = null) =>
    new ErasureLedgerService(database, logger, config, sink, checkpoint);
  const tx = {} as NodePgDatabase;

  it('fails closed when no ledger is configured: the erasure never runs', async () => {
    const perform = vi.fn();
    await expect(make(null).runLedgered(entry('e1'), perform)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(perform).not.toHaveBeenCalled();
  });

  it('fails closed when the ledger write fails: the erasure never runs and nothing is recorded', async () => {
    const sink = new InMemoryErasureLedgerSink();
    sink.failNext = 1;
    const perform = vi.fn();
    await expect(make(sink).runLedgered(entry('e1'), perform)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(perform).not.toHaveBeenCalled();
    expect(await sink.readAll()).toHaveLength(0);
  });

  it('fails closed when the independent head checkpoint cannot be written', async () => {
    const checkpoint: LedgerHeadCheckpointStore = { record: vi.fn().mockRejectedValue(new Error('down')), latest: vi.fn(), close: vi.fn() };
    const perform = vi.fn();
    await expect(make(new InMemoryErasureLedgerSink(), checkpoint).runLedgered(entry('e1'), perform)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(perform).not.toHaveBeenCalled();
  });

  it('writes the ledger and checkpoint BEFORE the erasure, and confirms only after it committed', async () => {
    const sink = new InMemoryErasureLedgerSink();
    const checkpoint = new InMemoryHeadCheckpointStore();
    const seen: Array<[number, number | undefined, boolean]> = [];
    await make(sink, checkpoint).runLedgered(entry('e1'), async (options) => {
      seen.push([(await sink.readAll()).length, (await checkpoint.latest())?.seq, (await sink.readConfirmations()).has('e1')]);
      expect(options.inTransaction).toBeTypeOf('function');
    });
    expect(seen).toEqual([[1, 1, false]]);
    expect((await sink.readConfirmations()).has('e1')).toBe(true);
  });

  it('never confirms an erasure whose transaction failed (rolled back): it stays an unconfirmed intent', async () => {
    const sink = new InMemoryErasureLedgerSink();
    await expect(make(sink).runLedgered(entry('e1'), () => Promise.reject(new Error('rollback')))).rejects.toThrow('rollback');
    expect(await sink.readAll()).toHaveLength(1);
    expect((await sink.readConfirmations()).size).toBe(0);
  });

  it('a revocation still runs when the ledger is down (security first), unrecorded', async () => {
    const sink = new InMemoryErasureLedgerSink();
    sink.failNext = 1;
    const perform = vi.fn(async (mark: (tx: NodePgDatabase) => Promise<void>) => {
      await mark(tx);
      return 'revoked';
    });
    const body = { kind: 'integration_revocation' as const, workspaceId: WS, integrationId: CUSTOMER };
    await expect(make(sink).runRevocation(body, perform)).resolves.toBe('revoked');
    expect(perform).toHaveBeenCalledOnce();
    expect(await sink.readAll()).toHaveLength(0);
  });

  it('confirms a revocation only when it marked a real change', async () => {
    const sink = new InMemoryErasureLedgerSink();
    const service = make(sink);
    const markApplied = vi.spyOn(service, 'markApplied').mockResolvedValue();
    const body = { kind: 'integration_revocation' as const, workspaceId: WS, integrationId: CUSTOMER };
    await service.runRevocation(body, async () => 'nothing to revoke');
    await service.runRevocation(body, async (mark) => mark(tx));
    const entries = await sink.readAll();
    const confirmed = await sink.readConfirmations();
    expect(entries).toHaveLength(2);
    expect(confirmed.has(entries[0]!.eventId)).toBe(false);
    expect(confirmed.has(entries[1]!.eventId)).toBe(true);
    expect(markApplied).toHaveBeenCalledOnce();
  });

  it('hashes revocation subjects per workspace', () => {
    const service = make(null);
    expect(service.subjectHmac(WS, CUSTOMER)).toMatch(/^[0-9a-f]{64}$/);
    expect(service.subjectHmac(WS, CUSTOMER)).not.toBe(service.subjectHmac('99999999-9999-4999-8999-999999999999', CUSTOMER));
  });
});

describe('RestoreGateGuard', () => {
  const context = (decorated: boolean) => {
    const reflector = { getAllAndOverride: () => decorated } as unknown as Reflector;
    return { reflector, ctx: { getHandler: () => null, getClass: () => null } as unknown as ExecutionContext };
  };

  it('lets everything through while open or disabled', () => {
    const state = new ErasureLedgerGateState();
    const { reflector, ctx } = context(false);
    expect(new RestoreGateGuard(state, reflector).canActivate(ctx)).toBe(true);
    state.set('open');
    expect(new RestoreGateGuard(state, reflector).canActivate(ctx)).toBe(true);
  });

  it('answers 503 while closed, except for routes available during a restore', () => {
    const state = new ErasureLedgerGateState();
    state.set('closed', 'restore detected');
    expect(() => new RestoreGateGuard(state, context(false).reflector).canActivate(context(false).ctx)).toThrow(ServiceUnavailableError);
    expect(new RestoreGateGuard(state, context(true).reflector).canActivate(context(true).ctx)).toBe(true);
  });
});

describe('complianceLedgerEventId', () => {
  it('is stable per delivery and holder, and never trusts an unexpected header as an id', () => {
    expect(complianceLedgerEventId('b54557e4-bdd9-4b37-8a5f-bf7d70bcd043', 'i1')).toBe('shopify-compliance:b54557e4-bdd9-4b37-8a5f-bf7d70bcd043:i1');
    expect(complianceLedgerEventId('x y\n<z>', 'i1')).toMatch(/^shopify-compliance:[0-9a-f]{64}:i1$/);
    expect(complianceLedgerEventId('w', 'i1')).not.toBe(complianceLedgerEventId('w', 'i2'));
  });
});
