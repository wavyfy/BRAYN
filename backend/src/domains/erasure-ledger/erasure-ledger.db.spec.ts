import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { and, eq, inArray } from 'drizzle-orm';
import { Client } from 'pg';
import { AppModule } from '../../app.module';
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
import { shopifyComplianceWebhooks } from '../../database/schema/shopify-compliance-webhooks';
import { ErasedIdentifierService, emailIdentifier, orderIdentifier, sourceIdentifier } from '../commerce/erased-identifier.service';
import { CustomerErasureService } from '../integration/customer-erasure.service';
import { IntegrationService } from '../integration/integration.service';
import { complianceLedgerEventId, ShopifyComplianceService } from '../integration/providers/shopify/shopify-compliance.service';
import { WorkspaceMembershipService } from '../workspace/workspace-membership.service';
import type { ErasureLedgerEntry } from './erasure-ledger.entry';
import { ErasureLedgerGateService } from './erasure-ledger-gate.service';
import { ErasureLedgerGateState } from './erasure-ledger-gate.state';
import { ErasureLedgerReplayService } from './erasure-ledger-replay.service';
import { assertLoopbackDatabaseUrl } from '../../test-support/assert-loopback-database';
import { ErasureLedgerService } from './erasure-ledger.service';
import { InMemoryHeadCheckpointStore, PostgresErasureLedgerSink } from './erasure-ledger.sink';

/** The same server as `url`, another database: the ledger and checkpoint stores, created if missing (test-only). */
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
  // Fresh tables: DROP is the one statement the append-only triggers do not block.
  const store = new Client({ connectionString: target.toString() });
  await store.connect();
  await store.query('drop table if exists erasure_ledger, erasure_ledger_confirmations, erasure_ledger_head');
  await store.end();
  return target.toString();
}

/**
 * Restore-safe erasure (doc 33) against a real application database plus SEPARATE ledger and head-checkpoint databases,
 * through the live paths (merchant erasure, Shopify compliance webhooks, disconnect, membership changes) and the
 * restore gate. A restore is simulated by putting back rows and dropping markers exactly as an older copy would have
 * them; the full restore from a database copy is the opt-in erasure-ledger-restore.e2e spec. Synthetic data only.
 */
describe('Erasure ledger: live paths, recovery and restore gate (real DB)', { timeout: 120_000 }, () => {
  let moduleRef: TestingModule;
  let db: DatabaseService;
  let ledger: ErasureLedgerService;
  let replay: ErasureLedgerReplayService;
  let gate: ErasureLedgerGateService;
  let gateState: ErasureLedgerGateState;
  let erasure: CustomerErasureService;
  let integrationService: IntegrationService;
  let compliance: ShopifyComplianceService;
  let members: WorkspaceMembershipService;
  let identifiers: ErasedIdentifierService;
  const restoreEnv: Record<string, string | undefined> = {};
  let ledgerUrl = '';

  const a: string = randomUUID();
  const b: string = randomUUID();
  /** A workspace this database never has; only its markers exist (cleaned up with the others). */
  const absentWorkspace: string = randomUUID();
  const integrationOf: Record<string, string> = {};
  const shopIdOf: Record<string, string> = {};
  const userIds: string[] = [];

  const entry = (body: ErasureLedgerEntry['body'], eventId = `test:${randomUUID()}`): ErasureLedgerEntry => ({
    eventId,
    recordedAt: new Date(Date.now() - 60_000).toISOString(),
    body,
  });

  /** A synthetic customer with one order; the same external ids and email may be reused across workspaces on purpose. */
  async function person(ws: string, externalId: string = String(1 + Math.floor(Math.random() * 1e12)), orderExternalId: string = randomUUID(), email = `${randomUUID()}@example.test`) {
    const [canonical] = await db.client.insert(canonicalCustomers).values({ workspaceId: ws, primaryEmail: email }).returning();
    const [source] = await db.client
      .insert(commerceCustomers)
      .values({ workspaceId: ws, integrationId: integrationOf[ws]!, provider: 'shopify', externalId, email, canonicalCustomerId: canonical!.id })
      .returning();
    const [order] = await db.client
      .insert(commerceOrders)
      .values({ workspaceId: ws, integrationId: integrationOf[ws]!, customerId: source!.id, provider: 'shopify', externalId: orderExternalId, totalPrice: '10' })
      .returning();
    return { canonical: canonical!, source: source!, order: order!, canonicalId: canonical!.id, externalId, orderExternalId, email };
  }
  type Person = Awaited<ReturnType<typeof person>>;
  /** What an older copy of the database holds: the person's rows as they were, no marker, no block-list rows. */
  async function restorePerson(ws: string, p: Person, eventIds: string[]) {
    await db.client.insert(canonicalCustomers).values(p.canonical).onConflictDoNothing();
    await db.client.insert(commerceCustomers).values(p.source).onConflictDoNothing();
    await db.client.insert(commerceOrders).values(p.order).onConflictDoNothing();
    await db.client.delete(erasedCustomerIdentifiers).where(eq(erasedCustomerIdentifiers.workspaceId, ws));
    await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.eventId, eventIds));
  }
  const exists = async (ws: string, canonicalId: string) =>
    (await db.client.select().from(canonicalCustomers).where(and(eq(canonicalCustomers.workspaceId, ws), eq(canonicalCustomers.id, canonicalId)))).length > 0;
  const sourceExists = async (ws: string, externalId: string) =>
    (await db.client.select().from(commerceCustomers).where(and(eq(commerceCustomers.workspaceId, ws), eq(commerceCustomers.externalId, externalId)))).length > 0;
  const markerOf = async (eventId: string) => (await db.client.select().from(erasureLedgerApplied).where(eq(erasureLedgerApplied.eventId, eventId)))[0];
  const ledgerIds = async () => (await ledger.status({ graceMs: 0 })).total;
  const lastEntries = async (count: number) => {
    const sink = new PostgresErasureLedgerSink(ledgerUrl, process.env.DATABASE_URL);
    try {
      return (await sink.readAll()).slice(-count);
    } finally {
      await sink.close();
    }
  };
  const blockedIn = async (ws: string, identifier: ReturnType<typeof sourceIdentifier>) =>
    (await db.transaction((tx) => identifiers.findBlocked(tx, ws, [identifier])))(identifier);

  function signed(body: object): { raw: string; headers: Record<string, string> } {
    const raw = JSON.stringify(body);
    const secret = process.env.SHOPIFY_APP_CLIENT_SECRET!;
    return { raw, headers: { 'x-shopify-hmac-sha256': createHmac('sha256', secret).update(raw, 'utf8').digest('base64'), 'x-shopify-webhook-id': randomUUID() } };
  }

  beforeAll(async () => {
    // First statement: nothing below (database creation, ledger tables, unfiltered marker deletion) runs elsewhere.
    const appUrl = assertLoopbackDatabaseUrl(process.env.DATABASE_URL);
    ledgerUrl = await siblingDatabase(appUrl, 'erasure_ledger');
    const checkpointUrl = await siblingDatabase(appUrl, 'erasure_checkpoint');
    const env = {
      ERASURE_LEDGER_DATABASE_URL: ledgerUrl,
      ERASURE_LEDGER_CHECKPOINT_DATABASE_URL: checkpointUrl,
      ERASURE_LEDGER_GRACE_MS: '0',
      SHOPIFY_APP_CLIENT_SECRET: process.env.SHOPIFY_APP_CLIENT_SECRET ?? 'throwaway-compliance-secret',
      ERASURE_HMAC_SECRET: process.env.ERASURE_HMAC_SECRET ?? 'throwaway-local-hmac-secret-0123456789abcdef',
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
    gate = moduleRef.get(ErasureLedgerGateService);
    gateState = moduleRef.get(ErasureLedgerGateState);
    erasure = moduleRef.get(CustomerErasureService);
    integrationService = moduleRef.get(IntegrationService);
    compliance = moduleRef.get(ShopifyComplianceService);
    members = moduleRef.get(WorkspaceMembershipService);
    identifiers = moduleRef.get(ErasedIdentifierService);
    expect(ledger.isConfigured()).toBe(true);
    expect(ledger.hasCheckpoint()).toBe(true);
    // Markers left by an earlier run of this spec belong to a ledger that was just dropped.
    await db.client.delete(erasureLedgerApplied);

    for (const ws of [a, b]) {
      await db.client.insert(workspaces).values({ id: ws, name: 'Erasure Ledger Test Workspace' });
      await integrationService.connect(ws, 'shopify');
      await integrationService.setCredentials(ws, 'shopify', { shopDomain: `ledger-${ws.slice(0, 8)}.myshopify.com`, accessToken: 'synthetic' });
      integrationOf[ws] = (await db.client.select({ id: integrations.id }).from(integrations).where(eq(integrations.workspaceId, ws)))[0]!.id;
      shopIdOf[ws] = String(Math.floor(Math.random() * 1e12));
    }
  }, 60_000);

  afterAll(async () => {
    for (const [key, value] of Object.entries(restoreEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.restoreAllMocks();
    if (db?.isConfigured()) {
      const ids = [a, b, absentWorkspace];
      await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.workspaceId, ids));
      await db.client.delete(erasedCustomerIdentifiers).where(inArray(erasedCustomerIdentifiers.workspaceId, ids));
      await db.client.delete(customerErasures).where(inArray(customerErasures.workspaceId, ids));
      await db.client.delete(commerceOrders).where(inArray(commerceOrders.workspaceId, ids));
      await db.client.delete(commerceCustomers).where(inArray(commerceCustomers.workspaceId, ids));
      await db.client.delete(canonicalCustomers).where(inArray(canonicalCustomers.workspaceId, ids));
      await db.client.delete(workspaceMemberships).where(inArray(workspaceMemberships.workspaceId, ids));
      await db.client.delete(integrations).where(inArray(integrations.workspaceId, ids));
      await db.client.delete(workspaces).where(inArray(workspaces.id, ids));
      if (userIds.length) await db.client.delete(users).where(inArray(users.id, userIds));
    }
    await moduleRef?.close();
  }, 60_000);

  it('merchant erasure: intent, then erasure with its marker in one transaction, then confirmation and block-list hashes', async () => {
    const p = await person(a);
    const before = await ledgerIds();
    await erasure.eraseCanonicalCustomerLedgered(a, p.canonicalId, 'user_synthetic');

    expect(await exists(a, p.canonicalId)).toBe(false);
    const [intent, tombstones] = await lastEntries(2);
    expect(await ledgerIds()).toBe(before + 2);
    expect(intent!.body).toEqual({ kind: 'person_erasure', workspaceId: a, canonicalCustomerId: p.canonicalId });
    expect(tombstones!.body).toMatchObject({ kind: 'tombstones', forEventId: intent!.eventId });
    // Keyed hashes only: no e-mail or Shopify id in the ledger.
    expect(JSON.stringify([intent, tombstones])).not.toContain(p.email);
    expect(JSON.stringify([intent, tombstones])).not.toContain(p.externalId);
    expect(await markerOf(intent!.eventId)).toMatchObject({ source: 'live', kind: 'person_erasure', seq: intent!.seq });
    const status = await ledger.status({ graceMs: 0 });
    expect(status.confirmations.has(intent!.eventId)).toBe(true);
    expect(status.integrityOk).toBe(true);
    expect(status.unapplied).toEqual([]);
    expect(status.checkpoint).toEqual(status.head);
  });

  it('ledger outage: merchant erasure and customers/redact are refused (503) and nothing is erased', async () => {
    const down = new ErasureLedgerService(
      db,
      moduleRef.get(StructuredLoggerService),
      moduleRef.get(ConfigService<Env, true>),
      new PostgresErasureLedgerSink('postgresql://x:y@127.0.0.1:9/none', process.env.DATABASE_URL, { timeoutMs: 500 }),
    );
    const p = await person(a);
    const erasureDown = new CustomerErasureService(db, integrationService, identifiers, down);
    await expect(erasureDown.eraseCanonicalCustomerLedgered(a, p.canonicalId, 'user_synthetic')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(await exists(a, p.canonicalId)).toBe(true);

    const complianceDown = new ShopifyComplianceService(
      moduleRef.get(ConfigService<Env, true>),
      db,
      integrationService,
      moduleRef.get(StructuredLoggerService),
      identifiers,
      down,
    );
    const { raw, headers } = signed({
      shop_id: shopIdOf[a],
      shop_domain: `ledger-${a.slice(0, 8)}.myshopify.com`,
      customer: { id: p.externalId, email: p.email },
      orders_to_redact: [p.orderExternalId],
    });
    await expect(complianceDown.handle('customers/redact', raw, headers)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(await sourceExists(a, p.externalId)).toBe(true);
    const [delivery] = await db.client.select().from(shopifyComplianceWebhooks).where(eq(shopifyComplianceWebhooks.webhookId, headers['x-shopify-webhook-id']!));
    expect(delivery?.status).toBe('failed');

    // Shopify redelivers once the ledger is back: the same delivery now erases, under one ledger entry.
    await compliance.handle('customers/redact', raw, headers);
    expect(await sourceExists(a, p.externalId)).toBe(false);
    const eventId = complianceLedgerEventId(headers['x-shopify-webhook-id']!, integrationOf[a]!);
    expect(await markerOf(eventId)).toMatchObject({ kind: 'customers_redact', source: 'live' });
    await down.onModuleDestroy();
  });

  it('duplicate webhook deliveries append one ledger entry and erase once', async () => {
    const p = await person(a);
    const body = { shop_id: shopIdOf[a], shop_domain: `ledger-${a.slice(0, 8)}.myshopify.com`, customer: { id: p.externalId, email: p.email }, orders_to_redact: [] };
    const { raw, headers } = signed(body);
    await compliance.handle('customers/redact', raw, headers);
    const after = await ledgerIds();
    await compliance.handle('customers/redact', raw, headers); // processed redelivery: acknowledged, no new work
    expect(await ledgerIds()).toBe(after);
    expect(await sourceExists(a, p.externalId)).toBe(false);
    expect(await blockedIn(a, sourceIdentifier('shopify', p.externalId))).toBe(true);
  });

  it('transaction rollback after the intent: never confirmed, pending within the grace period, then retried and completed', async () => {
    const p = await person(a);
    const e = entry({ kind: 'person_erasure', workspaceId: a, canonicalCustomerId: p.canonicalId });
    await expect(
      ledger.runLedgered(e, (options) =>
        erasure.eraseCanonicalCustomer(a, p.canonicalId, 'user_synthetic', {
          inTransaction: async (tx) => {
            await options.inTransaction!(tx);
            throw new Error('crash before commit');
          },
        }),
      ),
    ).rejects.toThrow('crash before commit');
    expect(await exists(a, p.canonicalId)).toBe(true); // rolled back, erasure and marker together
    expect(await markerOf(e.eventId)).toBeUndefined();
    const young = await ledger.status({ graceMs: 600_000, now: new Date(Date.now() - 120_000) });
    expect(young.pending.map((x) => x.eventId)).toContain(e.eventId);
    expect(young.restoreDetected.map((x) => x.eventId)).not.toContain(e.eventId); // unconfirmed: not a restore

    await gate.check();
    expect(await exists(a, p.canonicalId)).toBe(false);
    expect(await markerOf(e.eventId)).toMatchObject({ source: 'replay' });
    expect(gateState.current.state).toBe('open');
  });

  it('crash after commit, before confirmation: the marker is there, the gate repairs the confirmation', async () => {
    const p = await person(a);
    const e = entry({ kind: 'person_erasure', workspaceId: a, canonicalCustomerId: p.canonicalId });
    const stored = await ledger.append(e);
    await erasure.eraseCanonicalCustomer(a, p.canonicalId, 'user_synthetic', { inTransaction: (tx) => ledger.markApplied(tx, stored, 'live') });
    expect((await ledger.status({ graceMs: 0 })).unconfirmedApplied).toContain(e.eventId);
    await gate.check();
    const status = await ledger.status({ graceMs: 0 });
    expect(status.unconfirmedApplied).not.toContain(e.eventId);
    expect(status.confirmations.has(e.eventId)).toBe(true);
  });

  it('restore to before erasures: the gate closes, replays erasures and block lists, and reopens; a second pass is a no-op', async () => {
    const merchant = await person(a);
    await erasure.eraseCanonicalCustomerLedgered(a, merchant.canonicalId, 'user_synthetic');
    const [mIntent, mTombstones] = await lastEntries(2);
    const redacted = await person(a);
    const { raw, headers } = signed({
      shop_id: shopIdOf[a],
      shop_domain: `ledger-${a.slice(0, 8)}.myshopify.com`,
      customer: { id: redacted.externalId, email: redacted.email },
      orders_to_redact: [redacted.orderExternalId],
    });
    await compliance.handle('customers/redact', raw, headers);
    const rEvent = complianceLedgerEventId(headers['x-shopify-webhook-id']!, integrationOf[a]!);

    // The restore: an older copy holds both people, no markers and no block-list rows.
    await restorePerson(a, merchant, [mIntent!.eventId, mTombstones!.eventId]);
    await restorePerson(a, redacted, [rEvent, `${rEvent}:tombstones`]);
    const detected = await ledger.status({ graceMs: 0 });
    expect(detected.restoreDetected.map((x) => x.eventId)).toEqual(expect.arrayContaining([mIntent!.eventId, rEvent]));

    const states: string[] = [];
    const set = gateState.set.bind(gateState);
    const spy = vi.spyOn(gateState, 'set').mockImplementation((state, reason) => {
      states.push(state);
      set(state, reason);
    });
    await gate.check();
    spy.mockRestore();
    expect(states).toEqual(['closed', 'open']); // closed while replaying, open only after
    expect(await exists(a, merchant.canonicalId)).toBe(false);
    expect(await sourceExists(a, redacted.externalId)).toBe(false);
    expect(await blockedIn(a, sourceIdentifier('shopify', merchant.externalId))).toBe(true);
    expect(await blockedIn(a, sourceIdentifier('shopify', redacted.externalId))).toBe(true);
    expect(await blockedIn(a, orderIdentifier('shopify', redacted.orderExternalId))).toBe(true);
    expect(await blockedIn(a, emailIdentifier(redacted.email)!)).toBe(true);

    const audits = (await db.client.select().from(customerErasures).where(eq(customerErasures.workspaceId, a))).length;
    expect((await replay.replay({ apply: true })).outcomes).toEqual([]);
    expect((await db.client.select().from(customerErasures).where(eq(customerErasures.workspaceId, a))).length).toBe(audits);
  });

  it('shop/redact through the webhook is ledgered and replays after a restore', async () => {
    const p = await person(b);
    const { raw, headers } = signed({ shop_id: shopIdOf[b], shop_domain: `ledger-${b.slice(0, 8)}.myshopify.com` });
    await compliance.handle('shop/redact', raw, headers);
    const eventId = complianceLedgerEventId(headers['x-shopify-webhook-id']!, integrationOf[b]!);
    expect(await sourceExists(b, p.externalId)).toBe(false);
    expect(await markerOf(eventId)).toMatchObject({ kind: 'shop_redact' });

    await db.client.update(integrations).set({ status: 'connected', credentials: 'restored-ciphertext' }).where(eq(integrations.id, integrationOf[b]!));
    await restorePerson(b, p, [eventId]);
    await gate.check();
    expect(await sourceExists(b, p.externalId)).toBe(false);
    const [row] = await db.client.select().from(integrations).where(eq(integrations.id, integrationOf[b]!));
    expect(row).toMatchObject({ status: 'disconnected', credentials: null });
    // Reconnect for the remaining tests.
    await integrationService.connect(b, 'shopify');
    await integrationService.setCredentials(b, 'shopify', { shopDomain: `ledger-${b.slice(0, 8)}.myshopify.com`, accessToken: 'synthetic' });
  });

  it('security state: a restore cannot bring back cleared credentials, removed members or higher roles', async () => {
    const user = async () => {
      const [row] = await db.client.insert(users).values({ clerkUserId: `user_${randomUUID()}` }).returning();
      userIds.push(row!.id);
      return row!.id;
    };
    const [owner, admin, removed, spare] = [await user(), await user(), await user(), await user()];
    await members.addInitialOwner(b, owner);
    await members.addMember(b, owner, admin, 'admin');
    await members.addMember(b, owner, removed, 'marketing');
    await members.addMember(b, owner, spare, 'analyst');

    const before = await ledgerIds();
    await members.removeMember(b, owner, removed);
    await members.updateRole(b, owner, admin, 'analyst');
    const [credentialsBefore] = await db.client.select({ credentials: integrations.credentials }).from(integrations).where(eq(integrations.id, integrationOf[b]!));
    await integrationService.disconnect(b, 'shopify');
    const revocations = await lastEntries(3);
    expect(await ledgerIds()).toBe(before + 3);
    expect(revocations.map((x) => x.body.kind)).toEqual(['membership_revocation', 'membership_revocation', 'integration_revocation']);
    expect(JSON.stringify(revocations)).not.toContain(removed); // user ids only as keyed hashes
    const confirmed = (await ledger.status({ graceMs: 0 })).confirmations;
    for (const r of revocations) expect(confirmed.has(r.eventId)).toBe(true);

    // The restore: the member is back, the role is admin again, the credentials are back, the markers are gone.
    await db.client.insert(workspaceMemberships).values({ workspaceId: b, userId: removed, role: 'marketing' });
    await db.client.update(workspaceMemberships).set({ role: 'admin' }).where(and(eq(workspaceMemberships.workspaceId, b), eq(workspaceMemberships.userId, admin)));
    await db.client.update(integrations).set({ status: 'connected', credentials: credentialsBefore!.credentials }).where(eq(integrations.id, integrationOf[b]!));
    await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.eventId, revocations.map((x) => x.eventId)));

    await gate.check();
    expect(gateState.current.state).toBe('open');
    expect(await members.findMembership(b, removed)).toBeNull();
    expect((await members.findMembership(b, admin))?.role).toBe('analyst');
    const [row] = await db.client.select().from(integrations).where(eq(integrations.id, integrationOf[b]!));
    expect(row).toMatchObject({ status: 'disconnected', credentials: null });

    // A revocation that failed (last owner) is in the ledger but never confirmed, so it is never replayed.
    await expect(members.removeMember(b, owner, owner)).rejects.toMatchObject({ code: 'CONFLICT' });
    const [failed] = await lastEntries(1);
    expect(failed!.body.kind).toBe('membership_revocation');
    const report = await replay.replay({ apply: true });
    expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: failed!.eventId, result: 'unconfirmed_not_replayed' }));
    expect((await members.findMembership(b, owner))?.role).toBe('owner');

    // A confirmed removal of the only owner left in a restored copy is not applied (the operator decides).
    const ownerHmac = ledger.subjectHmac(b, owner)!;
    const e = entry({ kind: 'membership_revocation', workspaceId: b, subjectHmac: ownerHmac, action: 'removed', fromRole: null, toRole: null });
    await ledger.append(e);
    await ledger.confirm(e.eventId);
    expect((await replay.replay({ apply: true })).outcomes).toContainEqual(expect.objectContaining({ eventId: e.eventId, result: 'kept_last_owner' }));
    expect((await members.findMembership(b, owner))?.role).toBe('owner');
  });

  it('tenant isolation: replaying a customers/redact for A never touches B, even with identical ids and email', async () => {
    const shared = { externalId: String(Math.floor(Math.random() * 1e12)), order: `ord-${randomUUID()}`, email: `${randomUUID()}@example.test` };
    const pa = await person(a, shared.externalId, shared.order, shared.email);
    const pb = await person(b, shared.externalId, shared.order, shared.email);
    await ledger.append(
      entry({
        kind: 'customers_redact',
        workspaceId: a,
        integrationId: integrationOf[a]!,
        tombstones: identifiers.tombstonesFor(a, [sourceIdentifier('shopify', shared.externalId), orderIdentifier('shopify', shared.order)]),
      }),
    );
    const report = await replay.replay({ apply: true });
    expect(report.failed).toBeNull();
    expect(await sourceExists(a, pa.externalId)).toBe(false);
    expect(await sourceExists(b, pb.externalId)).toBe(true);
    expect(await exists(b, pb.canonicalId)).toBe(true);
    expect(await blockedIn(b, sourceIdentifier('shopify', shared.externalId))).toBe(false);
  });

  it('recovery interruption: replay stops at a failed entry, keeps what it did, and a rerun finishes without redoing it', async () => {
    const people = [await person(a), await person(a), await person(a)];
    const entries = people.map((p) => entry({ kind: 'person_erasure', workspaceId: a, canonicalCustomerId: p.canonicalId }));
    for (const e of entries) await ledger.append(e);
    const original = erasure.eraseCanonicalCustomer.bind(erasure);
    const spy = vi.spyOn(erasure, 'eraseCanonicalCustomer');
    let calls = 0;
    spy.mockImplementation((...args) => (++calls === 2 ? Promise.reject(new Error('crash during recovery')) : original(...args)));

    const interrupted = await replay.replay({ apply: true });
    expect(interrupted.failed).toMatchObject({ eventId: entries[1]!.eventId, error: 'crash during recovery' });
    expect(interrupted.remaining).toBe(1);
    expect(await exists(a, people[0]!.canonicalId)).toBe(false);
    expect(await exists(a, people[1]!.canonicalId)).toBe(true);

    spy.mockClear();
    const resumed = await replay.replay({ apply: true });
    expect(resumed.failed).toBeNull();
    expect(resumed.outcomes.map((o) => o.eventId)).toEqual([entries[1]!.eventId, entries[2]!.eventId]);
    expect(spy.mock.calls.map((call) => call[1])).toEqual([people[1]!.canonicalId, people[2]!.canonicalId]);
    for (const p of people) expect(await exists(a, p.canonicalId)).toBe(false);
    spy.mockRestore();
  });

  it('ledger truncation: a checkpoint ahead of the ledger, or markers the ledger lacks, keep the gate closed and refuse replay', async () => {
    const head = (await ledger.status({ graceMs: 0 })).head!;
    // The ledger lost its tail: the independent checkpoint remembers a later head.
    const checkpoint = new InMemoryHeadCheckpointStore();
    await checkpoint.record({ seq: head.seq + 1, entryHash: 'f'.repeat(64) });
    const sink = new PostgresErasureLedgerSink(ledgerUrl, process.env.DATABASE_URL);
    const truncatedView = new ErasureLedgerService(db, moduleRef.get(StructuredLoggerService), moduleRef.get(ConfigService<Env, true>), sink, checkpoint);
    const status = await truncatedView.status({ graceMs: 0 });
    expect(status).toMatchObject({ integrityOk: false, checkpointMismatch: true });
    await sink.close();

    // A marker here whose event the ledger does not have: the ledger was cut or swapped.
    const lost = `test:${randomUUID()}`;
    await db.client.insert(erasureLedgerApplied).values({ eventId: lost, workspaceId: a, kind: 'person_erasure', seq: head.seq + 1, source: 'live' });
    try {
      expect((await ledger.status({ graceMs: 0 })).markersMissingFromLedger).toEqual([lost]);
      await expect(replay.replay({ apply: true })).rejects.toThrow('replay refused');
      gateState.set('open');
      await gate.check();
      expect(gateState.current).toMatchObject({ state: 'closed', reason: 'erasure ledger failed verification' });
    } finally {
      await db.client.delete(erasureLedgerApplied).where(eq(erasureLedgerApplied.eventId, lost));
      gateState.set('disabled');
    }

    // The ledger store itself is append-only.
    const client = new Client({ connectionString: ledgerUrl });
    await client.connect();
    try {
      await expect(client.query('delete from erasure_ledger where seq = 1')).rejects.toThrow('append-only');
      await expect(client.query(`update erasure_ledger set body = '{}' where seq = 1`)).rejects.toThrow('append-only');
      await expect(client.query('truncate erasure_ledger')).rejects.toThrow('append-only');
    } finally {
      await client.end();
    }
  });

  it('skipped entries are never confirmed (by replay or by the gate), so a later restore cannot replay them as completed', async () => {
    const connection = async () =>
      (await db.client.select({ status: integrations.status, credentials: integrations.credentials }).from(integrations).where(eq(integrations.id, integrationOf[a]!)))[0];
    const before = await connection();
    expect(before?.status).toBe('connected');
    const confirmed = async (eventId: string) => (await ledger.status({ graceMs: 0 })).confirmations.has(eventId);

    // An unconfirmed revocation (it failed, or crashed before its confirmation): replay skips it and marks it.
    const skipped = entry({ kind: 'integration_revocation', workspaceId: a, integrationId: integrationOf[a]! });
    await ledger.append(skipped);
    // A revocation for a workspace this database does not have: marked `workspace_absent`, no effect here.
    const absent = entry({ kind: 'integration_revocation', workspaceId: absentWorkspace, integrationId: randomUUID() });
    await ledger.append(absent);
    const report = await replay.replay({ apply: true });
    expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: skipped.eventId, result: 'unconfirmed_not_replayed' }));
    expect(report.outcomes).toContainEqual(expect.objectContaining({ eventId: absent.eventId, result: 'workspace_absent' }));
    expect(await markerOf(skipped.eventId)).toMatchObject({ source: 'replay', note: 'unconfirmed_not_replayed' });
    expect(await markerOf(absent.eventId)).toMatchObject({ source: 'replay', note: 'workspace_absent' });
    expect(await confirmed(skipped.eventId)).toBe(false);
    expect((await ledger.status({ graceMs: 0 })).unconfirmedApplied).not.toEqual(expect.arrayContaining([skipped.eventId]));
    expect((await ledger.status({ graceMs: 0 })).unconfirmedApplied).not.toEqual(expect.arrayContaining([absent.eventId]));

    // The gate's confirmation repair must not confirm markers that record no effect.
    await gate.check();
    expect(await confirmed(skipped.eventId)).toBe(false);
    expect(await confirmed(absent.eventId)).toBe(false);

    // A later restore loses the markers: still unconfirmed, so still skipped; the connection is never revoked.
    await db.client.delete(erasureLedgerApplied).where(inArray(erasureLedgerApplied.eventId, [skipped.eventId, absent.eventId]));
    const again = await replay.replay({ apply: true });
    expect(again.outcomes).toContainEqual(expect.objectContaining({ eventId: skipped.eventId, result: 'unconfirmed_not_replayed' }));
    expect(again.outcomes.find((o) => o.eventId === skipped.eventId)?.result).not.toBe('revoked');
    expect(await connection()).toEqual(before);
    expect(await confirmed(skipped.eventId)).toBe(false);
  });

  it('a ledger entry pointing at another workspace’s connection is refused, never applied (runs last: it stays unapplied)', async () => {
    const p = await person(b);
    await ledger.append(entry({ kind: 'shop_redact', workspaceId: a, integrationId: integrationOf[b]!, shopId: null }));
    const report = await replay.replay({ apply: true });
    expect(report.failed?.error).toContain('another workspace');
    expect(await sourceExists(b, p.externalId)).toBe(true);
  });
});
