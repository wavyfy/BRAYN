import Link from 'next/link';
import { SignalBand, SignalEyebrow, signalActionClass } from '@/components/ui/signal-band';
import { ArrowRightIcon } from '@/components/ui/icons';
import { deriveInsights, type DashboardInsightInput } from '@/lib/dashboard-insights';
import { providerLabel } from '@/lib/format';

/**
 * The dashboard's lead: one sentence about the most urgent thing, and the open-opportunity count it relates to. Both come
 * only from the dashboard API's own fields (`deriveInsights`), the same source as the ranked list below it. The action
 * goes to the page that fixes it, and only when the caller's role may open that page.
 */
export function BriefingBand({
  workspaceId,
  dashboard,
  showCustomerLinks,
}: {
  workspaceId: string;
  dashboard: DashboardInsightInput;
  showCustomerLinks: boolean;
}) {
  const insights = deriveInsights(dashboard, providerLabel);
  // A brand-new workspace has nothing to brief on yet; the setup guide leads instead.
  if (insights.length === 0 && dashboard.customersCount === 0) return null;

  const { total, byPriority } = dashboard.openOpportunities;
  const urgent = (byPriority.critical ?? 0) + (byPriority.high ?? 0);
  const lead = insights[0];
  const href = !lead
    ? null
    : lead.target === 'integrations'
      ? `/workspace/${workspaceId}/integrations`
      : showCustomerLinks
        ? `/workspace/${workspaceId}/customers`
        : null;

  return (
    <SignalBand aria-label="Briefing" className="grid gap-8 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
      <div className="min-w-0">
        <SignalEyebrow>Briefing</SignalEyebrow>
        <p className="mt-2 max-w-xl font-display text-[26px] leading-8 sm:text-[30px] sm:leading-9">
          {lead ? lead.text : 'All clear. No urgent opportunities, ready recommendations or connection errors right now.'}
        </p>
        {insights.length > 1 && (
          <p className="mt-2 text-[13px] text-ink-muted">
            {insights.length - 1} more {insights.length - 1 === 1 ? 'item' : 'items'} below.
          </p>
        )}
        {href && lead && (
          <Link href={href} className={`${signalActionClass} mt-5`}>
            {lead.target === 'integrations' ? 'Review sources' : 'Review customers'} <ArrowRightIcon className="h-3.5 w-3.5" />
          </Link>
        )}
      </div>
      <div className="md:text-right">
        <SignalEyebrow>Open opportunities</SignalEyebrow>
        <p className="mt-1 text-[56px] font-semibold leading-none tracking-[-0.03em] tabular-nums">{total}</p>
        {urgent > 0 && <p className="mt-2 text-[13px] text-ink-muted">{urgent} critical or high priority</p>}
      </div>
    </SignalBand>
  );
}
