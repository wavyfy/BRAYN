import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray } from 'drizzle-orm';
import { Client } from 'pg';
import { AppModule } from '../../app.module';
import { assertLoopbackDatabaseUrl } from '../../test-support/assert-loopback-database';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import type { Env } from '../../config/env.schema';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { users } from '../../database/schema/users';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { integrations } from '../../database/schema/integrations';
import { canonicalCustomers } from '../../database/schema/canonical-customers';
import { commerceCustomers } from '../../database/schema/commerce-customers';
import { commerceOrders } from '../../database/schema/commerce-orders';
import { customerErasures } from '../../database/schema/customer-erasures';
import { erasedCustomerIdentifiers } from '../../database/schema/erased-customer-identifiers';
import { erasureLedgerApplied } from '../../database/schema/erasure-ledger-applied';
import { ErasedIdentifierService, fingerprint } from '../commerce/erased-identifier.service';
import { CustomerErasureService } from '../integration/customer-erasure.service';
import { IntegrationService } from '../integration/integration.service';
import { WorkspaceMembershipService } from '../workspace/workspace-membership.service';
import type { ErasureLedgerBody } from './erasure-ledger.entry';
import { ErasureLedgerGateService } from './erasure-ledger-gate.service';
import { ErasureLedgerGateState } from './erasure-ledger-gate.state';
import { ErasureLedgerReplayService } from './erasure-ledger-replay.service';
import { ERASURE_LEDGER_CHECKPOINT, ERASURE_LEDGER_SINK, ErasureLedgerService, revocationSubjectHmac } from './erasure-ledger.service';
import { PostgresErasureLedgerSink, type ErasureLedgerSink, type LedgerHeadCheckpointStore } from './erasure-ledger.sink';

/** Same server as `url`, another database, with fresh ledger tables (test-only; own suffix so other specs never share it). */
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

const SECRET = 'throwaway-recovery-hmac-secret-A-0123456789abcdef';
const OTHER_SECRET = 'throwaway-recovery-hmac-secret-B-0123456789abcdef';

/**
 * Doc 33 security review H1 and M-a, against a real application database and separate ledger and checkpoint databases:
 *
 * - H1: a membership revocation is bound to the ERASURE_HMAC_SECRET that recorded it (`keyId`). Replay under a
 *   missing, rotated or differently configured secret stops (gate closed) instead of settling it as `subject_absent`,
 *   which would let the revoked member back in. Entries recorded before `keyId` existed are accepted only when the
 *   current secret matches a member, or by an explicit operator decision.
 * - M-a: an erasure that committed but was never confirmed, younger than the grace period, keeps a freshly started
 *   process closed after a restore until it is replayed, also with ERASURE_LEDGER_GATE_INTERVAL_MS=0; an erasure in
 *   flight on another instance is waited for, not raced.
 */
describe('Erasure ledger recovery: HMAC key binding and erasures in flight (real DB)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let ledger: ErasureLedgerService;
  let replay: ErasureLedgerReplayService;
  let members: WorkspaceMembershipService;
  let erasure: CustomerErasureService;
  let integrationService: IntegrationService;
  let logger: StructuredLoggerService;
  let baseConfig: ConfigService<Env, true>;
  const restoreEnv: Record<string, string | undefined> = {};
  let ledgerUrl = '';
  const ws: string = randomUUID();
  let integrationId = '';
  const userIds: string[] = [];
  const gates: ErasureLedgerGateService[] = [];

  /** The module's configuration with some settings replaced (read on every call, so a test may change them). */
  const configWith = (overrides: Partial<Record<keyof Env, unknown>>) =>
    ({
      get: (key: keyof Env, options?: unknown) => (key in overrides ? overrides[key] : baseConfig.get(key as never, options as never)),
    }) as unknown as ConfigService<Env, true>;

  /** Another backend process on the same ledger and database, with its own ERASURE_HMAC_SECRET (undefined: none). */
  function backend(secret: string | undefined) {
    const config = configWith({ ERASURE_HMAC_SECRET: secret });
    const instanceLedger = new ErasureLedgerService(
      db,
      logger,
      config,
      moduleRef.get<ErasureLedgerSink>(ERASURE_LEDGER_SINK),
      moduleRef.get<LedgerHeadCheckpointStore>(ERASURE_LEDGER_CHECKPOINT),
    );
    const instanceReplay = new ErasureLedgerReplayService(
      instanceLedger,
      db,
      integrationService,
      erasure,
      moduleRef.get(ErasedIdentifierService),
      logger,
    );
    return { ledger: instanceLedger, replay: instanceReplay };
  }

  /** A freshly started process (as after a restore): its own gate state, started the way main.ts starts it. */
  function startedGate(settings: { grace: number }, instance = { ledger, replay }) {
    const state = new ErasureLedgerGateState(false);
    const overrides: Partial<Record<keyof Env, unknown>> = { ERASURE_LEDGER_GATE_INTERVAL_MS: 0 };
    Object.defineProperty(overrides, 'ERASURE_LEDGER_GRACE_MS', { enumerable: true, get: () => settings.grace });
    const gate = new ErasureLedgerGateService(instance.ledger, instance.replay, state, configWith(overrides), logger);
    gates.push(gate);
    gate.start();
    return { gate, state };
  }

  const user = async () => {
    const [row] = await db.client.insert(users).values({ clerkUserId: `user_${randomUUID()}` }).returning();
    userIds.push(row!.id);
    return row!.id;
  };
  const membership = async (userId: string) =>
    (await db.client.select().from(workspaceMemberships).where(and(eq(workspaceMemberships.workspaceId, ws), eq(workspaceMemberships.userId, userId))))[0];
  const markerOf = async (eventId: string) => (await db.client.select().from(erasureLedgerApplied).where(eq(erasureLedgerApplied.eventId, eventId)))[0];
  const lastEntries = async (count: number) => {
    const sink = new PostgresErasureLedgerSink(ledgerUrl, process.env.DATABASE_URL);
    try {
      return (await sink.readAll()).slice(-count);
    } finally {
      await sink.close();
    }
  };
  /** What an older copy of the database holds: the removed member is back and the revocation's marker is gone. */
  async function restoreMember(userId: string, role: 'marketing' | 'analyst', eventId: string) {
    await db.client.insert(workspaceMemberships).values({ workspaceId: ws, userId, role }).onConflictDoNothing();
    await db.client.delete(erasureLedgerApplied).where(eq(erasureLedgerApplied.eventId, eventId));
  }
  /** A confirmed membership removal as the live path records it (optionally without `keyId`, as older entries are). */
  async function recordedRemoval(userId: string, secret: string, options: { legacy?: boolean } = {}) {
    const body: ErasureLedgerBody = {
      kind: 'membership_revocation',
      workspaceId: ws,
      subjectHmac: revocationSubjectHmac(secret, ws, userId),
      ...(options.legacy ? {} : { keyId: fingerprint(secret) }),
      action: 'removed',
      fromRole: null,
      toRole: null,
    };
    const stored = await ledger.append({ eventId: `test:${randomUUID()}`, recordedAt: new Date(Date.now() - 60_000).toISOString(), body });
    await ledger.confirm(stored.eventId);
    return stored;
  }

  async function person() {
    const email = `${randomUUID()}@example.test`;
    const [canonical] = await db.client.insert(canonicalCustomers).values({ workspaceId: ws, primaryEmail: email }).returning();
    const [source] = await db.client
      .insert(commerceCustomers)
      .values({ workspaceId: ws, integrationId, provider: 'shopify', externalId: String(1 + Math.floor(Math.random() * 1e12)), email, canonicalCustomerId: canonical!.id })
      .returning();
    const [order] = await db.client
      .insert(commerceOrders)
      .values({ workspaceId: ws, integrationId, customerId: source!.id, provider: 'shopify', externalId: randomUUID(), totalPrice: '10' })
      .returning();
    return { canonical: canonical!, source: source!, order: order! };
  }
  type Person = Awaited<ReturnType<typeof person>>;
  const personExists = async (p: Person) => (await db.client.select().from(canonicalCustomers).where(eq(canonicalCustomers.id, p.canonical.id))).length > 0;
  /** What an older copy of the database holds: the person's rows, no block-list rows, none of these markers. */
  async function restorePerson(p: Person, eventIds: string[]) {
    await db.client.insert(canonicalCustomers).values(p.canonical).onConflictDoNothing();
    await db.client.insert(commerceCustomers).values(p.source).onConflictDoNothing();
    await db.client.insert(commerceOrders).values(p.order).onConflictDoNothing();
    await db.client.delete(erasedCustomerIdentifiers).where(eq(erasedCustomerIdentifiers.workspaceId, ws));
    await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.eventId, eventIds));
  }

  beforeAll(async () => {
    // First statement: nothing below (database creation, ledger tables, unfiltered marker deletion) runs elsewhere.
    const appUrl = assertLoopbackDatabaseUrl(process.env.DATABASE_URL);
    ledgerUrl = await siblingDatabase(appUrl, 'erasure_ledger_recovery');
    const env = {
      ERASURE_LEDGER_DATABASE_URL: ledgerUrl,
      ERASURE_LEDGER_CHECKPOINT_DATABASE_URL: await siblingDatabase(appUrl, 'erasure_checkpoint_recovery'),
      ERASURE_LEDGER_GRACE_MS: '0',
      ERASURE_HMAC_SECRET: SECRET,
    };
    for (const [key, value] of Object.entries(env)) {
      restoreEnv[key] = process.env[key];
      process.env[key] = value;
    }
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    await moduleRef.init();
    db = moduleRef.get(DatabaseService);
    ledger = moduleRef.get(ErasureLedgerService);
    replay = moduleRef.get(ErasureLedgerReplayService);
    members = moduleRef.get(WorkspaceMembershipService);
    erasure = moduleRef.get(CustomerErasureService);
    integrationService = moduleRef.get(IntegrationService);
    logger = moduleRef.get(StructuredLoggerService);
    baseConfig = moduleRef.get(ConfigService);
    expect(ledger.hasCheckpoint()).toBe(true);
    // Markers of other specs' (dropped) ledgers would read as a cut ledger here; the database is disposable.
    await db.client.delete(erasureLedgerApplied);
    await db.client.insert(workspaces).values({ id: ws, name: 'Erasure Ledger Recovery Test Workspace' });
    await integrationService.connect(ws, 'shopify');
    await integrationService.setCredentials(ws, 'shopify', { shopDomain: `recovery-${ws.slice(0, 8)}.myshopify.com`, accessToken: 'synthetic' });
    integrationId = (await db.client.select({ id: integrations.id }).from(integrations).where(eq(integrations.workspaceId, ws)))[0]!.id;
  }, 60_000);

  afterAll(async () => {
    for (const gate of gates) gate.onModuleDestroy();
    for (const [key, value] of Object.entries(restoreEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
    if (db?.isConfigured()) {
      await db.client.delete(erasureLedgerApplied).where(eq(erasureLedgerApplied.workspaceId, ws));
      await db.client.delete(erasedCustomerIdentifiers).where(eq(erasedCustomerIdentifiers.workspaceId, ws));
      await db.client.delete(customerErasures).where(eq(customerErasures.workspaceId, ws));
      await db.client.delete(commerceOrders).where(eq(commerceOrders.workspaceId, ws));
      await db.client.delete(commerceCustomers).where(eq(commerceCustomers.workspaceId, ws));
      await db.client.delete(canonicalCustomers).where(eq(canonicalCustomers.workspaceId, ws));
      await db.client.delete(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, ws));
      await db.client.delete(integrations).where(eq(integrations.workspaceId, ws));
      await db.client.delete(workspaces).where(eq(workspaces.id, ws));
      if (userIds.length) await db.client.delete(users).where(inArray(users.id, userIds));
    }
    await moduleRef?.close();
  }, 60_000);

  describe('H1: membership revocations are bound to the secret that recorded them', () => {
    let owner = '';

    beforeAll(async () => {
      owner = await user();
      await members.addInitialOwner(ws, owner);
    });

    it('the live path records the secret key id; replay with the correct secret revokes again after a restore', async () => {
      const removed = await user();
      await members.addMember(ws, owner, removed, 'marketing');
      await members.removeMember(ws, owner, removed);
      const [entry] = await lastEntries(1);
      expect(entry!.body).toMatchObject({ kind: 'membership_revocation', keyId: fingerprint(SECRET) });
      expect(JSON.stringify(entry)).not.toContain(SECRET);

      await restoreMember(removed, 'marketing', entry!.eventId);
      const report = await replay.replay({ apply: true });
      expect(report.failed).toBeNull();
      expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: entry!.eventId, result: 'revoked' }));
      expect(await membership(removed)).toBeUndefined();
    });

    it('missing, rotated or another backend’s secret: replay stops, nothing is settled, the gate stays closed', async () => {
      const removed = await user();
      await members.addMember(ws, owner, removed, 'marketing');
      await members.removeMember(ws, owner, removed);
      const [entry] = await lastEntries(1);
      await restoreMember(removed, 'marketing', entry!.eventId);

      for (const secret of [undefined, OTHER_SECRET]) {
        const other = backend(secret);
        const report = await other.replay.replay({ apply: true });
        expect(report.failed?.eventId).toBe(entry!.eventId);
        expect(report.failed?.error).toMatch(secret ? /different ERASURE_HMAC_SECRET/ : /needs ERASURE_HMAC_SECRET/);
        expect(await markerOf(entry!.eventId)).toBeUndefined();
        expect((await membership(removed))?.role).toBe('marketing');

        // Two instances on one ledger: the one with the other secret never opens; the correctly configured one does.
        const { gate, state } = startedGate({ grace: 0 }, other);
        await gate.check();
        expect(state.isOpen()).toBe(false);
        expect(await markerOf(entry!.eventId)).toBeUndefined();
      }

      const { gate, state } = startedGate({ grace: 0 });
      await gate.check();
      expect(state.current.state).toBe('open');
      expect(await membership(removed)).toBeUndefined();
      expect(await markerOf(entry!.eventId)).toMatchObject({ source: 'replay', note: null });
    });

    it('legacy entries without a key id: a member match proves the secret; no match is refused unless an operator accepts it', async () => {
      const matched = await user();
      await members.addMember(ws, owner, matched, 'analyst');
      const legacyMatched = await recordedRemoval(matched, SECRET, { legacy: true });
      expect(legacyMatched.body).not.toHaveProperty('keyId');
      expect((await replay.replay({ apply: true })).outcomes).toContainEqual(expect.objectContaining({ eventId: legacyMatched.eventId, result: 'revoked' }));
      expect(await membership(matched)).toBeUndefined();

      // Recorded under another secret before key ids existed: indistinguishable from an absent member, so refused.
      const member = await user();
      await members.addMember(ws, owner, member, 'analyst');
      const legacyOther = await recordedRemoval(member, OTHER_SECRET, { legacy: true });
      const refused = await replay.replay({ apply: true });
      expect(refused.failed?.eventId).toBe(legacyOther.eventId);
      expect(refused.failed?.error).toMatch(/cannot be verified/);
      expect(await markerOf(legacyOther.eventId)).toBeUndefined();
      const { gate, state } = startedGate({ grace: 0 });
      await gate.check();
      expect(state.isOpen()).toBe(false);

      // The operator's explicit decision (erasure-ledger replay --apply --accept-unverified <eventId>) settles it.
      const accepted = await replay.replay({ apply: true, acceptUnverified: [legacyOther.eventId] });
      expect(accepted.failed).toBeNull();
      expect(await markerOf(legacyOther.eventId)).toMatchObject({ note: 'subject_absent_unverified_operator' });
      await gate.check();
      expect(state.current.state).toBe('open');
    });

    it('an entry with a key id and the correct secret that matches no member is settled as subject_absent', async () => {
      const gone = await user();
      const stored = await recordedRemoval(gone, SECRET);
      const report = await replay.replay({ apply: true });
      expect(report.failed).toBeNull();
      expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: stored.eventId, result: 'subject_absent' }));
    });
  });

  describe('M-a: erasures not yet confirmed or still in flight keep a freshly started process closed', () => {
    it('restore inside the grace window: closed while the erased person is back, replayed and opened by its own re-check (interval 0)', async () => {
      const p = await person();
      // The confirmation is lost (ledger blip right after the commit): the erasure was reported done but is unconfirmed.
      vi.spyOn(ledger, 'confirm').mockResolvedValueOnce(undefined);
      await erasure.eraseCanonicalCustomerLedgered(ws, p.canonical.id, 'user_synthetic');
      const intent = (await lastEntries(2)).find((entry) => entry.body.kind === 'person_erasure')!;
      expect((await ledger.status({ graceMs: 0 })).confirmations.has(intent.eventId)).toBe(false);

      await restorePerson(p, [intent.eventId]);
      expect(await personExists(p)).toBe(true);

      // Before this fix the first reconciliation opened here (nothing confirmed was missing) and served the person.
      const settings = { grace: 8_000 };
      const { gate, state } = startedGate(settings);
      await gate.check();
      expect(state.current).toEqual({ state: 'closed', reason: 'waiting for erasures in flight to commit or reach the grace period' });
      expect(await personExists(p)).toBe(true);

      // No interval timer: the gate's own re-check replays the erasure once it is past the grace period, then opens.
      await vi.waitFor(async () => expect(state.current.state).toBe('open'), { timeout: 25_000, interval: 250 });
      expect(await personExists(p)).toBe(false);
      expect(await markerOf(intent.eventId)).toMatchObject({ source: 'replay' });
    });

    it('process restart: every freshly started process applies the rule; one already reconciled is not closed by new erasures', async () => {
      const running = startedGate({ grace: 600_000 });
      await running.gate.check();
      expect(running.state.current.state).toBe('open');

      // An erasure intent in flight (appended, its transaction not committed yet).
      const p = await person();
      const stored = await ledger.append({
        eventId: `person-erasure:${randomUUID()}`,
        recordedAt: new Date().toISOString(),
        body: { kind: 'person_erasure', workspaceId: ws, canonicalCustomerId: p.canonical.id },
      });
      await running.gate.check();
      expect(running.state.current.state).toBe('open');

      const restarted = startedGate({ grace: 600_000 });
      await restarted.gate.check();
      expect(restarted.state.isOpen()).toBe(false);
      restarted.gate.onModuleDestroy();
      const again = startedGate({ grace: 600_000 });
      await again.gate.check();
      expect(again.state.isOpen()).toBe(false);

      // The erasure commits: the restarted processes open without waiting out the grace period and without replaying it.
      await erasure.eraseCanonicalCustomer(ws, p.canonical.id, 'user_synthetic', { inTransaction: (tx) => ledger.markApplied(tx, stored, 'live') });
      await ledger.confirm(stored.eventId);
      await vi.waitFor(async () => expect(again.state.current.state).toBe('open'), { timeout: 15_000, interval: 250 });
      expect(await markerOf(stored.eventId)).toMatchObject({ source: 'live' });
    });

    it('concurrent instances: a booting instance waits for an erasure in flight on another and never races it', async () => {
      const p = await person();
      const stored = await ledger.append({
        eventId: `person-erasure:${randomUUID()}`,
        recordedAt: new Date().toISOString(),
        body: { kind: 'person_erasure', workspaceId: ws, canonicalCustomerId: p.canonical.id },
      });
      const replaySpy = vi.spyOn(replay, 'applyOne');
      const booting = startedGate({ grace: 600_000 });
      await booting.gate.check();
      expect(booting.state.current.state).toBe('closed');
      // Within the grace period the booting instance never replays the in-flight intent.
      expect(replaySpy.mock.calls.map(([entry]) => entry.eventId)).not.toContain(stored.eventId);
      expect(await personExists(p)).toBe(true);

      // The other instance commits it: the booting one opens on its next re-check, still without replaying it.
      await erasure.eraseCanonicalCustomer(ws, p.canonical.id, 'user_synthetic', { inTransaction: (tx) => ledger.markApplied(tx, stored, 'live') });
      await ledger.confirm(stored.eventId);
      await vi.waitFor(async () => expect(booting.state.current.state).toBe('open'), { timeout: 15_000, interval: 250 });
      expect(replaySpy.mock.calls.map(([entry]) => entry.eventId)).not.toContain(stored.eventId);
      expect(await markerOf(stored.eventId)).toMatchObject({ source: 'live' });
      expect(await personExists(p)).toBe(false);
      replaySpy.mockRestore();
    });
  });
});
