/**
 * Plans & billing is a layout only: there is no billing backend, no published plan, price or payment provider.
 * The section stays hidden unless BRAYN_BILLING_UI=true. Server-side only.
 */
export function billingUiEnabled(): boolean {
  return process.env.BRAYN_BILLING_UI === 'true';
}

/** Placeholder states for the layout. The real contract is decided with the billing backend and replaces this. */
export type SubscriptionStatus = 'active' | 'past_due' | 'inactive';

export type BillingView =
  | { state: 'not_configured' }
  | { state: 'unavailable' }
  | { state: 'simulated'; status: SubscriptionStatus; planName: string; availablePlans: string[] };

/**
 * Without a backend the only real answer is "not configured". BRAYN_BILLING_DEMO shows labelled synthetic states for
 * visual review under `next dev` only: any built deployment has NODE_ENV=production, so a stray variable does nothing.
 */
export function loadBillingView(): BillingView {
  const local = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
  const demo = local ? process.env.BRAYN_BILLING_DEMO : undefined;
  if (demo === 'unavailable') return { state: 'unavailable' };
  if (demo === 'active' || demo === 'past_due' || demo === 'inactive') {
    return { state: 'simulated', status: demo, planName: 'Demo plan A', availablePlans: ['Demo plan A', 'Demo plan B'] };
  }
  return { state: 'not_configured' };
}
