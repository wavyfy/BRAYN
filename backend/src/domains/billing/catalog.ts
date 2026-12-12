import { z } from 'zod';

export const TIERS = ['starter', 'growth', 'pro'] as const;
export const INTERVALS = ['monthly', 'quarterly', 'yearly'] as const;
export type Tier = (typeof TIERS)[number];
export type Interval = (typeof INTERVALS)[number];
export type LimitKey = 'members' | 'integrations' | 'customers' | 'ai_requests';
/** Candidates only: which of these a plan gates is a founder decision. */
export type FeatureKey = 'ask_brayn' | 'customer_summary' | 'automations' | 'knowledge_uploads';

/**
 * Razorpay period and interval per billing interval, the discount off the monthly base price, and how many cycles a
 * subscription is created for (Razorpay requires a count; after five years the owner subscribes again).
 */
export const INTERVAL_TERMS = {
  monthly: { months: 1, discount: 0, period: 'monthly', every: 1, totalCount: 60 },
  quarterly: { months: 3, discount: 0.1, period: 'monthly', every: 3, totalCount: 20 },
  yearly: { months: 12, discount: 0.2, period: 'yearly', every: 1, totalCount: 5 },
} as const;

const limit = z.number().int().min(0).optional();
const tierConfig = z.strictObject({
  monthlyPaise: z.number().int().min(100).max(100_000_000).optional(),
  limits: z.strictObject({ members: limit, integrations: limit, customers: limit, ai_requests: limit }).default({}),
});
const catalogSchema = z.strictObject({
  starter: tierConfig.optional(),
  growth: tierConfig.optional(),
  pro: tierConfig.optional(),
});
export type Catalog = z.infer<typeof catalogSchema>;

/** `BRAYN_BILLING_CATALOG` is the only source of prices and limits. Unset or invalid means none are configured. */
export function parseCatalog(raw: string | undefined): Catalog {
  if (!raw) return {};
  try {
    const parsed = catalogSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export function priceFor(catalog: Catalog, tier: Tier, interval: Interval): number | null {
  const monthly = catalog[tier]?.monthlyPaise;
  if (!monthly) return null;
  const { months, discount } = INTERVAL_TERMS[interval];
  return Math.round(monthly * months * (1 - discount));
}
