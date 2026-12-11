import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Test, type TestingModule } from '@nestjs/testing';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq } from 'drizzle-orm';
import { Client } from 'pg';
import { AppModule } from '../../app.module';
import { registerHttpLogging } from '../../common/logging/http-logging.hook';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseService } from '../../database/database.service';
import { workspaces } from '../../database/schema/workspaces';
import { users } from '../../database/schema/users';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { integrations } from '../../database/schema/integrations';
import { canonicalCustomers } from '../../database/schema/canonical-customers';
import { commerceCustomers } from '../../database/schema/commerce-customers';
import { commerceOrders } from '../../database/schema/commerce-orders';
import { ErasedIdentifierService, emailIdentifier, sourceIdentifier } from '../commerce/erased-identifier.service';
import { CustomerErasureService } from '../integration/customer-erasure.service';
import { IntegrationService } from '../integration/integration.service';
import { WorkspaceMembershipService } from '../workspace/workspace-membership.service';
import { ErasureLedgerGateService } from './erasure-ledger-gate.service';
import { ErasureLedgerGateState } from './erasure-ledger-gate.state';
import { ErasureLedgerService } from './erasure-ledger.service';

// The bearer token IS the Clerk user id here; everything after token verification is the real path.
vi.mock('@clerk/backend', () => ({ verifyToken: vi.fn(async (token: string) => ({ sub: token })) }));

const ENABLED = process.env.BRAYN_RESTORE_E2E === '1';

/**
 * End-to-end restore simulation (doc 33), opt-in: BRAYN_RESTORE_E2E=1 and a DATABASE_URL on 127.0.0.1/localhost.
 * It CREATES and DROPS databases next to DATABASE_URL (`<db>_e2e_*`), so it never runs in the normal suite or CI.
 *
 * 1. seed an application database; 2. take a physical copy of it (the backup); 3. erase and revoke through the live
 * paths (ledger + checkpoint in their own databases); 4. restore the application database from the copy; 5. boot the
 * full application: requests get 503 until reconciliation replays the ledger, then the erased people are gone, their
 * identifiers blocked and the revoked access stays revoked; 6. roll the ledger database back to an older copy: the
 * independent checkpoint and the markers expose the missing tail and the application stays closed.
 */
describe.runIf(ENABLED)('Restore simulation with database copies (opt-in E2E)', { timeout: 300_000 }, () => {
  const base = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid');
  const name = (suffix: string) => `${base.pathname.slice(1)}_e2e_${suffix}`;
  const urlOf = (db: string) => Object.assign(new URL(base.toString()), { pathname: `/${db}` }).toString();
  const APP = name('app');
  const BACKUP = name('backup');
  const LEDGER = name('ledger');
  const LEDGER_OLD = name('ledger_old');
  const CHECKPOINT = name('checkpoint');
  const saved: Record<string, string | undefined> = {};

  const ws = randomUUID();
  const ownerClerk = `clerk_e2e_${randomUUID()}`;
  const ids: Record<string, string> = {};
  const people: Record<'merchantErased' | 'shopifyRedacted' | 'kept', { canonicalId: string; externalId: string; email: string }> = {} as never;
  const shopId = String(1 + Math.floor(Math.random() * 1e12));
  const shopDomain = `e2e-${ws.slice(0, 8)}.myshopify.com`;

  async function admin<T>(work: (client: Client) => Promise<T>): Promise<T> {
    const client = new Client({ connectionString: urlOf('postgres') });
    await client.connect();
    try {
      return await work(client);
    } finally {
      await client.end();
    }
  }
  const drop = (db: string) => admin((c) => c.query(`drop database if exists "${db}" with (force)`));
  const copy = (from: string, to: string) => admin(async (c) => {
    await c.query(`drop database if exists "${to}" with (force)`);
    await c.query(`create database "${to}" template "${from}"`);
  });
  const raw = async <T>(db: string, sql: string, params: unknown[] = []) => {
    const client = new Client({ connectionString: urlOf(db) });
    await client.connect();
    try {
      return (await client.query(sql, params)).rows as T[];
    } finally {
      await client.end();
    }
  };

  async function boot(): Promise<{ moduleRef: TestingModule; app: NestFastifyApplication }> {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { rawBody: true });
    registerHttpLogging(app.getHttpAdapter().getInstance(), new StructuredLoggerService()); // request context, as main.ts
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    return { moduleRef, app };
  }
  const listCustomers = (app: NestFastifyApplication) =>
    app.inject({ method: 'GET', url: `/workspaces/${ws}/customers`, headers: { authorization: `Bearer ${ownerClerk}` } });

  beforeAll(async () => {
    if (!['127.0.0.1', 'localhost'].includes(base.hostname)) throw new Error('The restore E2E only runs against a local disposable server.');
    for (const db of [APP, BACKUP, LEDGER, LEDGER_OLD, CHECKPOINT]) await drop(db);
    // A migrated, empty application database; empty ledger and checkpoint databases.
    await copy(base.pathname.slice(1), APP);
    await admin(async (c) => {
      await c.query(`create database "${LEDGER}"`);
      await c.query(`create database "${CHECKPOINT}"`);
    });
    const env = {
      DATABASE_URL: urlOf(APP),
      ERASURE_LEDGER_DATABASE_URL: urlOf(LEDGER),
      ERASURE_LEDGER_CHECKPOINT_DATABASE_URL: urlOf(CHECKPOINT),
      ERASURE_LEDGER_GRACE_MS: '0',
      ERASURE_LEDGER_GATE_INTERVAL_MS: '0',
      CLERK_SECRET_KEY: 'test-secret',
    };
    for (const [key, value] of Object.entries(env)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
  }, 120_000);

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const db of [APP, BACKUP, LEDGER, LEDGER_OLD, CHECKPOINT]) await drop(db);
  }, 120_000);

  it('1-2: seeds the application database and takes the backup copy', async () => {
    const { moduleRef, app } = await boot();
    const db = moduleRef.get(DatabaseService);
    const integrationService = moduleRef.get(IntegrationService);
    const members = moduleRef.get(WorkspaceMembershipService);
    await db.client.insert(workspaces).values({ id: ws, name: 'Restore E2E Workspace' });
    await integrationService.connect(ws, 'shopify');
    await integrationService.setCredentials(ws, 'shopify', { shopDomain, accessToken: 'synthetic' });
    ids.integration = (await db.client.select({ id: integrations.id }).from(integrations).where(eq(integrations.workspaceId, ws)))[0]!.id;
    for (const [key, clerkUserId] of [['owner', ownerClerk], ['admin', `clerk_e2e_${randomUUID()}`], ['marketer', `clerk_e2e_${randomUUID()}`]] as const) {
      ids[key] = (await db.client.insert(users).values({ clerkUserId }).returning())[0]!.id;
    }
    await members.addInitialOwner(ws, ids.owner!);
    await members.addMember(ws, ids.owner!, ids.admin!, 'admin');
    await members.addMember(ws, ids.owner!, ids.marketer!, 'marketing');
    for (const key of ['merchantErased', 'shopifyRedacted', 'kept'] as const) {
      const email = `${key}-${randomUUID()}@example.test`;
      const externalId = String(1 + Math.floor(Math.random() * 1e12));
      const [canonical] = await db.client.insert(canonicalCustomers).values({ workspaceId: ws, primaryEmail: email }).returning();
      const [source] = await db.client
        .insert(commerceCustomers)
        .values({ workspaceId: ws, integrationId: ids.integration!, provider: 'shopify', externalId, email, canonicalCustomerId: canonical!.id })
        .returning();
      await db.client
        .insert(commerceOrders)
        .values({ workspaceId: ws, integrationId: ids.integration!, customerId: source!.id, provider: 'shopify', externalId: randomUUID(), totalPrice: '10' });
      people[key] = { canonicalId: canonical!.id, externalId, email };
    }
    await app.close();
    await copy(APP, BACKUP); // the backup: taken before any erasure
    await admin((c) => c.query(`create database "${LEDGER_OLD}" template "${LEDGER}"`)); // the ledger as it was then (empty)
    expect(await raw(BACKUP, 'select id from canonical_customers where workspace_id = $1', [ws])).toHaveLength(3);
  });

  it('3: erases and revokes through the live paths, ledger first', async () => {
    const { moduleRef, app } = await boot();
    await moduleRef.get(CustomerErasureService).eraseCanonicalCustomerLedgered(ws, people.merchantErased.canonicalId, ids.owner!);
    const body = JSON.stringify({
      shop_id: shopId,
      shop_domain: shopDomain,
      customer: { id: people.shopifyRedacted.externalId, email: people.shopifyRedacted.email },
      orders_to_redact: [],
    });
    const hmac = createHmac('sha256', process.env.SHOPIFY_APP_CLIENT_SECRET!).update(body, 'utf8').digest('base64');
    const delivered = await app.inject({
      method: 'POST',
      url: '/integrations/shopify/compliance',
      headers: { 'content-type': 'application/json', 'x-shopify-topic': 'customers/redact', 'x-shopify-hmac-sha256': hmac, 'x-shopify-webhook-id': randomUUID() },
      payload: body,
    });
    expect(delivered.statusCode).toBeLessThan(300);
    const members = moduleRef.get(WorkspaceMembershipService);
    await members.removeMember(ws, ids.owner!, ids.marketer!);
    await members.updateRole(ws, ids.owner!, ids.admin!, 'analyst');
    await moduleRef.get(IntegrationService).disconnect(ws, 'shopify');

    const status = await moduleRef.get(ErasureLedgerService).status({ graceMs: 0 });
    expect(status).toMatchObject({ integrityOk: true, restoreDetected: [], unapplied: [] });
    expect(status.total).toBeGreaterThanOrEqual(5);
    expect(status.checkpoint).toEqual(status.head);
    expect(await raw(APP, 'select id from canonical_customers where workspace_id = $1', [ws])).toHaveLength(1);
    await app.close();
  });

  it('4-5: after restoring the backup, the application stays closed until the ledger is replayed, then serves only reconciled data', async () => {
    await copy(BACKUP, APP); // the restore
    // The restored copy has the erased people, the removed member, the old role and the cleared credentials again.
    expect(await raw(APP, 'select id from canonical_customers where workspace_id = $1', [ws])).toHaveLength(3);
    expect(await raw(APP, `select 1 from workspace_memberships where workspace_id = $1 and user_id = $2`, [ws, ids.marketer])).toHaveLength(1);
    expect((await raw<{ credentials: string | null }>(APP, 'select credentials from integrations where id = $1', [ids.integration]))[0]!.credentials).not.toBeNull();

    const { moduleRef, app } = await boot();
    const gate = moduleRef.get(ErasureLedgerGateService);
    const state = moduleRef.get(ErasureLedgerGateState);
    gate.start(); // as main.ts does before listening: closed until the first reconciliation
    expect(state.current.state).toBe('closed');
    const whileClosed = await listCustomers(app);
    expect(whileClosed.statusCode).toBe(503);
    expect(whileClosed.body).not.toContain(people.merchantErased.email);
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);

    await gate.check();
    expect(state.current).toMatchObject({ state: 'open' });
    const reconciled = await listCustomers(app);
    expect(reconciled.statusCode).toBe(200);
    expect(reconciled.body).not.toContain(people.merchantErased.email);
    expect(reconciled.body).not.toContain(people.shopifyRedacted.email);
    expect(reconciled.body).toContain(people.kept.email);

    const db = moduleRef.get(DatabaseService);
    const erased = moduleRef.get(ErasedIdentifierService);
    const blocked = await db.transaction((tx) =>
      erased.findBlocked(tx, ws, [
        sourceIdentifier('shopify', people.merchantErased.externalId),
        sourceIdentifier('shopify', people.shopifyRedacted.externalId),
        emailIdentifier(people.merchantErased.email),
        sourceIdentifier('shopify', people.kept.externalId),
      ]),
    );
    expect(blocked(sourceIdentifier('shopify', people.merchantErased.externalId))).toBe(true);
    expect(blocked(sourceIdentifier('shopify', people.shopifyRedacted.externalId))).toBe(true);
    expect(blocked(emailIdentifier(people.merchantErased.email))).toBe(true);
    expect(blocked(sourceIdentifier('shopify', people.kept.externalId))).toBe(false);
    expect(await db.client.select().from(workspaceMemberships).where(eq(workspaceMemberships.userId, ids.marketer!))).toHaveLength(0);
    expect((await db.client.select().from(workspaceMemberships).where(eq(workspaceMemberships.userId, ids.admin!)))[0]?.role).toBe('analyst');
    expect((await db.client.select().from(integrations).where(eq(integrations.id, ids.integration!)))[0]).toMatchObject({ status: 'disconnected', credentials: null });
    expect(await moduleRef.get(ErasureLedgerService).status({ graceMs: 0 })).toMatchObject({ integrityOk: true, restoreDetected: [], unapplied: [] });
    gate.onModuleDestroy();
    await app.close();
  });

  it('6: a ledger rolled back to an older copy is detected by the checkpoint and markers; the application stays closed', async () => {
    await copy(LEDGER_OLD, LEDGER); // the ledger provider "restored" the ledger: every entry is gone
    const { moduleRef, app } = await boot();
    const gate = moduleRef.get(ErasureLedgerGateService);
    const state = moduleRef.get(ErasureLedgerGateState);
    gate.start();
    await gate.check();
    const status = await moduleRef.get(ErasureLedgerService).status({ graceMs: 0 });
    expect(status.integrityOk).toBe(false);
    expect(status.checkpointMismatch).toBe(true);
    expect(status.markersMissingFromLedger.length).toBeGreaterThanOrEqual(5);
    expect(state.current).toMatchObject({ state: 'closed', reason: 'erasure ledger failed verification' });
    expect((await listCustomers(app)).statusCode).toBe(503);
    gate.onModuleDestroy();
    await app.close();
  });
});
