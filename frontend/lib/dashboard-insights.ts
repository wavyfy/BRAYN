export type DashboardInsightInput = {
  customersCount: number;
  openOpportunities: {
    total: number;
    byPriority: Partial<Record<'critical' | 'high' | 'medium' | 'low', number>>;
  };
  activeRecommendationsCount: number;
  integrations: { provider: string; status: string }[];
};

export type Insight = {
  id: string;
  tone: 'danger' | 'warning' | 'info';
  text: string;
  target: 'customers' | 'integrations';
};

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * "Needs attention" items computed ONLY from fields the dashboard API returns (no invented metrics or thresholds):
 * urgent open opportunities, ready recommendations and integrations in an error state. Most urgent first.
 */
export function deriveInsights(
  dashboard: DashboardInsightInput,
  label: (provider: string) => string,
): Insight[] {
  const insights: Insight[] = [];
  const { critical = 0, high = 0 } = dashboard.openOpportunities.byPriority;
  const urgent = critical + high;

  for (const integration of dashboard.integrations.filter((item) => item.status === 'error')) {
    insights.push({
      id: `integration-${integration.provider}`,
      tone: 'danger',
      text: `${label(integration.provider)} has a connection or sync error. Its data may be out of date.`,
      target: 'integrations',
    });
  }
  if (urgent > 0) {
    const parts = [critical > 0 && `${critical} critical`, high > 0 && `${high} high`]
      .filter(Boolean)
      .join(', ');
    insights.push({
      id: 'urgent-opportunities',
      tone: critical > 0 ? 'danger' : 'warning',
      text: `${plural(urgent, 'urgent opportunity', 'urgent opportunities')} open (${parts}).`,
      target: 'customers',
    });
  }
  if (dashboard.activeRecommendationsCount > 0) {
    insights.push({
      id: 'recommendations',
      tone: 'info',
      text: `${plural(dashboard.activeRecommendationsCount, 'recommendation', 'recommendations')} ready to act on.`,
      target: 'customers',
    });
  }
  return insights;
}

/** Counts of connected sources by status, e.g. for "2 connected · 1 error". Statuses are shown as the API names them. */
export function integrationStatusSummary(integrations: { status: string }[]): string {
  const counts = new Map<string, number>();
  for (const { status } of integrations) counts.set(status, (counts.get(status) ?? 0) + 1);
  return [...counts].map(([status, count]) => `${count} ${status}`).join(' · ');
}
