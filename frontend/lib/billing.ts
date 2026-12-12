import { apiFetch, ApiError } from './api';

/** The Plan and billing section stays hidden unless BRAYN_BILLING_UI=true. Server-side only. */
export function billingUiEnabled(): boolean {
  return process.env.BRAYN_BILLING_UI === 'true';
}

export type Tier = 'starter' | 'growth' | 'pro';
export type BillingInterval = 'monthly' | 'quarterly' | 'yearly';

/** `GET /api/v1/workspaces/:workspaceId/billing` (owner only). */
export type BillingData = {
  paymentsEnabled: boolean;
  subscription: null | {
    source: 'razorpay' | 'complimentary';
    tier: Tier;
    interval: BillingInterval | null;
    status: string;
    amountPaise: number | null;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    expiresAt: string | null;
    checkoutUrl: string | null;
  };
  plans: { tier: Tier; interval: BillingInterval; amountPaise: number | null }[];
  payments: null | { id: string; status: string; amountPaise: number; date: string | null; invoiceUrl: string | null }[];
};

/** A failed load is 'unavailable', never an empty plan: the page must not imply there is no subscription. */
export async function loadBillingView(workspaceId: string): Promise<BillingData | 'unavailable'> {
  try {
    return await apiFetch(`/api/v1/workspaces/${workspaceId}/billing`);
  } catch (error) {
    if (error instanceof ApiError) return 'unavailable';
    throw error;
  }
}
