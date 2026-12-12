import { createHmac, randomUUID } from 'node:crypto';
import { APP_GUARD } from '@nestjs/core';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { and, eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfiguration } from '../../config/configuration';
import { AuthGuard } from '../../common/auth/auth.guard';
import { AllExceptionsFilter } from '../../common/errors/all-exceptions.filter';
import { registerHttpLogging } from '../../common/logging/http-logging.hook';
import { StructuredLoggerService } from '../../common/logging/structured-logger.service';
import { DatabaseModule } from '../../database/database.module';
import { DatabaseService } from '../../database/database.service';
import { billingAuditLog, billingCoupons, billingSubscriptions } from '../../database/schema/billing';
import { users } from '../../database/schema/users';
import { workspaceMemberships } from '../../database/schema/workspace-memberships';
import { workspaces } from '../../database/schema/workspaces';
import { BillingModule } from './billing.module';
import { BillingService } from './billing.service';
import { EntitlementService } from './entitlement.service';

// The bearer token IS the Clerk user id here; everything after token verification is the real path.
vi.mock('@clerk/backend', () => ({ verifyToken: vi.fn(async (token: string) => ({ sub: token })) }));

const ADMIN_SECRET = 'a'.repeat(64);
const WEBHOOK_SECRET = 'test-webhook-secret';
const ENV: Record<string, string> = {
  CLERK_SECRET_KEY: 'test-secret',
  BRAYN_BILLING_PAYMENTS: 'test',
  BRAYN_ENV: 'development',
  BRAYN_BILLING_ENFORCEMENT: 'false',
  RAZORPAY_KEY_ID: `rzp_test_${randomUUID()}`,
  RAZORPAY_KEY_SECRET: 'test-key-secret',
  RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  BRAYN_BILLING_ADMIN_SECRET: ADMIN_SECRET,
  BRAYN_BILLING_CATALOG: JSON.stringify({ starter: { monthlyPaise: 1000, limits: { members: 2 } } }),
};

/** A stand-in for Razorpay's API: just enough state to drive a subscription through its life. */
const remote = new Map<string, { id: string; status: string; current_end: number | null; short_url: string }>();
const calls: string[] = [];
/** Subscriptions whose payment lands in the instant before they are cancelled. */
const paidOnCancel = new Set<string>();
/** Payment attempts on each subscription's first invoice. */
const orderPayments = new Map<string, { id: string; status: string; amount: number }[]>();
/** Each entry delays one subscription fetch until it resolves. */
const stalls: (() => Promise<unknown>)[] = [];
const razorpayFetch = vi.fn(async (url: string, init: { method: string; body?: string }) => {
  const path = url.replace('https://api.razorpay.com/v1', '');
  calls.push(`${init.method} ${path}`);
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  if (path === '/plans') return reply({ id: `plan_${randomUUID()}` });
  if (path === '/subscriptions') {
    await stalls.shift()?.();
    const id = `sub_${randomUUID()}`;
    const row = { id, status: 'created', current_end: null, short_url: `https://rzp.io/i/${id}` };
    remote.set(id, row);
    return reply(row);
  }
  if (path.startsWith('/invoices/')) return reply({ id: path.split('/')[2], subscription_id: path.split('/')[2]!.slice(4), status: 'issued', amount: 1000 });
  if (path.startsWith('/orders/')) return reply({ items: orderPayments.get(path.split('/')[2]!.slice(6)) ?? [] });
  if (path.startsWith('/invoices')) {
    const sub = path.split('=')[1]!;
    const mine = { id: 'inv_1', subscription_id: sub, order_id: `order_${sub}`, status: 'paid', amount: 1000, paid_at: 1_800_000_000 };
    return reply({ items: [mine, { ...mine, id: 'inv_other', subscription_id: 'sub_someone_else' }] });
  }
  const [, , id, action] = path.split('/');
  const row = remote.get(id!)!;
  if (action === 'cancel' && paidOnCancel.has(id!)) {
    orderPayments.set(id!, [{ id: `pay_${id}`, status: 'captured', amount: 1000 }]);
    return reply(Object.assign(row, { status: 'cancelled', paid_count: 1 }));
  }
  const stall = stalls.shift();
  if (stall && init.method === 'GET') {
    // What Razorpay would have said when the request arrived, delivered late.
    const then = { ...row };
    await stall();
    return reply(then);
  }
  if (action === 'cancel' && !JSON.parse(init.body!).cancel_at_cycle_end) row.status = 'cancelled';
  return reply(row);
});

describe('Billing (HTTP, real guard and database, stubbed Razorpay)', { timeout: 90_000 }, () => {
  let app: NestFastifyApplication;
  let db: DatabaseService;
  const workspaceIds: string[] = [];
  const clerkIds: string[] = [];
  const couponIds: string[] = [];
  const previous: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const [key, value] of Object.entries(ENV)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    vi.stubGlobal('fetch', razorpayFetch);
    const ref = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [loadConfiguration] }), DatabaseModule, BillingModule],
      providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
    }).compile();
    db = ref.get(DatabaseService);
    if (!db.isConfigured()) throw new Error('DATABASE_URL is not configured — this test requires the dev database.');
    app = ref.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { rawBody: true });
    app.useGlobalFilters(new AllExceptionsFilter(new StructuredLoggerService()));
    // Creates the per-request context the membership guard reads the caller from.
    registerHttpLogging(app.getHttpAdapter().getInstance(), new StructuredLoggerService());
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  beforeEach(() => {
    calls.splice(0);
    stalls.splice(0);
  });

  afterAll(async () => {
    if (workspaceIds.length) {
      await db.client.delete(billingSubscriptions).where(inArray(billingSubscriptions.workspaceId, workspaceIds));
      await db.client.delete(billingAuditLog).where(inArray(billingAuditLog.workspaceId, workspaceIds));
      await db.client.delete(workspaceMemberships).where(inArray(workspaceMemberships.workspaceId, workspaceIds));
      await db.client.delete(workspaces).where(inArray(workspaces.id, workspaceIds));
    }
    if (couponIds.length) await db.client.delete(billingCoupons).where(inArray(billingCoupons.id, couponIds));
    if (clerkIds.length) await db.client.delete(users).where(inArray(users.clerkUserId, clerkIds));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    vi.unstubAllGlobals();
    await app?.close();
  });

  async function workspace(role: 'owner' | 'admin' = 'owner') {
    const token = `user_bill_${randomUUID()}`;
    clerkIds.push(token);
    const [user] = await db.client.insert(users).values({ clerkUserId: token }).returning();
    const [ws] = await db.client.insert(workspaces).values({ name: 'billing test' }).returning();
    workspaceIds.push(ws!.id);
    await db.client.insert(workspaceMemberships).values({ workspaceId: ws!.id, userId: user!.id, role });
    return { id: ws!.id, token };
  }

  const call = (token: string | null, method: 'GET' | 'POST', url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload ? { payload: payload as object } : {}),
    });
  const billing = (w: { id: string; token: string }, method: 'GET' | 'POST', path = '', payload?: unknown) =>
    call(w.token, method, `/workspaces/${w.id}/billing${path}`, payload);
  const view = async (w: { id: string; token: string }) => (await billing(w, 'GET')).json();

  function webhook(subscriptionId: string, event: string, secret = WEBHOOK_SECRET) {
    const body = JSON.stringify({ event, at: randomUUID(), payload: { subscription: { entity: { id: subscriptionId } } } });
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const send = () =>
      app.inject({
        method: 'POST',
        url: '/billing/webhooks/razorpay',
        headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature },
        payload: body,
      });
    return send;
  }

  const coupon = async (workspaceIdsFor: string[], extra: object = {}) => {
    const res = await call(ADMIN_SECRET, 'POST', '/internal/billing/coupons', {
      tier: 'pro',
      workspaceIds: workspaceIdsFor,
      maxRedemptions: 1,
      redeemByDays: 7,
      accessDays: 30,
      ...extra,
    });
    expect(res.statusCode).toBe(201);
    couponIds.push(res.json().id);
    return res.json() as { id: string; code: string };
  };

  const subscriptionId = async (workspaceId: string) => {
    const [row] = await db.client
      .select()
      .from(billingSubscriptions)
      .where(and(eq(billingSubscriptions.workspaceId, workspaceId), eq(billingSubscriptions.live, true)));
    return row!.providerSubscriptionId!;
  };

  it('keeps every workspace billing route to that workspace’s owner', async () => {
    const owner = await workspace();
    const admin = await workspace('admin');
    const routes = [
      ['GET', ''],
      ['POST', '/checkout'],
      ['POST', '/cancel'],
      ['POST', '/sync'],
      ['POST', '/redeem'],
    ] as const;
    for (const [method, path] of routes) {
      expect((await billing(admin, method, path, {})).statusCode).toBe(403);
      expect((await call(admin.token, method, `/workspaces/${owner.id}/billing${path}`, {})).statusCode).toBe(403);
      expect((await call(null, method, `/workspaces/${owner.id}/billing${path}`, {})).statusCode).toBe(401);
    }
    expect(calls).toEqual([]);
  });

  it('takes a subscription from checkout to renewal, failed payment, cancellation and resubscription', async () => {
    const w = await workspace();
    const choice = { tier: 'starter', interval: 'quarterly' };

    const first = await billing(w, 'POST', '/checkout', choice);
    expect(first.statusCode).toBe(201);
    expect((await billing(w, 'POST', '/checkout', choice)).json()).toEqual(first.json());
    expect(calls.filter((c) => c === 'POST /subscriptions')).toHaveLength(1);
    expect(await view(w)).toMatchObject({ subscription: { status: 'created', amountPaise: 2700 } });

    const id = await subscriptionId(w.id);
    remote.get(id)!.status = 'active';
    remote.get(id)!.current_end = 1_900_000_000;

    expect((await webhook(id, 'subscription.activated', 'wrong-secret-wrong')()).statusCode).toBe(401);
    expect(await view(w)).toMatchObject({ subscription: { status: 'created' } });

    // The event name is ignored: what is written is what Razorpay says now.
    const delivery = webhook(id, 'subscription.halted');
    expect((await delivery()).statusCode).toBe(200);
    calls.splice(0);
    expect((await delivery()).statusCode).toBe(200);
    expect(calls).toEqual([]);
    const active = await view(w);
    expect(active).toMatchObject({ subscription: { status: 'active', checkoutUrl: null } });
    expect(active.subscription.currentPeriodEnd).toBe(new Date(1_900_000_000_000).toISOString());
    expect(active.payments).toEqual([expect.objectContaining({ id: 'inv_1', amountPaise: 1000 })]);
    expect((await billing(w, 'POST', '/checkout', choice)).statusCode).toBe(409);

    for (const [status, tier] of [['pending', 'starter'], ['halted', null], ['active', 'starter']] as const) {
      remote.get(id)!.status = status;
      expect((await billing(w, 'POST', '/sync')).statusCode).toBe(204);
      expect(await app.get(BillingService).entitledTier(w.id)).toBe(tier);
    }
    // Enforcement is off in this app: even with no access nothing is refused.
    expect(await app.get(EntitlementService).checkFeature(w.id, 'ask_brayn')).toEqual({ allowed: true });

    expect((await billing(w, 'POST', '/cancel')).statusCode).toBe(204);
    expect(calls).toContain(`POST /subscriptions/${id}/cancel`);
    expect(await view(w)).toMatchObject({ subscription: { status: 'active', cancelAtPeriodEnd: true } });

    remote.get(id)!.status = 'cancelled';
    await webhook(id, 'subscription.cancelled')();
    expect(await view(w)).toMatchObject({ subscription: { status: 'cancelled' } });
    expect((await billing(w, 'POST', '/checkout', choice)).statusCode).toBe(201);
  });

  it('cancels by what Razorpay says, keeping paid time when the webhook has not arrived', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    const id = await subscriptionId(w.id);
    remote.get(id)!.status = 'active';
    expect((await billing(w, 'POST', '/cancel')).statusCode).toBe(204);
    expect(await view(w)).toMatchObject({ subscription: { status: 'active', cancelAtPeriodEnd: true } });
  });

  it('keeps one live subscription however many checkouts race, whatever the case of the id', async () => {
    const w = await workspace();
    const upper = { ...w, id: w.id.toUpperCase() };
    const results = await Promise.all(
      [w, upper, w, upper, w, upper].map((target) => billing(target, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' })),
    );
    expect(results.every((r) => r.statusCode === 201 || r.statusCode === 409)).toBe(true);
    const urls = new Set(results.filter((r) => r.statusCode === 201).map((r) => r.json().checkoutUrl));
    expect(urls.size).toBe(1);
    // One owner's parallel requests reach the provider once.
    expect(calls.filter((c) => c === 'POST /subscriptions')).toHaveLength(1);
    const rows = await db.client.select().from(billingSubscriptions).where(eq(billingSubscriptions.workspaceId, w.id));
    expect(rows.filter((row) => row.live)).toHaveLength(1);
  });

  it('accepts webhooks that arrive together', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    const id = await subscriptionId(w.id);
    remote.get(id)!.status = 'active';
    const events = ['subscription.authenticated', 'subscription.activated', 'subscription.charged'];
    const results = await Promise.all(events.map((event) => webhook(id, event)()));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(await view(w)).toMatchObject({ subscription: { status: 'active' } });
  });

  it('never lets a slow, older answer overwrite a newer one', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    const id = await subscriptionId(w.id);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    stalls.push(() => held);
    const slow = webhook(id, 'subscription.authenticated')();
    await vi.waitFor(() => expect(calls).toContain(`GET /subscriptions/${id}`));

    remote.get(id)!.status = 'active';
    expect((await webhook(id, 'subscription.activated')()).statusCode).toBe(200);
    release();
    expect((await slow).statusCode).toBe(200);
    expect(await view(w)).toMatchObject({ subscription: { status: 'active' } });
  });

  it('cancels the Razorpay subscription it created if the workspace slot was filled meanwhile', async () => {
    const w = await workspace();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    stalls.push(() => held);
    const slow = billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    await vi.waitFor(() => expect(calls).toContain('POST /subscriptions'));
    // As another server process would: it does not share this one's per-workspace guard.
    await db.client.insert(billingSubscriptions).values({ workspaceId: w.id, source: 'complimentary', tier: 'starter', status: 'active' });
    release();
    expect((await slow).statusCode).toBe(409);
    expect(calls.filter((c) => /^POST \/subscriptions\/.+\/cancel$/.test(c))).toHaveLength(1);
    const audit = await db.client.select().from(billingAuditLog).where(eq(billingAuditLog.workspaceId, w.id));
    expect(audit.map((row) => row.action)).toContain('checkout_orphan_cancelled');
  });

  it('flags a payment that lands while an unpaid checkout is being dropped', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    const id = await subscriptionId(w.id);
    paidOnCancel.add(id);
    // Redeeming a code drops the unpaid one.
    const coupons = await coupon([w.id]);
    expect((await billing(w, 'POST', '/redeem', { code: coupons.code })).statusCode).toBe(409);
    const audit = await db.client.select().from(billingAuditLog).where(eq(billingAuditLog.workspaceId, w.id));
    expect(audit.map((row) => row.action)).toContain('payment_without_access');
    expect(await app.get(BillingService).entitledTier(w.id)).toBeNull();
  });

  it('flags a charge reported for a checkout that was already dropped', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    const id = await subscriptionId(w.id);
    const granted = await coupon([w.id]);
    expect((await billing(w, 'POST', '/redeem', { code: granted.code })).statusCode).toBe(204);
    Object.assign(remote.get(id)!, { status: 'cancelled', paid_count: 1 });
    orderPayments.set(id, [{ id: `pay_${id}`, status: 'captured', amount: 1000 }]);
    expect((await webhook(id, 'subscription.charged')()).statusCode).toBe(200);
    const audit = await db.client.select().from(billingAuditLog).where(eq(billingAuditLog.workspaceId, w.id));
    expect(audit.map((row) => row.action)).toContain('payment_without_access');
    expect(await view(w)).toMatchObject({ subscription: { source: 'complimentary' } });
  });

  it('flags a payment that lands while the owner is cancelling an unpaid checkout', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    paidOnCancel.add(await subscriptionId(w.id));
    expect((await billing(w, 'POST', '/cancel')).statusCode).toBe(204);
    const audit = await db.client.select().from(billingAuditLog).where(eq(billingAuditLog.workspaceId, w.id));
    expect(audit.map((row) => row.action)).toContain('payment_without_access');
  });

  it('flags money held as authorised on a checkout cancelled before the payment completed, once per payment', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    const id = await subscriptionId(w.id);
    expect((await billing(w, 'POST', '/cancel')).statusCode).toBe(204);
    const flags = async () =>
      (await db.client.select().from(billingAuditLog).where(eq(billingAuditLog.workspaceId, w.id))).filter(
        (row) => row.action === 'payment_without_access',
      );
    expect(await flags()).toHaveLength(0);

    // As in Razorpay Test Mode: the bank step completes after the cancellation, leaving an uncaptured payment.
    orderPayments.set(id, [
      { id: `pay_failed_${id}`, status: 'failed', amount: 1000 },
      { id: `pay_held_${id}`, status: 'authorized', amount: 1000 },
    ]);
    // A real payment event names the invoice, not the subscription.
    const body = JSON.stringify({ event: 'payment.authorized', payload: { payment: { entity: { id: `pay_held_${id}`, invoice_id: `inv_${id}` } } } });
    const signature = createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex');
    const delivered = await app.inject({
      method: 'POST',
      url: '/billing/webhooks/razorpay',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature },
      payload: body,
    });
    expect(delivered.statusCode).toBe(200);
    expect(await flags()).toHaveLength(1);
    // Later events and an operator reconcile find the same payment and add nothing.
    expect((await webhook(id, 'subscription.cancelled')()).statusCode).toBe(200);
    expect((await call(ADMIN_SECRET, 'POST', '/internal/billing/reconcile')).statusCode).toBe(200);
    expect((await flags()).map((row) => row.detail)).toEqual([
      { providerSubscriptionId: id, paymentId: `pay_held_${id}`, status: 'authorized', amount: 1000 },
    ]);
    expect(await app.get(BillingService).entitledTier(w.id)).toBeNull();
  });

  it('gives no access for a test payment unless the deployment is marked as development', async () => {
    const w = await workspace();
    await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    const id = await subscriptionId(w.id);
    remote.get(id)!.status = 'active';
    await billing(w, 'POST', '/sync');
    const tier = () => app.get(BillingService).entitledTier(w.id);
    expect(await tier()).toBe('starter');
    const config = app.get(ConfigService);
    const real = config.get.bind(config);
    const spy = vi.spyOn(config, 'get').mockImplementation(((key: string, options?: object) =>
      key === 'BRAYN_ENV' ? undefined : real(key, options as never)) as never);
    expect(await tier()).toBeNull();
    spy.mockRestore();
  });

  it('does not let workspaces waiting on the provider stop anyone else', async () => {
    const stuck = [await workspace(), await workspace(), await workspace(), await workspace()];
    const other = await workspace();
    for (const w of [...stuck, other]) await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' });
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    stalls.push(...stuck.map(() => () => held));
    calls.splice(0);
    const waiting = stuck.map((w) => billing(w, 'POST', '/sync'));
    await vi.waitFor(() => expect(calls.filter((c) => c.startsWith('GET /subscriptions/'))).toHaveLength(4));

    const id = await subscriptionId(other.id);
    remote.get(id)!.status = 'active';
    expect((await webhook(id, 'subscription.activated')()).statusCode).toBe(200);
    expect((await billing(other, 'POST', '/cancel')).statusCode).toBe(204);
    release();
    expect((await Promise.all(waiting)).map((r) => r.statusCode)).toEqual([204, 204, 204, 204]);
  });

  it('refuses a tier or interval with no configured price', async () => {
    const w = await workspace();
    expect((await billing(w, 'POST', '/checkout', { tier: 'pro', interval: 'monthly' })).statusCode).toBe(400);
    expect((await billing(w, 'POST', '/checkout', { tier: 'starter', interval: 'weekly' })).statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('lets only the operator secret create or revoke codes', async () => {
    const w = await workspace();
    const body = { tier: 'pro', workspaceIds: [w.id], maxRedemptions: 1, redeemByDays: 1, accessDays: 1 };
    for (const token of [null, w.token, 'b'.repeat(64)]) {
      expect((await call(token, 'POST', '/internal/billing/coupons', body)).statusCode).toBe(401);
      expect((await call(token, 'POST', `/internal/billing/coupons/${randomUUID()}/revoke`)).statusCode).toBe(401);
      expect((await call(token, 'POST', '/internal/billing/reconcile')).statusCode).toBe(401);
    }
  });

  it('grants complimentary access only to a named workspace, once, within the redemption limit', async () => {
    const [a, b, outsider] = [await workspace(), await workspace(), await workspace()];
    const { id, code } = await coupon([a.id, b.id]);
    const redeem = (w: { id: string; token: string }) => billing(w, 'POST', '/redeem', { code });

    expect((await redeem(outsider)).statusCode).toBe(400);
    expect((await redeem(a)).statusCode).toBe(204);
    expect(await view(a)).toMatchObject({ subscription: { source: 'complimentary', tier: 'pro', amountPaise: 0 } });
    expect(calls).toEqual([]);
    expect((await redeem(a)).statusCode).toBe(400);
    expect((await redeem(b)).statusCode).toBe(400);

    const [stored] = await db.client.select().from(billingCoupons).where(eq(billingCoupons.id, id));
    expect(stored!.redemptions).toBe(1);
    expect(JSON.stringify(stored)).not.toContain(code);
    const audit = await db.client.select().from(billingAuditLog).where(eq(billingAuditLog.workspaceId, a.id));
    expect(audit.map((row) => row.action)).toEqual(['coupon_redeemed']);

    // Cancelling does not free the code for the same workspace.
    expect((await billing(a, 'POST', '/cancel')).statusCode).toBe(204);
    expect((await redeem(a)).statusCode).toBe(400);
  });

  it('ends complimentary access on expiry and on revocation, and refuses expired or revoked codes', async () => {
    const [a, b] = [await workspace(), await workspace()];
    const tier = (w: { id: string }) => app.get(BillingService).entitledTier(w.id);

    const granted = await coupon([a.id, b.id], { maxRedemptions: 2 });
    await billing(a, 'POST', '/redeem', { code: granted.code });
    expect(await tier(a)).toBe('pro');
    await db.client
      .update(billingSubscriptions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(billingSubscriptions.workspaceId, a.id));
    expect(await tier(a)).toBeNull();
    expect(await view(a)).toMatchObject({ subscription: { status: 'expired' } });
    expect((await billing(a, 'POST', '/checkout', { tier: 'starter', interval: 'monthly' })).statusCode).toBe(201);

    await billing(b, 'POST', '/redeem', { code: granted.code });
    const revoked = await call(ADMIN_SECRET, 'POST', `/internal/billing/coupons/${granted.id}/revoke`);
    expect(revoked.statusCode).toBe(200);
    expect(await tier(b)).toBeNull();

    const late = await coupon([b.id]);
    await db.client.update(billingCoupons).set({ redeemBy: new Date(0) }).where(eq(billingCoupons.id, late.id));
    expect((await billing(b, 'POST', '/redeem', { code: late.code })).statusCode).toBe(400);
  });
});
