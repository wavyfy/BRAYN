import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, getTableColumns, gt, isNull, lt, sql } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  UnauthenticatedError,
  ValidationError,
} from '../../common/errors/app-error';
import type { Env } from '../../config/env.schema';
import { DatabaseService } from '../../database/database.service';
import {
  billingAuditLog,
  billingCoupons,
  billingProviderPlans,
  billingSubscriptions,
  billingWebhookEvents,
} from '../../database/schema/billing';
import { workspaces } from '../../database/schema/workspaces';
import { INTERVALS, INTERVAL_TERMS, TIERS, parseCatalog, priceFor, type Interval, type Tier } from './catalog';
import { RazorpayClient, type RazorpaySubscription } from './razorpay.client';

type Subscription = typeof billingSubscriptions.$inferSelect;

/** Razorpay states from which a subscription cannot come back. */
const ENDED = ['cancelled', 'completed', 'expired'];
/** States that give access. `pending` is Razorpay retrying a failed charge; `halted` is after the retries ran out. */
const ENTITLED = ['active', 'pending'];
/** Payment states in which the customer's money is taken (`captured`) or held by their bank (`authorized`). */
const HELD = ['authorized', 'captured'];
/** How far back an operator reconciliation looks for payments on checkouts that were closed unpaid. */
const RECHECK_DAYS = 30;

/*
 * No lock and no database connection is held while Razorpay is called, so a slow provider or a busy owner cannot stall
 * anyone else. Concurrent changes are settled by the database: one live subscription per workspace (unique index), and
 * a fetched state is written only if the row is unchanged since before the fetch.
 */
const BUSY = 'The billing state changed while this was in progress. Refresh and try again.';
/** How often a fetch is repeated when the row keeps changing underneath it. */
const FETCH_ATTEMPTS = 5;

export const hashCode = (code: string) => createHash('sha256').update(code.trim().toUpperCase()).digest('hex');

export type BillingView = {
  paymentsEnabled: boolean;
  subscription: null | {
    source: Subscription['source'];
    tier: Tier;
    interval: Interval | null;
    status: string;
    amountPaise: number | null;
    currentPeriodEnd: Date | null;
    cancelAtPeriodEnd: boolean;
    expiresAt: Date | null;
    checkoutUrl: string | null;
  };
  plans: { tier: Tier; interval: Interval; amountPaise: number | null }[];
  /** Null when the provider could not be asked. */
  payments: null | { id: string; status: string; amountPaise: number; date: string | null; invoiceUrl: string | null }[];
};

@Injectable()
export class BillingService {
  private readonly busy = new Set<string>();

  constructor(
    private readonly database: DatabaseService,
    private readonly razorpay: RazorpayClient,
    private readonly config: ConfigService<Env, true>,
  ) {}

  private get catalog() {
    return parseCatalog(this.config.get('BRAYN_BILLING_CATALOG', { infer: true }));
  }

  /**
   * One owner action per workspace at a time, so one owner cannot multiply provider calls. Per process and per
   * workspace: it never holds up anyone else or a webhook, and the database still settles races.
   */
  async exclusive<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    if (this.busy.has(workspaceId)) throw new ConflictError('Another billing change is in progress. Try again in a moment.');
    this.busy.add(workspaceId);
    try {
      return await work();
    } finally {
      this.busy.delete(workspaceId);
    }
  }

  async view(workspaceId: string): Promise<BillingView> {
    const rows = await this.database.client
      .select()
      .from(billingSubscriptions)
      .where(eq(billingSubscriptions.workspaceId, workspaceId))
      .orderBy(sql`${billingSubscriptions.live} desc`, sql`${billingSubscriptions.createdAt} desc`);
    const current = rows[0];
    const expired = current?.live && current.expiresAt && current.expiresAt <= new Date();
    const catalog = this.catalog;
    return {
      paymentsEnabled: this.razorpay.enabled,
      subscription: current
        ? {
            source: current.source,
            tier: current.tier,
            interval: current.interval,
            status: expired ? 'expired' : current.status,
            amountPaise: current.amountPaise,
            currentPeriodEnd: current.currentPeriodEnd,
            cancelAtPeriodEnd: current.cancelAtPeriodEnd,
            expiresAt: current.expiresAt,
            checkoutUrl:
              current.live && ['created', 'pending', 'halted'].includes(current.status) ? current.checkoutUrl : null,
          }
        : null,
      plans: TIERS.flatMap((tier) =>
        INTERVALS.map((interval) => ({ tier, interval, amountPaise: priceFor(catalog, tier, interval) })),
      ),
      payments: await this.payments(rows),
    };
  }

  /** The live subscription's access, if any. The one question entitlements ask. */
  async entitledTier(workspaceId: string): Promise<Tier | null> {
    const row = await this.liveSubscription(this.database.client, workspaceId);
    if (!row || !ENTITLED.includes(row.status)) return null;
    // shortcut: this build can only take test money, so a paid row counts only where test payments are switched on in a
    // deployment explicitly marked as development. Store the mode on the row before live payments exist.
    const testOnly = this.razorpay.enabled && this.config.get('BRAYN_ENV', { infer: true }) === 'development';
    if (row.source === 'razorpay' && !testOnly) return null;
    if (row.source === 'complimentary' && (!row.expiresAt || row.expiresAt <= new Date())) return null;
    return row.tier;
  }

  async checkout(workspaceId: string, actor: string, tier: Tier, interval: Interval): Promise<{ checkoutUrl: string }> {
    if (!this.razorpay.enabled) throw new ServiceUnavailableError('Payments are not enabled.');
    const amountPaise = priceFor(this.catalog, tier, interval);
    if (amountPaise === null) throw new ValidationError('This plan has no configured price.');

    const live = await this.releaseExpired(workspaceId);
    if (live?.source === 'razorpay' && live.status === 'created') {
      const same = live.tier === tier && live.interval === interval && live.amountPaise === amountPaise;
      // Razorpay is asked first: a stored link may have been paid or cancelled since.
      if (same && live.checkoutUrl && (await this.razorpay.getSubscription(live.providerSubscriptionId!)).status === 'created') {
        return { checkoutUrl: live.checkoutUrl };
      }
      await this.abandon(live, actor);
    } else if (live) {
      throw new ConflictError('This workspace already has a subscription. Cancel it before choosing another plan.');
    }

    const planId = await this.providerPlan(tier, interval, amountPaise);
    const created = await this.razorpay.createSubscription({
      planId,
      totalCount: INTERVAL_TERMS[interval].totalCount,
      workspaceId,
    });
    if (!created.short_url) throw new ConflictError('The payment provider returned no checkout page.');
    const saved = this.database.transaction(async (tx) => {
      const [inserted] = await tx
        .insert(billingSubscriptions)
        .values({
          workspaceId,
          source: 'razorpay',
          tier,
          interval,
          amountPaise,
          providerSubscriptionId: created.id,
          status: created.status,
          checkoutUrl: created.short_url,
        })
        .onConflictDoNothing()
        .returning({ id: billingSubscriptions.id });
      // Another request filled the workspace's slot first.
      if (!inserted) throw new ConflictError(BUSY);
      await this.audit(tx, workspaceId, actor, 'checkout_created', { tier, interval, amountPaise });
    });
    await saved.catch(async (error) => {
      // No local row would ever reconcile it, so it is cancelled now. Its link was never shown to anyone.
      const cancelled = await this.razorpay.cancelSubscription(created.id, false).then(
        () => true,
        () => false,
      );
      const action = cancelled ? 'checkout_orphan_cancelled' : 'checkout_orphan_uncancelled';
      await this.audit(this.database.client, workspaceId, actor, action, { providerSubscriptionId: created.id });
      throw error;
    });
    return { checkoutUrl: created.short_url };
  }

  async cancel(workspaceId: string, actor: string): Promise<void> {
    const db = this.database.client;
    const live = await this.releaseExpired(workspaceId);
    if (!live) throw new NotFoundError('There is no subscription to cancel.');
    if (live.source === 'complimentary') {
      await this.update(db, live.id, { status: 'cancelled', live: false });
    } else {
      // Branch on what Razorpay says now: a payment may not have reached us yet, and paid time must be kept.
      const remote = await this.razorpay.getSubscription(live.providerSubscriptionId!);
      if (remote.status === 'active') {
        // Razorpay keeps it active until the cycle ends, then reports it cancelled.
        if (live.cancelAtPeriodEnd) return;
        await this.razorpay.cancelSubscription(live.providerSubscriptionId!, true);
        await this.update(db, live.id, { cancelAtPeriodEnd: true });
      } else if (!ENDED.includes(remote.status)) {
        const cancelled = await this.razorpay.cancelSubscription(live.providerSubscriptionId!, false);
        // Never gave access: any money taken or held on it bought nothing.
        if (!live.currentPeriodEnd) await this.flagHeldPayments(live);
        // Charged between the question and the cancellation: nothing was given for it.
        else if ((cancelled.paid_count ?? 0) > (remote.paid_count ?? 0)) {
          await this.auditUnappliedPayment(live, cancelled.paid_count!);
        }
      }
    }
    // Recorded before the refresh, which can fail after Razorpay has already cancelled.
    await this.audit(db, workspaceId, actor, 'cancel_requested', { status: live.status });
    if (live.source === 'razorpay') await this.refresh(live.id, actor);
  }

  /** Reconciliation: replace what we hold with what Razorpay says now. */
  async sync(workspaceId: string, actor: string): Promise<void> {
    const live = await this.liveSubscription(this.database.client, workspaceId);
    if (live?.providerSubscriptionId) await this.refresh(live.id, actor);
  }

  async reconcileAll(): Promise<{ checked: number; failed: number; flagged: number }> {
    // shortcut: one pass, one by one, run by an operator; schedule and page it once there are real subscribers.
    const db = this.database.client;
    const rows = await db
      .select({ id: billingSubscriptions.id })
      .from(billingSubscriptions)
      .where(and(eq(billingSubscriptions.live, true), eq(billingSubscriptions.source, 'razorpay')));
    let failed = 0;
    for (const row of rows) await this.refresh(row.id, 'operator').catch(() => (failed += 1));
    // A payment can complete on a checkout after it was closed; no event is guaranteed to name the subscription.
    const ended = await db
      .select()
      .from(billingSubscriptions)
      .where(
        and(
          eq(billingSubscriptions.live, false),
          eq(billingSubscriptions.source, 'razorpay'),
          isNull(billingSubscriptions.currentPeriodEnd),
          gt(billingSubscriptions.createdAt, new Date(Date.now() - RECHECK_DAYS * 86_400_000)),
        ),
      );
    let flagged = 0;
    for (const row of ended) {
      await this.flagHeldPayments(row).then(
        (held) => (flagged += held ? 1 : 0),
        () => (failed += 1),
      );
    }
    return { checked: rows.length + ended.length, failed, flagged };
  }

  /**
   * A delivery only says "look again": the state written is fetched from Razorpay, so a replayed, late or reordered
   * event cannot move a subscription backwards. A failure throws, so Razorpay retries.
   */
  async handleWebhook(rawBody: Buffer, signature: string | undefined) {
    if (!this.razorpay.verifyWebhook(rawBody, signature)) throw new UnauthenticatedError('Invalid webhook signature.');
    let payload: { subscription?: { entity?: { id?: unknown } }; payment?: { entity?: { invoice_id?: unknown } } };
    try {
      payload = JSON.parse(rawBody.toString('utf8'))?.payload ?? {};
    } catch {
      throw new ValidationError('The webhook body is not JSON.');
    }
    let subscriptionId = payload.subscription?.entity?.id;
    // Payment events name only the invoice; the invoice names the subscription.
    const invoiceId = payload.payment?.entity?.invoice_id;
    if (subscriptionId === undefined && typeof invoiceId === 'string') {
      subscriptionId = (await this.razorpay.getInvoice(invoiceId)).subscription_id;
    }
    if (typeof subscriptionId !== 'string') return { received: true };

    // Keyed on the signed bytes: a header such as an event id is not covered by the signature.
    const key = createHash('sha256').update(rawBody).digest('hex');
    const db = this.database.client;
    const [seen] = await db.select().from(billingWebhookEvents).where(eq(billingWebhookEvents.eventId, key));
    if (seen) return { received: true };

    const [row] = await db
      .select()
      .from(billingSubscriptions)
      .where(eq(billingSubscriptions.providerSubscriptionId, subscriptionId));
    if (!row) return { received: true };

    // A superseded or ended subscription is not live, so it never takes the slot back.
    if (row.live) await this.refresh(row.id);
    // A row that ended, now or before, without ever having a paid period: money taken on it bought nothing.
    const [now] = await db.select().from(billingSubscriptions).where(eq(billingSubscriptions.id, row.id));
    if (now && !now.live && !now.currentPeriodEnd) await this.flagHeldPayments(now);
    await db.insert(billingWebhookEvents).values({ eventId: key }).onConflictDoNothing();
    return { received: true };
  }

  async redeem(workspaceId: string, actor: string, code: string): Promise<void> {
    // One message for every refusal, so a caller learns nothing about codes that are not theirs.
    const refused = () => new ValidationError('This code is not valid for this workspace.');
    const db = this.database.client;
    const [coupon] = await db.select().from(billingCoupons).where(eq(billingCoupons.codeHash, hashCode(code)));
    if (!coupon || !coupon.allowedWorkspaceIds.includes(workspaceId)) throw refused();

    const live = await this.releaseExpired(workspaceId);
    const [used] = await db
      .select({ id: billingSubscriptions.id })
      .from(billingSubscriptions)
      .where(and(eq(billingSubscriptions.couponId, coupon.id), eq(billingSubscriptions.workspaceId, workspaceId)));
    // Refuse a dead code before touching an unpaid checkout; the UPDATE below is what enforces these limits.
    const dead = coupon.revokedAt || coupon.redeemBy <= new Date() || coupon.redemptions >= coupon.maxRedemptions;
    if (used || dead) throw refused();
    if (live?.source === 'razorpay' && live.status === 'created') await this.abandon(live, actor);
    else if (live) throw new ConflictError('This workspace already has a subscription. Cancel it first.');

    await this.database.transaction(async (tx) => {
      // Counted in the UPDATE itself, so two workspaces cannot take the last redemption.
      const [counted] = await tx
        .update(billingCoupons)
        .set({ redemptions: sql`${billingCoupons.redemptions} + 1` })
        .where(
          and(
            eq(billingCoupons.id, coupon.id),
            isNull(billingCoupons.revokedAt),
            gt(billingCoupons.redeemBy, new Date()),
            lt(billingCoupons.redemptions, billingCoupons.maxRedemptions),
          ),
        )
        .returning({ id: billingCoupons.id });
      if (!counted) throw refused();

      const expiresAt = new Date(Date.now() + coupon.accessDays * 86_400_000);
      const [granted] = await tx
        .insert(billingSubscriptions)
        .values({
          workspaceId,
          source: 'complimentary',
          tier: coupon.tier,
          status: 'active',
          amountPaise: 0,
          couponId: coupon.id,
          expiresAt,
        })
        .onConflictDoNothing()
        .returning({ id: billingSubscriptions.id });
      // Rolls the count back with it.
      if (!granted) throw new ConflictError(BUSY);
      await this.audit(tx, workspaceId, actor, 'coupon_redeemed', { couponId: coupon.id, expiresAt });
    });
  }

  /** Operator only. The code is returned once and never stored. */
  async createCoupon(input: {
    tier: Tier;
    workspaceIds: string[];
    maxRedemptions: number;
    redeemByDays: number;
    accessDays: number;
  }): Promise<{ id: string; code: string }> {
    const code = randomBytes(16).toString('hex').toUpperCase();
    return this.database.transaction(async (tx) => {
      for (const workspaceId of input.workspaceIds) {
        const [found] = await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId));
        if (!found) throw new ValidationError('Every workspace id must exist.');
      }
      const [coupon] = await tx
        .insert(billingCoupons)
        .values({
          codeHash: hashCode(code),
          tier: input.tier,
          allowedWorkspaceIds: input.workspaceIds.map((workspaceId) => workspaceId.toLowerCase()),
          maxRedemptions: input.maxRedemptions,
          redeemBy: new Date(Date.now() + input.redeemByDays * 86_400_000),
          accessDays: input.accessDays,
        })
        .returning({ id: billingCoupons.id });
      await this.audit(tx, null, 'operator', 'coupon_created', { couponId: coupon!.id, ...input });
      return { id: coupon!.id, code };
    });
  }

  /** Operator only. Stops further redemptions and ends the access already granted by the code. */
  async revokeCoupon(couponId: string): Promise<{ ended: number }> {
    return this.database.transaction(async (tx) => {
      const [coupon] = await tx
        .update(billingCoupons)
        .set({ revokedAt: new Date() })
        .where(eq(billingCoupons.id, couponId))
        .returning({ id: billingCoupons.id });
      if (!coupon) throw new NotFoundError('No such coupon.');
      const ended = await tx
        .update(billingSubscriptions)
        .set({ status: 'cancelled', live: false })
        .where(and(eq(billingSubscriptions.couponId, couponId), eq(billingSubscriptions.live, true)))
        .returning({ id: billingSubscriptions.id });
      await this.audit(tx, null, 'operator', 'coupon_revoked', { couponId, ended: ended.length });
      return { ended: ended.length };
    });
  }

  private async liveSubscription(tx: NodePgDatabase, workspaceId: string): Promise<Subscription | undefined> {
    const [row] = await tx
      .select()
      .from(billingSubscriptions)
      .where(and(eq(billingSubscriptions.workspaceId, workspaceId), eq(billingSubscriptions.live, true)));
    return row;
  }

  /** Complimentary access that has run out no longer holds the workspace's one subscription slot. */
  private async releaseExpired(workspaceId: string): Promise<Subscription | undefined> {
    const db = this.database.client;
    const live = await this.liveSubscription(db, workspaceId);
    if (!live?.expiresAt || live.expiresAt > new Date()) return live;
    await this.update(db, live.id, { status: 'expired', live: false });
    return undefined;
  }

  private async update(tx: NodePgDatabase, id: string, values: Partial<Subscription>): Promise<void> {
    await tx.update(billingSubscriptions).set(values).where(eq(billingSubscriptions.id, id));
  }

  /**
   * Writes what Razorpay says now. The write lands only if the row is the one read before the fetch (`xmin` changes on
   * every update); otherwise it reads and fetches again, so a slow, older answer never overwrites a newer one.
   */
  private async refresh(id: string, actor = 'razorpay'): Promise<void> {
    for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
      const [row] = await this.database.client
        .select({ ...getTableColumns(billingSubscriptions), version: sql<string>`xmin::text` })
        .from(billingSubscriptions)
        .where(and(eq(billingSubscriptions.id, id), eq(billingSubscriptions.live, true)));
      if (!row?.providerSubscriptionId) return;
      const remote = await this.razorpay.getSubscription(row.providerSubscriptionId);
      if (await this.apply(row, row.version, remote, actor)) return;
    }
    throw new ConflictError(BUSY);
  }

  private async apply(row: Subscription, version: string, remote: RazorpaySubscription, actor: string): Promise<boolean> {
    return this.database.transaction(async (tx) => {
      const [written] = await tx
        .update(billingSubscriptions)
        .set({
          status: remote.status,
          live: !ENDED.includes(remote.status),
          currentPeriodEnd: remote.current_end ? new Date(remote.current_end * 1000) : row.currentPeriodEnd,
        })
        .where(and(eq(billingSubscriptions.id, row.id), sql`xmin::text = ${version}`))
        .returning({ id: billingSubscriptions.id });
      if (!written) return false;
      if (remote.status !== row.status) {
        await this.audit(tx, row.workspaceId, actor, 'status_changed', { from: row.status, to: remote.status });
      }
      return true;
    });
  }

  /** Drops an unpaid checkout. If it was paid in the meantime, it is kept and the caller is told. */
  private async abandon(row: Subscription, actor: string): Promise<void> {
    const remote = await this.razorpay.getSubscription(row.providerSubscriptionId!);
    if (remote.status !== 'created' && !ENDED.includes(remote.status)) {
      throw new ConflictError('A payment for this workspace is already in progress. Refresh the billing status.');
    }
    if (remote.status === 'created') await this.razorpay.cancelSubscription(row.providerSubscriptionId!, false);
    await this.database.transaction(async (tx) => {
      await this.update(tx, row.id, { status: 'cancelled', live: false });
      await this.audit(tx, row.workspaceId, actor, 'checkout_abandoned', {});
    });
    // A payment can land between the question and the cancellation, captured or only authorised.
    if (await this.flagHeldPayments(row)) {
      throw new ConflictError('A payment arrived as this checkout was closed. Contact support before paying again.');
    }
  }

  /**
   * For a subscription that never gave access: records each payment Razorpay captured or still holds as authorised on
   * it, once per payment, for an operator to refund or release. Returns whether there was any.
   */
  private async flagHeldPayments(row: Subscription): Promise<boolean> {
    const id = row.providerSubscriptionId!;
    const invoices = (await this.razorpay.listInvoices(id)).filter((i) => i.subscription_id === id && i.order_id);
    let held = false;
    for (const invoice of invoices) {
      for (const payment of await this.razorpay.listOrderPayments(invoice.order_id!)) {
        if (!HELD.includes(payment.status)) continue;
        held = true;
        const [known] = await this.database.client
          .select({ id: billingAuditLog.id })
          .from(billingAuditLog)
          .where(
            and(
              eq(billingAuditLog.action, 'payment_without_access'),
              sql`${billingAuditLog.detail}->>'paymentId' = ${payment.id}`,
            ),
          );
        if (known) continue;
        const detail = { providerSubscriptionId: id, paymentId: payment.id, status: payment.status, amount: payment.amount };
        await this.audit(this.database.client, row.workspaceId, 'razorpay', 'payment_without_access', detail);
      }
    }
    return held;
  }

  /** For an operator to refund: the provider charged a subscription that gives no access. */
  private async auditUnappliedPayment(row: Subscription, paidCount: number): Promise<void> {
    const detail = { providerSubscriptionId: row.providerSubscriptionId, paidCount };
    await this.audit(this.database.client, row.workspaceId, 'razorpay', 'payment_without_access', detail);
  }

  private async providerPlan(tier: Tier, interval: Interval, amountPaise: number): Promise<string> {
    const db = this.database.client;
    const key = [this.razorpay.accountKey, tier, interval, amountPaise].join(':');
    const [cached] = await db.select().from(billingProviderPlans).where(eq(billingProviderPlans.key, key));
    if (cached) return cached.providerPlanId;
    const terms = INTERVAL_TERMS[interval];
    const plan = await this.razorpay.createPlan({
      period: terms.period,
      interval: terms.every,
      name: `BRAYN ${tier} ${interval}`,
      amountPaise,
    });
    await db.insert(billingProviderPlans).values({ key, providerPlanId: plan.id }).onConflictDoNothing();
    return plan.id;
  }

  private async payments(rows: Subscription[]): Promise<BillingView['payments']> {
    const ids = rows
      .map((row) => row.providerSubscriptionId)
      .filter((id): id is string => Boolean(id))
      .slice(0, 5);
    if (ids.length === 0) return [];
    if (!this.razorpay.enabled) return null;
    try {
      // Filtered again here: another workspace's invoice must never show even if the provider ignores the filter.
      const invoices = (
        await Promise.all(
          ids.map(async (id) => (await this.razorpay.listInvoices(id)).filter((i) => i.subscription_id === id)),
        )
      ).flat();
      return invoices.map((invoice) => {
        const seconds = invoice.paid_at ?? invoice.issued_at;
        return {
          id: invoice.id,
          status: invoice.status,
          amountPaise: invoice.amount,
          date: seconds ? new Date(seconds * 1000).toISOString() : null,
          invoiceUrl: invoice.short_url ?? null,
        };
      });
    } catch {
      return null;
    }
  }

  private async audit(
    tx: NodePgDatabase,
    workspaceId: string | null,
    actor: string,
    action: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    await tx.insert(billingAuditLog).values({ workspaceId, actor, action, detail });
  }
}
