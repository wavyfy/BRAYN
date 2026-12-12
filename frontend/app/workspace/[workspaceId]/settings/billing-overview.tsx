import { ErrorText } from '@/components/ui/alert';
import { Card } from '@/components/ui/card';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import type { BillingView, SubscriptionStatus } from '@/lib/billing';

const statusBadge: Record<SubscriptionStatus, { tone: BadgeTone; label: string }> = {
  active: { tone: 'success', label: 'Active' },
  past_due: { tone: 'warning', label: 'Payment overdue' },
  inactive: { tone: 'neutral', label: 'Inactive' },
};

const term = 'text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground';

/** Read-only. No checkout, upgrade or cancel control exists until there is a billing backend to act on it. */
/** `view` is null for everyone but the owner: the page never loads billing details for them. */
export function BillingOverview({ view }: { view: BillingView | null }) {
  if (!view) {
    return (
      <Card className="px-5 py-4">
        <p className="text-[13px] text-muted-foreground">Only the workspace owner can see and manage plan and billing details.</p>
      </Card>
    );
  }
  if (view.state === 'unavailable') {
    return (
      <Card className="px-5 py-4">
        <ErrorText>Billing information could not be loaded. Reload the page to try again.</ErrorText>
      </Card>
    );
  }
  const simulated = view.state === 'simulated' ? view : null;
  return (
    <>
      {simulated && (
        <p role="note" className="rounded-lg border border-warning/30 bg-warning/[0.08] px-4 py-2.5 text-[13px] text-foreground">
          Simulated billing data for design review. It is not a real plan, subscription or charge.
        </p>
      )}
      <Card className="divide-y divide-border">
        <dl className="grid grid-cols-1 gap-4 px-5 py-4 text-[13px] sm:grid-cols-3">
          <div>
            <dt className={term}>Current plan</dt>
            <dd className="mt-1 text-foreground">{simulated ? simulated.planName : 'Not set up'}</dd>
          </div>
          <div>
            <dt className={term}>Billing status</dt>
            <dd className="mt-1">
              {simulated ? (
                <StatusBadge tone={statusBadge[simulated.status].tone} dot>
                  {statusBadge[simulated.status].label}
                </StatusBadge>
              ) : (
                <StatusBadge tone="neutral" dot>
                  Not configured
                </StatusBadge>
              )}
            </dd>
          </div>
          <div>
            <dt className={term}>Price</dt>
            <dd className="mt-1 text-foreground">Not published</dd>
          </div>
        </dl>
        <div className="px-5 py-4">
          <h3 className="text-sm font-semibold text-foreground">Available plans</h3>
          {simulated ? (
            <ul className="mt-2 grid gap-2 sm:grid-cols-2">
              {simulated.availablePlans.map((plan) => (
                <li key={plan} className="flex items-center justify-between gap-2 rounded-lg border border-border px-3 py-2.5 text-[13px] text-foreground">
                  {plan}
                  {plan === simulated.planName && <StatusBadge tone="accent">Current</StatusBadge>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-[13px] text-muted-foreground">No plans have been published yet.</p>
          )}
        </div>
        <div className="px-5 py-4">
          <h3 className="text-sm font-semibold text-foreground">Billing information</h3>
          <p className="mt-1 text-[13px] text-muted-foreground">BRAYN does not collect payment details or issue invoices yet.</p>
        </div>
      </Card>
    </>
  );
}
