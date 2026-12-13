import { sql } from 'drizzle-orm';
import { boolean, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { id, timestamps } from './columns';
import { workspaces } from './workspaces';

const at = (name: string) => timestamp(name, { withTimezone: true });

/** Internal 100%-off codes. Only the hash is stored; each code names the workspaces that may redeem it. */
export const billingCoupons = pgTable('billing_coupons', {
  id: id(),
  codeHash: text('code_hash').notNull().unique(),
  tier: text('tier', { enum: ['starter', 'growth', 'pro'] }).notNull(),
  allowedWorkspaceIds: jsonb('allowed_workspace_ids').$type<string[]>().notNull(),
  maxRedemptions: integer('max_redemptions').notNull(),
  redemptions: integer('redemptions').notNull().default(0),
  redeemBy: at('redeem_by').notNull(),
  accessDays: integer('access_days').notNull(),
  revokedAt: at('revoked_at'),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const billingSubscriptions = pgTable(
  'billing_subscriptions',
  {
    id: id(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id),
    source: text('source', { enum: ['razorpay', 'complimentary'] }).notNull(),
    tier: text('tier', { enum: ['starter', 'growth', 'pro'] }).notNull(),
    /** Null for complimentary access. */
    interval: text('interval', { enum: ['monthly', 'quarterly', 'yearly'] }),
    amountPaise: integer('amount_paise'),
    providerSubscriptionId: text('provider_subscription_id').unique(),
    /** Razorpay's status, or active | cancelled | expired for complimentary. */
    status: text('status').notNull(),
    /** Still occupies the workspace's one subscription slot. */
    live: boolean('live').notNull().default(true),
    checkoutUrl: text('checkout_url'),
    currentPeriodEnd: at('current_period_end'),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
    couponId: uuid('coupon_id').references(() => billingCoupons.id),
    /** End of complimentary access. */
    expiresAt: at('expires_at'),
    ...timestamps(),
  },
  (table) => [
    uniqueIndex('billing_subscriptions_one_live').on(table.workspaceId).where(sql`${table.live}`),
    uniqueIndex('billing_subscriptions_coupon_workspace').on(table.couponId, table.workspaceId),
  ],
);

/** Razorpay plan ids, created on first use. The key carries account, tier, interval and amount. */
export const billingProviderPlans = pgTable('billing_provider_plans', {
  key: text('key').primaryKey(),
  providerPlanId: text('provider_plan_id').notNull(),
  createdAt: at('created_at').notNull().defaultNow(),
});

export const billingWebhookEvents = pgTable('billing_webhook_events', {
  eventId: text('event_id').primaryKey(),
  receivedAt: at('received_at').notNull().defaultNow(),
});

export const billingAuditLog = pgTable('billing_audit_log', {
  id: id(),
  /** Null for operator actions that are not about one workspace. */
  workspaceId: uuid('workspace_id'),
  /** Internal user id, 'operator' or 'razorpay'. */
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: at('created_at').notNull().defaultNow(),
});
