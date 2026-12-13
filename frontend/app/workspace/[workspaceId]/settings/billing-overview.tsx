'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { cancelSubscription, redeemBillingCode, refreshBilling, startCheckout } from '../../../actions';
import { ErrorText } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { useConfirm } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import type { BillingData, BillingInterval, Tier } from '@/lib/billing';
import { formatDate } from '@/lib/format';
import { formatMoney } from '@/lib/money';

const STATUS: Record<string, { tone: BadgeTone; label: string }> = {
  created: { tone: 'neutral', label: 'Awaiting payment' },
  authenticated: { tone: 'neutral', label: 'Starting' },
  active: { tone: 'success', label: 'Active' },
  pending: { tone: 'warning', label: 'Payment failed, retrying' },
  halted: { tone: 'warning', label: 'Payment overdue' },
  paused: { tone: 'neutral', label: 'Paused' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
  completed: { tone: 'neutral', label: 'Ended' },
  expired: { tone: 'neutral', label: 'Expired' },
};
const TIER: Record<Tier, string> = { starter: 'Starter', growth: 'Growth', pro: 'Pro' };
const INTERVAL: Record<BillingInterval, string> = {
  monthly: 'Monthly',
  quarterly: 'Quarterly (10% off)',
  yearly: 'Yearly (20% off)',
};
const term = 'text-[11px] font-medium uppercase tracking-[0.06em] text-muted-foreground';
const heading = 'text-sm font-semibold text-foreground';

const rupees = (paise: number) => formatMoney(String(paise / 100));

/** `view` is null for everyone but the owner: the page never loads billing details for them. */
export function BillingOverview({ workspaceId, view }: { workspaceId: string; view: BillingData | 'unavailable' | null }) {
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const [interval, setBillingInterval] = useState<BillingInterval>('monthly');
  const [code, setCode] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!view) {
    return (
      <Card className="px-5 py-4">
        <p className="text-[13px] text-muted-foreground">Only the workspace owner can see and manage plan and billing details.</p>
      </Card>
    );
  }
  if (view === 'unavailable') {
    return (
      <Card className="px-5 py-4">
        <ErrorText>Billing information could not be loaded. Reload the page to try again.</ErrorText>
      </Card>
    );
  }

  const { subscription, plans, payments, paymentsEnabled } = view;
  const status = subscription ? (STATUS[subscription.status] ?? { tone: 'neutral' as const, label: subscription.status }) : null;
  const open = subscription && !['cancelled', 'completed', 'expired'].includes(subscription.status);
  // An unpaid checkout can be swapped for another plan; anything else must be cancelled first.
  const canChoose = paymentsEnabled && (!open || subscription.status === 'created');

  async function run(key: string, action: () => Promise<unknown>, failureMessage: string) {
    setPending(key);
    setError(null);
    try {
      await action();
      router.refresh();
    } catch {
      setError(failureMessage);
    } finally {
      setPending(null);
    }
  }

  const subscribe = (tier: Tier) =>
    run(
      tier,
      async () => {
        const { checkoutUrl } = await startCheckout(workspaceId, tier, interval);
        if (!checkoutUrl.startsWith('https://')) throw new Error('unexpected checkout address');
        window.location.assign(checkoutUrl);
      },
      'Could not start the checkout. Refresh the status and try again.',
    );

  async function cancel() {
    const atPeriodEnd = subscription?.source === 'razorpay' && subscription.status === 'active';
    const ok = await confirm({
      title: 'Cancel this subscription?',
      message: atPeriodEnd
        ? 'It stays active until the end of the period you have paid for.'
        : 'It ends now. Your data stays in place.',
      confirmLabel: 'Cancel subscription',
      tone: 'danger',
    });
    if (ok) await run('cancel', () => cancelSubscription(workspaceId), 'Could not cancel the subscription.');
  }

  function redeem(event: FormEvent) {
    event.preventDefault();
    void run(
      'redeem',
      async () => {
        await redeemBillingCode(workspaceId, code.trim());
        setCode('');
      },
      'That code could not be applied to this workspace.',
    );
  }

  return (
    <>
      {dialog}
      {error && <ErrorText>{error}</ErrorText>}
      <Card className="divide-y divide-border">
        <dl className="grid grid-cols-1 gap-4 px-5 py-4 text-[13px] sm:grid-cols-3">
          <div>
            <dt className={term}>Current plan</dt>
            <dd className="mt-1 text-foreground">
              {subscription ? TIER[subscription.tier] : 'No subscription'}
              {subscription?.source === 'complimentary' && ' (complimentary)'}
              {subscription?.interval && `, ${INTERVAL[subscription.interval]}`}
            </dd>
          </div>
          <div>
            <dt className={term}>Status</dt>
            <dd className="mt-1">
              <StatusBadge tone={status?.tone ?? 'neutral'} dot>
                {status?.label ?? 'None'}
              </StatusBadge>
            </dd>
          </div>
          <div>
            <dt className={term}>
              {subscription?.expiresAt ? 'Access ends' : subscription?.cancelAtPeriodEnd ? 'Cancels on' : 'Current period ends'}
            </dt>
            <dd className="mt-1 text-foreground">{formatDate(subscription?.expiresAt ?? subscription?.currentPeriodEnd ?? null)}</dd>
          </div>
        </dl>
        {subscription && (
          <div className="flex flex-wrap items-center gap-2 px-5 py-4">
            {subscription.checkoutUrl?.startsWith('https://') && (
              <a className="text-[13px] font-medium text-accent underline" href={subscription.checkoutUrl} target="_blank" rel="noreferrer">
                Open payment page
              </a>
            )}
            {subscription.source === 'razorpay' && open && paymentsEnabled && (
              <Button
                variant="secondary"
                loading={pending === 'sync'}
                onClick={() => run('sync', () => refreshBilling(workspaceId), 'Could not refresh the status.')}
              >
                Refresh status
              </Button>
            )}
            {open && !subscription.cancelAtPeriodEnd && (
              <Button variant="danger" loading={pending === 'cancel'} onClick={cancel}>
                Cancel subscription
              </Button>
            )}
          </div>
        )}
        <div className="px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className={heading}>Plans</h3>
            <Select
              aria-label="Billing interval"
              value={interval}
              onChange={(e) => setBillingInterval(e.target.value as BillingInterval)}
              className="h-8 text-xs"
            >
              {(Object.keys(INTERVAL) as BillingInterval[]).map((key) => (
                <option key={key} value={key}>
                  {INTERVAL[key]}
                </option>
              ))}
            </Select>
          </div>
          <ul className="mt-2 grid gap-2 sm:grid-cols-3">
            {plans
              .filter((plan) => plan.interval === interval)
              .map((plan) => (
                <li key={plan.tier} className="space-y-2 rounded-lg border border-border px-3 py-2.5 text-[13px] text-foreground">
                  <p className="font-medium">{TIER[plan.tier]}</p>
                  <p>{plan.amountPaise === null ? 'Price not set' : rupees(plan.amountPaise)}</p>
                  {canChoose && plan.amountPaise !== null && (
                    <Button size="sm" loading={pending === plan.tier} disabled={pending !== null} onClick={() => subscribe(plan.tier)}>
                      Subscribe to {TIER[plan.tier]}
                    </Button>
                  )}
                </li>
              ))}
          </ul>
          {!paymentsEnabled && <p className="mt-2 text-[13px] text-muted-foreground">Payments are not switched on yet.</p>}
          {paymentsEnabled && (
            <p className="mt-2 text-[13px] text-muted-foreground">Test mode: no real money is charged.</p>
          )}
        </div>
        <div className="px-5 py-4">
          <h3 className={heading}>Payment history</h3>
          {payments === null ? (
            <p className="mt-1 text-[13px] text-muted-foreground">Payment history could not be loaded.</p>
          ) : payments.length === 0 ? (
            <p className="mt-1 text-[13px] text-muted-foreground">No payments yet.</p>
          ) : (
            <ul className="mt-2 divide-y divide-border text-[13px] text-foreground">
              {payments.map((payment) => (
                <li key={payment.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span>{formatDate(payment.date)}</span>
                  <span>{rupees(payment.amountPaise)}</span>
                  <span className="capitalize">{payment.status}</span>
                  {payment.invoiceUrl?.startsWith('https://') && (
                    <a className="text-accent underline" href={payment.invoiceUrl} target="_blank" rel="noreferrer">
                      Invoice
                    </a>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
        {!open && (
          <form onSubmit={redeem} className="flex flex-wrap items-end gap-2 px-5 py-4">
            <label className="min-w-0 flex-1 text-[13px] text-foreground">
              Complimentary code
              <Input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" className="mt-1" />
            </label>
            <Button type="submit" variant="secondary" loading={pending === 'redeem'} disabled={code.trim().length < 16}>
              Apply code
            </Button>
          </form>
        )}
      </Card>
    </>
  );
}
