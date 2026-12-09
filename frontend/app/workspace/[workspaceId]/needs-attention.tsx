import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { SectionHeader } from '@/components/ui/section';
import { StatusDot } from '@/components/ui/status-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { ArrowRightIcon } from '@/components/ui/icons';
import { deriveInsights, type DashboardInsightInput } from '@/lib/dashboard-insights';
import { providerLabel } from '@/lib/format';

/**
 * Executive "Needs attention" list, computed only from the dashboard API's own fields (see `deriveInsights`). A row
 * links to the page that fixes it, and only when the caller's role may open that page.
 */
export function NeedsAttention({
  workspaceId,
  dashboard,
  showCustomerLinks,
}: {
  workspaceId: string;
  dashboard: DashboardInsightInput;
  showCustomerLinks: boolean;
}) {
  const insights = deriveInsights(dashboard, providerLabel);
  // A brand-new workspace has nothing to attend to yet; the onboarding checklist covers it, so say nothing here.
  if (insights.length === 0 && dashboard.customersCount === 0) return null;

  return (
    <Card className="p-5">
      <SectionHeader
        title="Needs attention"
        count={insights.length > 0 ? String(insights.length) : undefined}
      />
      {insights.length === 0 ? (
        <EmptyState
          title="All clear"
          message="No urgent opportunities, ready recommendations or connection errors right now."
          className="py-8"
        />
      ) : (
        <ol className="mt-3 divide-y divide-border">
          {insights.map((insight, index) => {
            const href =
              insight.target === 'integrations'
                ? `/workspace/${workspaceId}/integrations`
                : showCustomerLinks
                  ? `/workspace/${workspaceId}/customers`
                  : null;
            return (
              <li
                key={insight.id}
                className="flex items-center justify-between gap-3 py-3 text-[13px]"
              >
                <span aria-hidden className="w-4 shrink-0 text-xs tabular-nums text-muted-foreground">
                  {index + 1}
                </span>
                <StatusDot tone={insight.tone} className="min-w-0 flex-1 text-foreground">
                  {insight.text}
                </StatusDot>
                {href && (
                  <Link
                    href={href}
                    className="inline-flex shrink-0 items-center gap-1 font-medium text-accent hover:underline max-md:min-h-11"
                  >
                    {insight.target === 'integrations' ? 'Review sources' : 'Review customers'}{' '}
                    <ArrowRightIcon className="h-3 w-3" />
                  </Link>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </Card>
  );
}
