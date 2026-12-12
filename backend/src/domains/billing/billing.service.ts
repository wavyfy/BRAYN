import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm';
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

/** Billing changes hold a database connection across Razorpay calls, so only this many may run at once. */
const MAX_IN_FLIGHT = 3;
const BUSY = 'Another billing change is in progress. Try again in a moment.';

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
  private inFlight = 0;

  constructor(
    private readonly database: DatabaseService,
    private readonly razorpay: RazorpayClient,
    private readonly config: ConfigService<Env, true>,
  ) {}

  private get catalog() {
    return parseCatalog(this.config.get('BRAYN_BILLING_CATALOG', { infer: true }));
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
    if (row.source === 'complimentary' && (!row.expiresAt || row.expiresAt <= new Date())) return null;
    return row.tier;
  }

  async checkout(workspaceId: string, actor: string, tier: Tier, interval: Interval): Promise<{ checkoutUrl: string }> {
    if (!this.razorpay.enabled) throw new ServiceUnavailableError('Payments are not enabled.');
    const amountPaise = priceFor(this.catalog, tier, interval);
    if (amountPaise === null) throw new ValidationError('This plan has no configured price.');

    return this.locked(workspaceId, async (tx) => {
      const live = await this.releaseExpired(tx, workspaceId);
      if (live?.source === 'razorpay' && live.status === 'created') {
        const same = live.tier === tier && live.interval === interval && live.amountPaise === amountPaise;
        // Razorpay is asked first: a stored link may have been paid or cancelled since.
        if (same && live.checkoutUrl && (await this.razorpay.getSubscription(live.providerSubscriptionId!)).status === 'created') {
          return { checkoutUrl: live.checkoutUrl };
        }
        await this.abandon(tx, live, actor);
      } else if (live) {
        throw new ConflictError('This workspace already has a subscription. Cancel it before choosing another plan.');
      }

      const planId = await this.providerPlan(tx, tier, interval, amountPaise);
      const created = await this.razorpay.createSubscription({
        planId,
        totalCount: INTERVAL_TERMS[interval].totalCount,
        workspaceId,
      });
      if (!created.short_url) throw new ConflictError('The payment provider returned no checkout page.');
      await tx.insert(billingSubscriptions).values({
        workspaceId,
        source: 'razorpay',
        tier,
        interval,
        amountPaise,
        providerSubscriptionId: created.id,
        status: created.status,
        checkoutUrl: created.short_url,
      });
      await this.audit(tx, workspaceId, actor, 'checkout_created', { tier, interval, amountPaise });
      return { checkoutUrl: created.short_url };
    });
  }

  async cancel(workspaceId: string, actor: string): Promise<void> {
    await this.locked(workspaceId, async (tx) => {
      const live = await this.liveSubscription(tx, workspaceId);
      if (!live) throw new NotFoundError('There is no subscription to cancel.');
      if (live.source === 'complimentary') {
        await this.update(tx, live.id, { status: 'cancelled', live: false });
      } else {
        // Branch on what Razorpay says now: a payment may not have reached us yet, and paid time must be kept.
        const remote = await this.razorpay.getSubscription(live.providerSubscriptionId!);
        if (ENDED.includes(remote.status)) {
          await this.apply(tx, live, remote, actor);
        } else if (remote.status === 'active') {
          // Razorpay keeps it active until the cycle ends, then reports it cancelled.
          if (live.cancelAtPeriodEnd) return;
          await this.razorpay.cancelSubscription(live.providerSubscriptionId!, true);
          await this.apply(tx, live, remote, actor);
          await this.update(tx, live.id, { cancelAtPeriodEnd: true });
        } else {
          await this.apply(tx, live, await this.razorpay.cancelSubscription(live.providerSubscriptionId!, false), actor);
        }
      }
      await this.audit(tx, workspaceId, actor, 'cancel_requested', { status: live.status });
    });
  }

  /** Reconciliation: replace what we hold with what Razorpay says now. */
  async sync(workspaceId: string, actor: string): Promise<void> {
    await this.locked(workspaceId, async (tx) => {
      const live = await this.liveSubscription(tx, workspaceId);
      if (!live?.providerSubscriptionId) return;
      await this.apply(tx, live, await this.razorpay.getSubscription(live.providerSubscriptionId), actor);
    });
  }

  async reconcileAll(): Promise<{ checked: number; failed: number }> {
    // shortcut: one pass, one by one, run by an operator; schedule and page it once there are real subscribers.
    const rows = await this.database.client
      .select({ workspaceId: billingSubscriptions.workspaceId })
      .from(billingSubscriptions)
      .where(and(eq(billingSubscriptions.live, true), eq(billingSubscriptions.source, 'razorpay')));
    let failed = 0;
    for (const row of rows) await this.sync(row.workspaceId, 'operator').catch(() => (failed += 1));
    return { checked: rows.length, failed };
  }

  /**
   * A delivery only says "look again": the state written is fetched from Razorpay, so a replayed, late or reordered
   * event cannot move a subscription backwards. A failure throws, so Razorpay retries.
   */
  async handleWebhook(rawBody: Buffer, signature: string | undefined) {
    if (!this.razorpay.verifyWebhook(rawBody, signature)) throw new UnauthenticatedError('Invalid webhook signature.');
    let subscriptionId: unknown;
    try {
      subscriptionId = JSON.parse(rawBody.toString('utf8'))?.payload?.subscription?.entity?.id;
    } catch {
      throw new ValidationError('The webhook body is not JSON.');
    }
    if (typeof subscriptionId !== 'string') return { received: true };

    // Keyed on the signed bytes: a header such as an event id is not covered by the signature.
    const key = createHash('sha256').update(rawBody).digest('hex');
    const db = this.database.client;
    const [seen] = await db.select().from(billingWebhookEvents).where(eq(billingWebhookEvents.eventId, key));
    if (seen) return { received: true };

    const [row] = await db
      .select({ id: billingSubscriptions.id, workspaceId: billingSubscriptions.workspaceId })
      .from(billingSubscriptions)
      .where(eq(billingSubscriptions.providerSubscriptionId, subscriptionId));
    if (!row) return { received: true };

    await this.locked(row.workspaceId, async (tx) => {
      const [current] = await tx.select().from(billingSubscriptions).where(eq(billingSubscriptions.id, row.id));
      // A superseded or ended subscription never takes the slot back.
      if (current?.live) {
        await this.apply(tx, current, await this.razorpay.getSubscription(current.providerSubscriptionId!));
      }
      await tx.insert(billingWebhookEvents).values({ eventId: key }).onConflictDoNothing();
    });
    return { received: true };
  }

  async redeem(workspaceId: string, actor: string, code: string): Promise<void> {
    // One message for every refusal, so a caller learns nothing about codes that are not theirs.
    const refused = () => new ValidationError('This code is not valid for this workspace.');
    await this.locked(workspaceId, async (tx) => {
      const [coupon] = await tx.select().from(billingCoupons).where(eq(billingCoupons.codeHash, hashCode(code)));
      if (!coupon || !coupon.allowedWorkspaceIds.includes(workspaceId)) throw refused();

      const live = await this.releaseExpired(tx, workspaceId);
      const [used] = await tx
        .select({ id: billingSubscriptions.id })
        .from(billingSubscriptions)
        .where(and(eq(billingSubscriptions.couponId, coupon.id), eq(billingSubscriptions.workspaceId, workspaceId)));
      if (used) throw refused();
      if (live?.source === 'razorpay' && live.status === 'created') await this.abandon(tx, live, actor);
      else if (live) throw new ConflictError('This workspace already has a subscription. Cancel it first.');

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
      await tx.insert(billingSubscriptions).values({
        workspaceId,
        source: 'complimentary',
        tier: coupon.tier,
        status: 'active',
        amountPaise: 0,
        couponId: coupon.id,
        expiresAt,
      });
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

  /**
   * One billing change per workspace at a time. Nobody queues: a waiter would hold a pooled connection, so a busy lock
   * or a full house answers 409 at once (a webhook is then retried by Razorpay).
   */
  private async locked<T>(workspaceId: string, work: (tx: NodePgDatabase) => Promise<T>): Promise<T> {
    if (this.inFlight >= MAX_IN_FLIGHT) throw new ConflictError(BUSY);
    this.inFlight += 1;
    try {
      return await this.database.transaction(async (tx) => {
        const { rows } = await tx.execute(
          sql`select pg_try_advisory_xact_lock(hashtextextended(${`billing:${workspaceId}`}, 0)) as locked`,
        );
        if (!rows[0]?.locked) throw new ConflictError(BUSY);
        return work(tx);
      });
    } finally {
      this.inFlight -= 1;
    }
  }

  private async liveSubscription(tx: NodePgDatabase, workspaceId: string): Promise<Subscription | undefined> {
    const [row] = await tx
      .select()
      .from(billingSubscriptions)
      .where(and(eq(billingSubscriptions.workspaceId, workspaceId), eq(billingSubscriptions.live, true)));
    return row;
  }

  /** Complimentary access that has run out no longer holds the workspace's one subscription slot. */
  private async releaseExpired(tx: NodePgDatabase, workspaceId: string): Promise<Subscription | undefined> {
    const live = await this.liveSubscription(tx, workspaceId);
    if (!live?.expiresAt || live.expiresAt > new Date()) return live;
    await this.update(tx, live.id, { status: 'expired', live: false });
    return undefined;
  }

  private async update(tx: NodePgDatabase, id: string, values: Partial<Subscription>): Promise<void> {
    await tx.update(billingSubscriptions).set(values).where(eq(billingSubscriptions.id, id));
  }

  private async apply(tx: NodePgDatabase, row: Subscription, remote: RazorpaySubscription, actor = 'razorpay') {
    await this.update(tx, row.id, {
      status: remote.status,
      live: !ENDED.includes(remote.status),
      currentPeriodEnd: remote.current_end ? new Date(remote.current_end * 1000) : row.currentPeriodEnd,
    });
    if (remote.status !== row.status) {
      await this.audit(tx, row.workspaceId, actor, 'status_changed', { from: row.status, to: remote.status });
    }
  }

  /** Drops an unpaid checkout. If it was paid in the meantime, it is kept and the caller is told. */
  private async abandon(tx: NodePgDatabase, row: Subscription, actor: string): Promise<void> {
    const remote = await this.razorpay.getSubscription(row.providerSubscriptionId!);
    if (remote.status !== 'created' && !ENDED.includes(remote.status)) {
      throw new ConflictError('A payment for this workspace is already in progress. Refresh the billing status.');
    }
    if (remote.status === 'created') await this.razorpay.cancelSubscription(row.providerSubscriptionId!, false);
    await this.update(tx, row.id, { status: 'cancelled', live: false });
    await this.audit(tx, row.workspaceId, actor, 'checkout_abandoned', {});
  }

  private async providerPlan(tx: NodePgDatabase, tier: Tier, interval: Interval, amountPaise: number): Promise<string> {
    const key = [this.razorpay.accountKey, tier, interval, amountPaise].join(':');
    const [cached] = await tx.select().from(billingProviderPlans).where(eq(billingProviderPlans.key, key));
    if (cached) return cached.providerPlanId;
    const terms = INTERVAL_TERMS[interval];
    const plan = await this.razorpay.createPlan({
      period: terms.period,
      interval: terms.every,
      name: `BRAYN ${tier} ${interval}`,
      amountPaise,
    });
    await tx.insert(billingProviderPlans).values({ key, providerPlanId: plan.id }).onConflictDoNothing();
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
