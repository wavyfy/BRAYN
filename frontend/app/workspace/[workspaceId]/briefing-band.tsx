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
  const pills = (
    [
      ['critical', 'Critical', 'bg-danger'],
      ['high', 'High', 'bg-warning'],
      ['medium', 'Medium', 'bg-info'],
      ['low', 'Low', 'bg-ink-muted'],
    ] as const
  ).filter(([key]) => (byPriority[key] ?? 0) > 0);
  const lead = insights[0];
  const { critical = 0, high = 0 } = byPriority;
  const urgentLead = lead?.id === 'urgent-opportunities';
  // The insight sentence ("2 urgent opportunities open (1 critical, 1 high).") stays in the list below; the band leads with the count itself, then says what it is made of.
  const headline = urgentLead ? `${critical + high} urgent ${critical + high === 1 ? 'opportunity' : 'opportunities'}` : lead?.text;
  const breakdown = [critical > 0 && `${critical} critical`, high > 0 && `${high} high priority`].filter(Boolean).join(' and ');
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
          {headline ?? 'All clear. No urgent opportunities, ready recommendations or connection errors right now.'}
        </p>
        {urgentLead && <p className="mt-1.5 text-[15px] text-ink-foreground/90">{breakdown} — review these first.</p>}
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
        {pills.length > 0 && (
          <ul aria-label="Urgency summary" className="mt-3 flex flex-wrap gap-1.5 md:justify-end">
            {pills.map(([key, label, dot]) => (
              <li
                key={key}
                className="inline-flex items-center gap-1.5 rounded-full bg-ink-foreground/10 px-2.5 py-1 text-xs font-medium text-ink-foreground ring-1 ring-inset ring-ink-foreground/20"
              >
                <span aria-hidden className={`h-2 w-2 rounded-full ${dot}`} />
                <span className="tabular-nums">{byPriority[key]}</span> {label}
              </li>
            ))}
          </ul>
        )}
      </div>
    </SignalBand>
  );
}
