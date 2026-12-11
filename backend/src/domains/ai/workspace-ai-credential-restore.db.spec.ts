import { randomUUID } from 'node:crypto';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { and, eq, inArray } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { AppModule } from '../../app.module';
import { ServiceUnavailableError } from '../../common/errors/app-error';
import { registerHttpLogging } from '../../common/logging/http-logging.hook';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseService } from '../../database/database.service';
import { erasureLedgerApplied } from '../../database/schema/erasure-ledger-applied';
import { users } from '../../database/schema/users';
import { aiCredentialCheckWindows, workspaceAiCredentials, workspaceAiUsageDaily } from '../../database/schema/workspace-ai-credentials';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { workspaces } from '../../database/schema/workspaces';
import type { ErasureLedgerEntry, StoredErasureLedgerEntry } from '../erasure-ledger/erasure-ledger.entry';
import { ErasureLedgerGateService } from '../erasure-ledger/erasure-ledger-gate.service';
import { ErasureLedgerGateState } from '../erasure-ledger/erasure-ledger-gate.state';
import { ErasureLedgerReplayService } from '../erasure-ledger/erasure-ledger-replay.service';
import {
  ERASURE_LEDGER_SINK,
  ErasureLedgerService,
  RETIREMENT_ORIGIN_DEADLINE_MS,
  RETIREMENT_SETTLE_MS,
} from '../erasure-ledger/erasure-ledger.service';
import { PostgresErasureLedgerSink, type ErasureLedgerSink } from '../erasure-ledger/erasure-ledger.sink';
import { AiGatewayService } from './ai-gateway.service';
import { AI_PROVIDER, type AiCredential, type AiGenerateRequest } from './ai-provider.interface';
import { WorkspaceAiCredentialService } from './workspace-ai-credential.service';
import { assertLoopbackDatabaseUrl } from '../../test-support/assert-loopback-database';

vi.mock('@clerk/backend', () => ({ verifyToken: vi.fn(async (token: string) => ({ sub: token })) }));

const MODEL = 'gpt-5.6-luna';
const key = (tag: string) => `sk-test-restore-${tag}-${randomUUID().replaceAll('-', '')}`;

const provider = {
  name: 'openai',
  verify: vi.fn(async () => undefined),
  generate: vi.fn(async (_request: AiGenerateRequest, credential: AiCredential) => ({
    content: 'ok',
    model: credential.model,
    provider: 'openai',
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  })),
};

/** Same helper as erasure-ledger.db.spec: a sibling database on the same disposable server, with fresh ledger tables. */
async function siblingDatabase(url: string, suffix: string): Promise<string> {
  const target = new URL(url);
  const name = `${target.pathname.slice(1)}_${suffix}`;
  target.pathname = `/${name}`;
  const admin = new Client({ connectionString: url });
  await admin.connect();
  try {
    const found = await admin.query('select 1 from pg_database where datname = $1', [name]);
    if (!found.rowCount) await admin.query(`create database "${name}"`);
  } finally {
    await admin.end();
  }
  const store = new Client({ connectionString: target.toString() });
  await store.connect();
  await store.query('drop table if exists erasure_ledger, erasure_ledger_confirmations, erasure_ledger_head');
  await store.end();
  return target.toString();
}

type CredentialRow = typeof workspaceAiCredentials.$inferSelect;

/**
 * Restore-safe BYOK key retirement (revoke and replace) through the erasure ledger of PR #67: a real application
 * database plus separate ledger and checkpoint databases, the real HTTP routes and the restore gate. A restore is
 * simulated by putting the credential row back exactly as an older copy held it and dropping the markers it lacks.
 * Synthetic keys only.
 */
describe('BYOK key retirement survives a database restore (real DB, erasure ledger)', { timeout: 120_000 }, () => {
  type Instance = Awaited<ReturnType<typeof makeApp>>;
  let one: Instance;
  let two: Instance;
  let db: DatabaseService;
  let ledgerUrl = '';
  const restoreEnv: Record<string, string | undefined> = {};
  const createdWorkspaces: string[] = [];
  const createdClerkIds: string[] = [];
  const restartedApps: Instance[] = [];

  /**
   * A freshly started instance (as after a restore: every instance is restarted) whose steady-state grace is the
   * production default of 10 minutes, so only the first-reconciliation rule can make it apply a young retirement.
   */
  async function restartedApp(): Promise<Instance> {
    const instance = await makeApp();
    restartedApps.push(instance);
    const get = instance.config.get.bind(instance.config);
    vi.spyOn(instance.config, 'get').mockImplementation(((name: string, options?: unknown) =>
      name === 'ERASURE_LEDGER_GRACE_MS' ? 600_000 : get(name as never, options as never)) as never);
    instance.gateState.set('closed', 'awaiting first ledger reconciliation'); // what start() does at boot
    return instance;
  }

  async function makeApp() {
    const ref = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(AI_PROVIDER).useValue(provider).compile();
    const app = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
    registerHttpLogging(app.getHttpAdapter().getInstance(), new StructuredLoggerService());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    return {
      app,
      ledger: ref.get(ErasureLedgerService),
      sink: ref.get<ErasureLedgerSink>(ERASURE_LEDGER_SINK),
      replay: ref.get(ErasureLedgerReplayService),
      gate: ref.get(ErasureLedgerGateService),
      gateState: ref.get(ErasureLedgerGateState),
      credentials: ref.get(WorkspaceAiCredentialService),
      gateway: ref.get(AiGatewayService),
      config: ref.get(ConfigService),
    };
  }

  async function workspace() {
    const [ws] = await db.client.insert(workspaces).values({ name: `byok-restore-${randomUUID()}` }).returning();
    createdWorkspaces.push(ws!.id);
    const token = `user_byok_restore_${randomUUID()}`;
    createdClerkIds.push(token);
    const [user] = await db.client.insert(users).values({ clerkUserId: token }).returning();
    await db.client.insert(workspaceMemberships).values({ workspaceId: ws!.id, userId: user!.id, role: 'owner' });
    return { id: ws!.id, token };
  }
  type Ws = Awaited<ReturnType<typeof workspace>>;

  const call = (method: 'PUT' | 'DELETE' | 'PATCH' | 'POST', url: string, token: string, payload?: object) =>
    one.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  const save = (ws: Ws, apiKey: string) => call('PUT', `/workspaces/${ws.id}/ai-provider`, ws.token, { apiKey, model: MODEL });
  const revoke = (ws: Ws) => call('DELETE', `/workspaces/${ws.id}/ai-provider`, ws.token);
  const ask = (ws: Ws) => call('POST', `/workspaces/${ws.id}/merchant-business-analyst/ask`, ws.token, { question: 'How many customers do we have?' });
  const rowOf = async (wsId: string): Promise<CredentialRow | undefined> =>
    (await db.client.select().from(workspaceAiCredentials).where(eq(workspaceAiCredentials.workspaceId, wsId)))[0];
  const markerOf = async (eventId: string) => (await db.client.select().from(erasureLedgerApplied).where(eq(erasureLedgerApplied.eventId, eventId)))[0];
  /** The most recent AI key retirement intent (abort records may follow it). */
  const lastIntent = async (): Promise<StoredErasureLedgerEntry> =>
    (await lastEntries(50)).filter((e) => e.body.kind === 'ai_credential_revocation').at(-1)!;
  const confirmedIn = async (eventId: string) => (await one.ledger.status({ graceMs: 0 })).confirmations.has(eventId);
  const lastEntries = async (count: number): Promise<StoredErasureLedgerEntry[]> => {
    const sink = new PostgresErasureLedgerSink(ledgerUrl, process.env.DATABASE_URL);
    try {
      return (await sink.readAll()).slice(-count);
    } finally {
      await sink.close();
    }
  };
  /** What an older copy of the database holds: this credential row as it was, and none of the given markers. */
  async function restore(wsId: string, snapshot: CredentialRow | undefined, eventIds: string[]) {
    await db.client.delete(workspaceAiCredentials).where(eq(workspaceAiCredentials.workspaceId, wsId));
    if (snapshot) await db.client.insert(workspaceAiCredentials).values(snapshot);
    if (eventIds.length) await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.eventId, eventIds));
  }
  const entry = (body: ErasureLedgerEntry['body']): ErasureLedgerEntry => ({
    eventId: `test:${randomUUID()}`,
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    body,
  });

  beforeAll(async () => {
    // First statement: nothing below (database creation, ledger tables, unfiltered marker deletion) runs elsewhere.
    const appUrl = assertLoopbackDatabaseUrl(process.env.DATABASE_URL);
    ledgerUrl = await siblingDatabase(appUrl, 'erasure_ledger');
    const env = {
      ERASURE_LEDGER_DATABASE_URL: ledgerUrl,
      ERASURE_LEDGER_CHECKPOINT_DATABASE_URL: await siblingDatabase(appUrl, 'erasure_checkpoint'),
      ERASURE_LEDGER_GRACE_MS: '0',
      ERASURE_HMAC_SECRET: process.env.ERASURE_HMAC_SECRET ?? 'throwaway-local-hmac-secret-0123456789abcdef',
      CLERK_SECRET_KEY: 'test-secret',
    };
    for (const [name, value] of Object.entries(env)) {
      restoreEnv[name] = process.env[name];
      process.env[name] = value;
    }
    one = await makeApp();
    two = await makeApp();
    db = one.app.get(DatabaseService);
    expect(one.ledger.isConfigured()).toBe(true);
    // Markers left by an earlier run belong to a ledger that was just dropped.
    await db.client.delete(erasureLedgerApplied);
  }, 60_000);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  /** Moves this process's clock past RETIREMENT_SETTLE_MS (only Date; timers and the database are untouched). */
  const afterSettle = () => {
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now + RETIREMENT_SETTLE_MS + 5_000);
  };
  const abortRecorded = async (eventId: string) => (await one.ledger.status({ graceMs: 0 })).aborted.has(eventId);
  const retire = (ws: { id: string }, row: CredentialRow, action: 'revoked' | 'replaced' = 'revoked') =>
    ({ kind: 'ai_credential_revocation', workspaceId: ws.id, credentialId: row.id, version: row.version, action }) as const;

  afterAll(async () => {
    vi.restoreAllMocks();
    if (db?.isConfigured() && createdWorkspaces.length) {
      await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.workspaceId, createdWorkspaces));
      await db.client.delete(workspaceAiUsageDaily).where(inArray(workspaceAiUsageDaily.workspaceId, createdWorkspaces));
      await db.client.delete(workspaceAiCredentials).where(inArray(workspaceAiCredentials.workspaceId, createdWorkspaces));
      await db.client.delete(workspaceMemberships).where(inArray(workspaceMemberships.workspaceId, createdWorkspaces));
      await db.client.delete(workspaces).where(inArray(workspaces.id, createdWorkspaces));
      const created = await db.client.select({ id: users.id }).from(users).where(inArray(users.clerkUserId, createdClerkIds));
      if (created.length) await db.client.delete(aiCredentialCheckWindows).where(inArray(aiCredentialCheckWindows.userId, created.map((u) => u.id)));
      await db.client.delete(users).where(inArray(users.clerkUserId, createdClerkIds));
    }
    await one?.app.close();
    await two?.app.close();
    for (const instance of restartedApps) await instance.app.close();
    for (const [name, value] of Object.entries(restoreEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }, 60_000);

  it('revoke, then restore an older backup: the gate blocks AI, replay deletes the key again, then the gate opens', async () => {
    const ws = await workspace();
    const secret = key('revoke');
    expect((await save(ws, secret)).statusCode).toBe(200);
    const snapshot = (await rowOf(ws.id))!;
    expect((await revoke(ws)).statusCode).toBe(204);
    expect(await rowOf(ws.id)).toBeUndefined();

    const [intent] = await lastEntries(1);
    expect(intent!.body).toEqual({ kind: 'ai_credential_revocation', workspaceId: ws.id, credentialId: snapshot.id, version: snapshot.version, action: 'revoked' });
    expect(JSON.stringify(intent)).not.toContain(secret.slice(-8)); // no key material in the ledger
    expect(await markerOf(intent!.eventId)).toMatchObject({ source: 'live', kind: 'ai_credential_revocation' });
    expect((await one.ledger.status({ graceMs: 0 })).confirmations.has(intent!.eventId)).toBe(true);

    await restore(ws.id, snapshot, [intent!.eventId]);
    expect((await one.ledger.status({ graceMs: 0 })).restoreDetected.map((e) => e.eventId)).toContain(intent!.eventId);

    // As at startup: closed until reconciled. The restored (revoked) key must not be usable by any path.
    one.gateState.set('closed', 'database restore detected');
    expect((await ask(ws)).statusCode).toBe(503);
    await expect(one.credentials.resolveForUse(ws.id)).rejects.toBeInstanceOf(ServiceUnavailableError);
    await expect(one.gateway.generate({ workspaceId: ws.id, messages: [{ role: 'user', content: 'hi' }] } as never)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(provider.generate).not.toHaveBeenCalled();

    const states: string[] = [];
    const set = one.gateState.set.bind(one.gateState);
    const spy = vi.spyOn(one.gateState, 'set').mockImplementation((state, reason) => {
      states.push(state);
      set(state, reason);
    });
    await one.gate.check();
    spy.mockRestore();
    expect(states).toEqual(['closed', 'open']);
    expect(await rowOf(ws.id)).toBeUndefined();
    expect(await markerOf(intent!.eventId)).toMatchObject({ source: 'replay' });
    const res = await ask(ws);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('AI_NOT_CONFIGURED');
  });

  it('replace, then restore an older backup: the retired key is deleted again, never used', async () => {
    const ws = await workspace();
    expect((await save(ws, key('old'))).statusCode).toBe(200);
    const old = (await rowOf(ws.id))!;
    expect((await save(ws, key('new'))).statusCode).toBe(200);
    const current = (await rowOf(ws.id))!;
    expect(current).toMatchObject({ id: old.id, version: old.version + 1 });
    expect(current.encryptedApiKey).not.toBe(old.encryptedApiKey);

    const [intent] = await lastEntries(1);
    expect(intent!.body).toEqual({ kind: 'ai_credential_revocation', workspaceId: ws.id, credentialId: old.id, version: old.version, action: 'replaced' });
    expect(await markerOf(intent!.eventId)).toMatchObject({ source: 'live' });

    await restore(ws.id, old, [intent!.eventId]);
    await one.gate.check();
    expect(await rowOf(ws.id)).toBeUndefined();
    expect(one.gateState.current.state).toBe('open');
    // The owner can add a key again (a new row id, untouched by the old entry).
    expect((await save(ws, key('again'))).statusCode).toBe(200);
    expect((await rowOf(ws.id))!.id).not.toBe(old.id);
  });

  it('intent recorded but the transaction fails: key unchanged, decided aborted in the database and the ledger, never replayed', async () => {
    const ws = await workspace();
    expect((await save(ws, key('keep'))).statusCode).toBe(200);
    const before = (await rowOf(ws.id))!;
    vi.spyOn(one.ledger, 'claimMarker').mockRejectedValueOnce(new Error('crash before commit'));
    expect((await save(ws, key('lost'))).statusCode).toBe(500);
    const intent = await lastIntent();
    expect((await lastEntries(1))[0]!.body).toEqual({ kind: 'revocation_aborted', workspaceId: ws.id, forEventId: intent.eventId });
    expect(intent.body).toMatchObject({ kind: 'ai_credential_revocation', credentialId: before.id, action: 'replaced' });
    expect(await rowOf(ws.id)).toEqual(before); // rolled back: same key, same version
    expect(await markerOf(intent.eventId)).toMatchObject({ source: 'live', note: 'aborted' });
    expect(await confirmedIn(intent.eventId)).toBe(false);

    // A restore loses the marker: the ledger's abort record still keeps replay away from the valid key.
    await restore(ws.id, before, [intent.eventId]);
    afterSettle();
    const report = await one.replay.replay({ apply: true });
    expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: intent.eventId, result: 'aborted_not_replayed' }));
    expect(await confirmedIn(intent.eventId)).toBe(false); // a skipped intent is never confirmed by replay
    await one.gate.check();
    expect(await confirmedIn(intent.eventId)).toBe(false); // nor by the gate's confirmation repair
    expect(await rowOf(ws.id)).toEqual(before);
  });

  it('transaction commits but the confirmation fails: the gate repairs it, so a later restore still replays', async () => {
    const ws = await workspace();
    expect((await save(ws, key('first'))).statusCode).toBe(200);
    const old = (await rowOf(ws.id))!;
    vi.spyOn(one.sink, 'confirm').mockRejectedValueOnce(new Error('ledger unreachable'));
    expect((await save(ws, key('second'))).statusCode).toBe(200);
    const [intent] = await lastEntries(1);
    expect(await markerOf(intent!.eventId)).toMatchObject({ source: 'live' });
    expect((await one.ledger.status({ graceMs: 0 })).unconfirmedApplied).toContain(intent!.eventId);

    await one.gate.check();
    expect((await one.ledger.status({ graceMs: 0 })).confirmations.has(intent!.eventId)).toBe(true);
    await restore(ws.id, old, [intent!.eventId]);
    await one.gate.check();
    expect(await rowOf(ws.id)).toBeUndefined();
  });

  it('a newer credential is preserved: a re-added key (new id) and a later version are never touched', async () => {
    const readded = await workspace();
    expect((await save(readded, key('r1'))).statusCode).toBe(200);
    expect((await revoke(readded)).statusCode).toBe(204);
    const [revokeIntent] = await lastEntries(1);
    expect((await save(readded, key('r2'))).statusCode).toBe(200);
    const newKey = (await rowOf(readded.id))!;

    const replaced = await workspace();
    expect((await save(replaced, key('v1'))).statusCode).toBe(200);
    expect((await save(replaced, key('v2'))).statusCode).toBe(200);
    expect((await save(replaced, key('v3'))).statusCode).toBe(200);
    const [v1Intent, v2Intent] = await lastEntries(2);
    expect([v1Intent!.body, v2Intent!.body]).toMatchObject([{ version: 1 }, { version: 2 }]);
    const v3 = (await rowOf(replaced.id))!;
    expect(v3.version).toBe(3);

    // Markers lost (e.g. a restore of a copy that already held the newer keys): replay must leave them alone.
    await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.eventId, [revokeIntent!.eventId, v1Intent!.eventId, v2Intent!.eventId]));
    const report = await one.replay.replay({ apply: true });
    expect(report.failed).toBeNull();
    for (const e of [revokeIntent!, v1Intent!, v2Intent!]) {
      expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: e.eventId, result: 'subject_absent' }));
    }
    expect(await rowOf(readded.id)).toEqual(newKey);
    expect(await rowOf(replaced.id)).toEqual(v3);
  });

  it('a concurrent change makes a replace fail with a conflict, unconfirmed, and keeps the newer key', async () => {
    const ws = await workspace();
    expect((await save(ws, key('race'))).statusCode).toBe(200);
    const winner = key('winner');
    // Another instance replaces the key between this request's read and its update.
    const original = one.ledger.runRetirement.bind(one.ledger);
    vi.spyOn(one.ledger, 'runRetirement').mockImplementationOnce(async (body, perform, refused) => {
      expect((await two.app.inject({ method: 'PUT', url: `/workspaces/${ws.id}/ai-provider`, headers: { authorization: `Bearer ${ws.token}` }, payload: { apiKey: winner, model: MODEL } })).statusCode).toBe(200);
      return original(body, perform, refused);
    });
    const res = await save(ws, key('loser'));
    expect(res.statusCode).toBe(409);
    const row = (await rowOf(ws.id))!;
    expect(row.keyHint).toBe(winner.slice(-4));
    expect(row.version).toBe(2);
    const loserIntent = await lastIntent();
    expect(await markerOf(loserIntent!.eventId)).toMatchObject({ note: 'aborted' });
    expect(await abortRecorded(loserIntent.eventId)).toBe(true);
    expect((await one.ledger.status({ graceMs: 0 })).confirmations.has(loserIntent!.eventId)).toBe(false);
    const report = await one.replay.replay({ apply: true });
    expect(report.outcomes.map((o) => o.eventId)).not.toContain(loserIntent.eventId); // decided here: nothing to replay
    expect((await rowOf(ws.id))!.keyHint).toBe(winner.slice(-4));
  });

  it('interrupted replay resumes where it stopped; a duplicate replay is a no-op', async () => {
    const spaces = [await workspace(), await workspace(), await workspace()];
    const snapshots: CredentialRow[] = [];
    const intents: StoredErasureLedgerEntry[] = [];
    for (const ws of spaces) {
      expect((await save(ws, key('i'))).statusCode).toBe(200);
      snapshots.push((await rowOf(ws.id))!);
      expect((await revoke(ws)).statusCode).toBe(204);
      intents.push((await lastEntries(1))[0]!);
    }
    for (let i = 0; i < spaces.length; i++) await restore(spaces[i]!.id, snapshots[i], [intents[i]!.eventId]);

    const original = one.replay.applyOne.bind(one.replay);
    let calls = 0;
    const spy = vi.spyOn(one.replay, 'applyOne').mockImplementation((...args) => (++calls === 2 ? Promise.reject(new Error('crash during recovery')) : original(...args)));
    const interrupted = await one.replay.replay({ apply: true });
    expect(interrupted.failed).toMatchObject({ eventId: intents[1]!.eventId, error: 'crash during recovery' });
    expect(interrupted.remaining).toBe(1);
    expect(await rowOf(spaces[0]!.id)).toBeUndefined();
    expect(await rowOf(spaces[1]!.id)).toBeDefined();
    expect(await rowOf(spaces[2]!.id)).toBeDefined();
    spy.mockRestore();

    const resumed = await one.replay.replay({ apply: true });
    expect(resumed.failed).toBeNull();
    expect(resumed.outcomes.map((o) => o.eventId)).toEqual([intents[1]!.eventId, intents[2]!.eventId]);
    for (const ws of spaces) expect(await rowOf(ws.id)).toBeUndefined();
    expect((await one.replay.replay({ apply: true })).outcomes).toEqual([]);
  });

  it('two backend instances reconcile the same restore concurrently: the key is deleted once, both gates open', async () => {
    const ws = await workspace();
    expect((await save(ws, key('two'))).statusCode).toBe(200);
    const snapshot = (await rowOf(ws.id))!;
    expect((await revoke(ws)).statusCode).toBe(204);
    const [intent] = await lastEntries(1);
    await restore(ws.id, snapshot, [intent!.eventId]);
    one.gateState.set('closed');
    two.gateState.set('closed');

    await Promise.all([one.gate.check(), two.gate.check()]);
    expect(await rowOf(ws.id)).toBeUndefined();
    expect((await db.client.select().from(erasureLedgerApplied).where(eq(erasureLedgerApplied.eventId, intent!.eventId))).length).toBe(1);
    expect(one.gateState.current.state).toBe('open');
    expect(two.gateState.current.state).toBe('open');
  });

  it('ledger outage: replace and revoke are refused with 503, the key is unchanged and nothing is recorded', async () => {
    const ws = await workspace();
    expect((await save(ws, key('outage'))).statusCode).toBe(200);
    const before = (await rowOf(ws.id))!;
    const total = (await one.ledger.status({ graceMs: 0 })).total;
    vi.spyOn(one.sink, 'append').mockRejectedValueOnce(new Error('ledger down')).mockRejectedValueOnce(new Error('ledger down'));

    const replaced = await save(ws, key('during-outage'));
    expect(replaced.statusCode).toBe(503);
    expect(replaced.json().error.message).toMatch(/could not record the change safely\. Nothing was changed/);
    const revoked = await revoke(ws);
    expect(revoked.statusCode).toBe(503);
    expect(await rowOf(ws.id)).toEqual(before);
    expect((await one.ledger.status({ graceMs: 0 })).total).toBe(total);
  });

  it('commit without confirmation, then a restore: a restarted instance stays closed until the retirement settles, then retires the key', async () => {
    const ws = await workspace();
    expect((await save(ws, key('c1'))).statusCode).toBe(200);
    const old = (await rowOf(ws.id))!;
    vi.spyOn(one.sink, 'confirm').mockRejectedValueOnce(new Error('ledger unreachable'));
    expect((await save(ws, key('c2'))).statusCode).toBe(200);
    const intent = await lastIntent();
    expect(await confirmedIn(intent.eventId)).toBe(false);

    // The restore happens right away: an older copy, no marker, the confirmation never written.
    await restore(ws.id, old, [intent.eventId]);
    const restarted = await restartedApp();
    await restarted.gate.check();
    expect(restarted.gateState.current).toMatchObject({ state: 'closed', reason: 'waiting for recent AI key changes to settle' });
    await expect(restarted.credentials.resolveForUse(ws.id)).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(await rowOf(ws.id)).toEqual(old); // not applied while it could still be in flight

    afterSettle();
    await restarted.gate.check();
    expect(await rowOf(ws.id)).toBeUndefined();
    expect(restarted.gateState.current.state).toBe('open');
    expect(await markerOf(intent.eventId)).toMatchObject({ source: 'replay', note: null });
    expect(await confirmedIn(intent.eventId)).toBe(true);
  });

  it('a reconciled instance leaves a young unresolved retirement pending and stays open', async () => {
    const ws = await workspace();
    expect((await save(ws, key('g1'))).statusCode).toBe(200);
    const row = (await rowOf(ws.id))!;
    const restarted = await restartedApp();
    await restarted.gate.check(); // first pass: reconciled
    expect(restarted.gateState.current.state).toBe('open');
    const stored = await one.ledger.append(entry(retire(ws, row)));
    await restarted.gate.check();
    expect(await rowOf(ws.id)).toEqual(row);
    expect(restarted.gateState.current.state).toBe('open');
    // Once settled it is applied (its origin is gone: no marker was ever claimed).
    afterSettle();
    await restarted.gate.check();
    expect(await markerOf(stored.eventId)).toMatchObject({ source: 'replay' });
    expect(await rowOf(ws.id)).toBeUndefined();
  });

  it('lost COMMIT acknowledgement: the committed marker wins, so it is confirmed (never aborted) and a later restore replays it', async () => {
    const ws = await workspace();
    expect((await save(ws, key('a1'))).statusCode).toBe(200);
    const old = (await rowOf(ws.id))!;
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await transaction(fn);
      throw new Error('connection lost after COMMIT');
    });
    expect((await save(ws, key('a2'))).statusCode).toBe(500);
    const intent = await lastIntent();
    expect((await rowOf(ws.id))!.version).toBe(old.version + 1); // it did commit
    expect(await confirmedIn(intent.eventId)).toBe(true);
    expect(await abortRecorded(intent.eventId)).toBe(false);

    await restore(ws.id, old, [intent.eventId]);
    await one.gate.check();
    expect(await rowOf(ws.id)).toBeUndefined();
  });

  /** Runs a retirement whose own transaction is still open (in another backend's pool) when its caller gives up. */
  async function inFlight(ws: Ws, row: CredentialRow, finish: 'commit' | 'rollback', releaseAfterMs: number | null) {
    const other = two.app.get(DatabaseService);
    let release!: () => void;
    let committing: Promise<unknown> = Promise.resolve();
    const failure = one.ledger
      .runRetirement(
        retire(ws, row),
        async () => {
          const intent = await lastIntent();
          let begun!: () => void;
          const started = new Promise<void>((resolve) => (begun = resolve));
          committing = other
            .transaction(async (tx) => {
              await tx.delete(workspaceAiCredentials).where(eq(workspaceAiCredentials.id, row.id));
              await tx.insert(erasureLedgerApplied).values({ eventId: intent.eventId, workspaceId: ws.id, kind: intent.body.kind, seq: intent.seq, source: 'live' });
              begun();
              await new Promise<void>((resolve) => (release = resolve));
              if (finish === 'rollback') throw new Error('rolled back');
            })
            .catch(() => undefined);
          await started;
          if (releaseAfterMs !== null) setTimeout(() => release(), releaseAfterMs);
          throw new Error('connection lost during COMMIT');
        },
        'refused',
      )
      .catch((error: Error) => error.message);
    expect(await failure).toBe('connection lost during COMMIT');
    return { release: () => release(), committing: () => committing, intent: await lastIntent() };
  }

  it('delayed commit visibility: settlement waits for a COMMIT still in progress and confirms it', async () => {
    const ws = await workspace();
    expect((await save(ws, key('d1'))).statusCode).toBe(200);
    const row = (await rowOf(ws.id))!;
    const run = await inFlight(ws, row, 'commit', 500);
    await run.committing();
    expect(await confirmedIn(run.intent.eventId)).toBe(true);
    expect(await abortRecorded(run.intent.eventId)).toBe(false);
    expect(await markerOf(run.intent.eventId)).toMatchObject({ source: 'live', note: null });
    expect(await rowOf(ws.id)).toBeUndefined();
  });

  it('delayed rollback: settlement waits for the transaction, then decides aborted; the key is kept', async () => {
    const ws = await workspace();
    expect((await save(ws, key('r1'))).statusCode).toBe(200);
    const row = (await rowOf(ws.id))!;
    const run = await inFlight(ws, row, 'rollback', 500);
    await run.committing();
    expect(await abortRecorded(run.intent.eventId)).toBe(true);
    expect(await confirmedIn(run.intent.eventId)).toBe(false);
    expect(await markerOf(run.intent.eventId)).toMatchObject({ note: 'aborted' });
    expect(await rowOf(ws.id)).toEqual(row);
  });

  it('a COMMIT still pending past every bounded wait is left unresolved (no guess), then repaired by the gate', async () => {
    const ws = await workspace();
    expect((await save(ws, key('p1'))).statusCode).toBe(200);
    const row = (await rowOf(ws.id))!;
    const run = await inFlight(ws, row, 'commit', null);
    expect(await confirmedIn(run.intent.eventId)).toBe(false);
    expect(await abortRecorded(run.intent.eventId)).toBe(false);
    run.release();
    await run.committing();
    await one.gate.check();
    expect(await confirmedIn(run.intent.eventId)).toBe(true);
    expect(await rowOf(ws.id)).toBeUndefined();
  }, 30_000);

  it('transaction fails and the ledger is down for the abort record: the decision is kept here, the gate appends it later', async () => {
    const ws = await workspace();
    expect((await save(ws, key('u1'))).statusCode).toBe(200);
    const before = (await rowOf(ws.id))!;
    const append = one.sink.append.bind(one.sink);
    let appends = 0;
    vi.spyOn(one.sink, 'append').mockImplementation(async (e) => (++appends === 2 ? Promise.reject(new Error('ledger down')) : append(e)));
    vi.spyOn(one.ledger, 'claimMarker').mockRejectedValueOnce(new Error('crash before commit'));
    expect((await save(ws, key('u2'))).statusCode).toBe(500);
    vi.mocked(one.sink.append).mockRestore();
    const intent = await lastIntent();
    expect(await abortRecorded(intent.eventId)).toBe(false);
    expect(await markerOf(intent.eventId)).toMatchObject({ note: 'aborted' });
    expect((await one.ledger.status({ graceMs: 0 })).abortsToRecord.map((e) => e.eventId)).toContain(intent.eventId);

    await one.gate.check();
    expect(await abortRecorded(intent.eventId)).toBe(true);
    // Now even a restore that loses the marker cannot delete the valid key.
    await restore(ws.id, before, [intent.eventId]);
    afterSettle();
    await one.gate.check();
    expect(await rowOf(ws.id)).toEqual(before);
  });

  it('simultaneous startup: a fresh instance neither races nor deletes a replacement in flight on another instance', async () => {
    const ws = await workspace();
    expect((await save(ws, key('s1'))).statusCode).toBe(200);
    const old = (await rowOf(ws.id))!;
    const fresh = await restartedApp();
    const append = one.sink.append.bind(one.sink);
    let during = '';
    vi.spyOn(one.sink, 'append').mockImplementationOnce(async (e) => {
      const stored = await append(e);
      await fresh.gate.check(); // starts while the replacement is between its intent and its transaction
      during = fresh.gateState.current.state;
      return stored;
    });
    const replacement = key('s2');
    expect((await save(ws, replacement)).statusCode).toBe(200);
    expect(during).toBe('closed');
    expect(await rowOf(ws.id)).toMatchObject({ id: old.id, version: old.version + 1, keyHint: replacement.slice(-4) });
    await fresh.gate.check();
    expect(fresh.gateState.current.state).toBe('open');
  });

  it('fencing: if a resolver applies a retirement while its origin is still in flight, the origin cannot commit too', async () => {
    const ws = await workspace();
    expect((await save(ws, key('f1'))).statusCode).toBe(200);
    const fresh = await restartedApp();
    const append = one.sink.append.bind(one.sink);
    vi.spyOn(one.sink, 'append').mockImplementationOnce(async (e) => {
      const stored = await append(e);
      expect(await fresh.replay.applyOne(stored, false)).toBe('revoked'); // e.g. a clock far ahead of the origin's
      return stored;
    });
    expect((await save(ws, key('f2'))).statusCode).toBe(409);
    const intent = await lastIntent();
    expect(await rowOf(ws.id)).toBeUndefined();
    expect(await markerOf(intent.eventId)).toMatchObject({ source: 'replay', note: null });
    expect(await abortRecorded(intent.eventId)).toBe(false);
    expect(await confirmedIn(intent.eventId)).toBe(true);
  });

  it('origin deadline: a retirement reaching its transaction too late is refused and recorded aborted', async () => {
    const ws = await workspace();
    expect((await save(ws, key('o1'))).statusCode).toBe(200);
    const before = (await rowOf(ws.id))!;
    const append = one.sink.append.bind(one.sink);
    vi.spyOn(one.sink, 'append').mockImplementationOnce(async (e) => {
      const stored = await append(e);
      const now = Date.now();
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(now + RETIREMENT_ORIGIN_DEADLINE_MS + 1_000);
      return stored;
    });
    const res = await save(ws, key('o2'));
    expect(res.statusCode).toBe(503);
    expect(res.json().error.message).toMatch(/Nothing was changed/);
    const intent = await lastIntent();
    expect(await rowOf(ws.id)).toEqual(before);
    expect(await abortRecorded(intent.eventId)).toBe(true);
  });

  it('the gate stays closed while an unresolved retirement cannot be applied, and AI stays blocked', async () => {
    const ws = await workspace();
    expect((await save(ws, key('b1'))).statusCode).toBe(200);
    const old = (await rowOf(ws.id))!;
    vi.spyOn(one.sink, 'confirm').mockRejectedValueOnce(new Error('ledger unreachable'));
    expect((await revoke(ws)).statusCode).toBe(204);
    const intent = await lastIntent();
    await restore(ws.id, old, [intent.eventId]);

    const restarted = await restartedApp();
    afterSettle();
    const spy = vi.spyOn(restarted.replay, 'applyOne').mockRejectedValue(new Error('replay failed'));
    await restarted.gate.check();
    expect(restarted.gateState.current.state).toBe('closed');
    await expect(restarted.credentials.resolveForUse(ws.id)).rejects.toBeInstanceOf(ServiceUnavailableError);
    spy.mockRestore();
    await restarted.gate.check();
    expect(restarted.gateState.current.state).toBe('open');
    expect(await rowOf(ws.id)).toBeUndefined();
  });

  it('two freshly started instances reconcile the same unconfirmed retirement concurrently: applied once, both open; repeated replay is a no-op', async () => {
    const ws = await workspace();
    expect((await save(ws, key('t1'))).statusCode).toBe(200);
    const old = (await rowOf(ws.id))!;
    vi.spyOn(one.sink, 'confirm').mockRejectedValueOnce(new Error('ledger unreachable'));
    expect((await revoke(ws)).statusCode).toBe(204);
    const intent = await lastIntent();
    await restore(ws.id, old, [intent.eventId]);

    const [a, b] = [await restartedApp(), await restartedApp()];
    afterSettle();
    await Promise.all([a.gate.check(), b.gate.check()]);
    expect(await rowOf(ws.id)).toBeUndefined();
    expect((await db.client.select().from(erasureLedgerApplied).where(eq(erasureLedgerApplied.eventId, intent.eventId))).length).toBe(1);
    expect([a.gateState.current.state, b.gateState.current.state]).toEqual(['open', 'open']);
    const again = await a.replay.replay({ apply: true });
    expect(again.outcomes.map((o) => o.eventId)).not.toContain(intent.eventId);
  });

  it('shared protocol: a revocation skipped as unconfirmed is confirmed neither by replay nor by the gate repair', async () => {
    const ws = await workspace();
    const skipped = await one.ledger.append(entry({ kind: 'integration_revocation', workspaceId: ws.id, integrationId: randomUUID() }));
    const report = await one.replay.replay({ apply: true });
    expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: skipped.eventId, result: 'unconfirmed_not_replayed' }));
    expect(await confirmedIn(skipped.eventId)).toBe(false);
    await one.gate.check();
    expect(await confirmedIn(skipped.eventId)).toBe(false);
  });

  it('cross-workspace: an entry naming another workspace’s credential is refused and keeps the gate closed (runs last)', async () => {
    const victim = await workspace();
    const attacker = await workspace();
    expect((await save(victim, key('victim'))).statusCode).toBe(200);
    const row = (await rowOf(victim.id))!;
    const stored = await one.ledger.append(
      entry({ kind: 'ai_credential_revocation', workspaceId: attacker.id, credentialId: row.id, version: row.version + 5, action: 'revoked' }),
    );
    await one.ledger.confirm(stored.eventId);

    const report = await one.replay.replay({ apply: true });
    expect(report.failed?.error).toContain('another workspace');
    expect(await rowOf(victim.id)).toEqual(row);
    await one.gate.check();
    expect(one.gateState.current.state).toBe('closed');
    await expect(one.credentials.resolveForUse(victim.id)).rejects.toBeInstanceOf(ServiceUnavailableError);
    // Never matched by id within the right workspace either: the delete is scoped to both.
    expect(await db.client.select().from(workspaceAiCredentials).where(and(eq(workspaceAiCredentials.id, row.id), eq(workspaceAiCredentials.workspaceId, attacker.id)))).toEqual([]);
    one.gateState.set('disabled');
  });
});
