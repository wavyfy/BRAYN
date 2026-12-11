import Link from 'next/link';
import { apiFetch, ApiError } from '@/lib/api';
import { ImportantPendingActions, type NotificationsPage } from './important-pending-actions';
import { OnboardingChecklist } from './onboarding-checklist';
import { AiSetupCard } from './ai-setup-card';
import { loadAiProviderStatus } from '@/lib/ai-provider-status';
import { byokUiEnabled } from '@/lib/byok-ui';
import { NeedsAttention } from './needs-attention';
import { BriefingBand } from './briefing-band';
import { formatMoney, AMOUNT_UNIT_NOTE } from '@/lib/money';
import { integrationStatusSummary } from '@/lib/dashboard-insights';
import {
  deriveOnboarding,
  SUPPORTED_COMMERCE_PLATFORMS,
  type OnboardingImportRun,
} from '@/lib/onboarding';
import { Card } from '@/components/ui/card';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { Metric, MetricStrip } from '@/components/ui/metric';
import { SectionHeader } from '@/components/ui/section';
import { StatusDot, type BadgeTone } from '@/components/ui/status-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { LinkButton } from '@/components/ui/link-button';
import { ArrowRightIcon } from '@/components/ui/icons';
import { canViewCustomers } from '@/lib/access';
import { formatDateTime, formatRelative, providerLabel } from '@/lib/format';

type Workspace = { id: string; name: string; createdAt: string };
type WorkspaceSummary = { id: string; name: string; role: string };
type Priority = 'critical' | 'high' | 'medium' | 'low';

type DashboardSummary = {
  customersCount: number;
  commerce: { ordersCount: number; totalSpent: string };
  openOpportunities: { total: number; byPriority: Record<Priority, number> };
  activeRecommendationsCount: number;
  integrations: { provider: string; status: string; lastSyncedAt: string | null }[];
};

const integrationStatusTone: Record<string, BadgeTone> = {
  connected: 'success',
  syncing: 'info',
  error: 'danger',
  disconnected: 'neutral',
};

const PRIORITIES: { key: Priority; label: string; bar: string; tone: BadgeTone }[] = [
  { key: 'critical', label: 'Critical', bar: 'bg-danger', tone: 'danger' },
  { key: 'high', label: 'High', bar: 'bg-warning', tone: 'warning' },
  { key: 'medium', label: 'Medium', bar: 'bg-info', tone: 'info' },
  { key: 'low', label: 'Low', bar: 'bg-muted-foreground/40', tone: 'neutral' },
];

/** Workspace-wide open opportunities by priority — each row's bar is its real share of the open total. */
function OpportunityBreakdown({
  workspaceId,
  opportunities,
  showCustomerLinks,
}: {
  workspaceId: string;
  opportunities: DashboardSummary['openOpportunities'];
  showCustomerLinks: boolean;
}) {
  if (opportunities.total === 0) {
    return (
      <EmptyState
        title="No open opportunities"
        message="Opportunities appear here once BRAYN detects them for your customers."
        action={
          showCustomerLinks && (
            <LinkButton href={`/workspace/${workspaceId}/customers`} variant="secondary" size="sm">
              Open customers
            </LinkButton>
          )
        }
        className="py-10"
      />
    );
  }

  return (
    <ul aria-label="Open opportunities by priority" className="space-y-3">
      {PRIORITIES.map(({ key, label, bar }) => {
        const count = opportunities.byPriority[key] ?? 0;
        const share = Math.round((count / opportunities.total) * 100);
        return (
          <li key={key} className="grid grid-cols-[88px_1fr_40px] items-center gap-3 text-[13px]">
            <span className="text-foreground/80">{label}</span>
            <span
              className="h-2 overflow-hidden rounded-full bg-subtle"
              role="img"
              aria-label={`${label}: ${count} of ${opportunities.total}`}
            >
              <span className={`block h-full rounded-full ${bar}`} style={{ width: `${share}%` }} />
            </span>
            <span className="text-right font-medium tabular-nums text-foreground">{count}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** Doc 19 Phase 2 Visible Result — "See workspace state" and "manage basic workspace settings"; doc11 Merchant Dashboard. */
export default async function WorkspacePage(props: { params: Promise<{ workspaceId: string }> }) {
  const params = await props.params;
  let workspace: Workspace, memberships: WorkspaceSummary[], dashboard: DashboardSummary;
  let notifications: NotificationsPage | null;
  try {
    [workspace, memberships, dashboard, notifications] = await Promise.all([
      apiFetch(`/api/v1/workspaces/${params.workspaceId}`),
      apiFetch('/api/v1/users/me/workspaces'),
      apiFetch(`/api/v1/workspaces/${params.workspaceId}/dashboard`),
      // A notifications failure shows inline in its own section rather than failing the whole dashboard.
      apiFetch(`/api/v1/workspaces/${params.workspaceId}/notifications?limit=10`).catch(() => null),
    ]);
  } catch (error) {
    // Expected API failures (not a member, workspace deleted, ...) render inline rather than
    // crashing to the route error boundary — see "24. BRAYN UI UX Specification" (State Requirements).
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref="/" />;
    }
    throw error;
  }
  const role = memberships.find((m) => m.id === workspace.id)?.role;
  const canManage = role === 'owner' || role === 'admin';
  const showCustomerLinks = canViewCustomers(role);
  // Onboarding (WP5): derived from live data on every load — resumable, nothing stored. A failed import-status read
  // is shown as "couldn't load", never as "not started".
  const commerce = dashboard.integrations.find(
    (integration) =>
      (SUPPORTED_COMMERCE_PLATFORMS as readonly string[]).includes(integration.provider) &&
      integration.status !== 'disconnected',
  );
  const commerceImport: OnboardingImportRun | undefined = commerce
    ? await (
        apiFetch(
          `/api/v1/workspaces/${params.workspaceId}/integrations/${commerce.provider}/import`,
        ) as Promise<OnboardingImportRun>
      ).then(
        (run) => run ?? null,
        () => undefined,
      )
    : null;
  const onboarding = deriveOnboarding(dashboard.integrations, commerceImport);
  // BYOK onboarding step; an unreadable status shows nothing here (the AI pages explain it themselves).
  const aiStatus = byokUiEnabled() ? await loadAiProviderStatus(workspace.id) : null;

  return (
    <main>
      <PageHeader
        title="Dashboard"
       
        description={workspace.name}
        actions={
          showCustomerLinks && (
            <LinkButton href={`/workspace/${workspace.id}/customers`} variant="secondary">
              Customers <ArrowRightIcon className="h-3.5 w-3.5" />
            </LinkButton>
          )
        }
      />

      <PageBody className="space-y-6">
        {/* While setup is unfinished the guide leads; afterwards its optional next steps move to the rail. */}
        {!onboarding.complete && <OnboardingChecklist workspaceId={workspace.id} state={onboarding} canManage={canManage} />}
        {aiStatus && <AiSetupCard workspaceId={workspace.id} status={aiStatus} canManage={canManage} />}

        <BriefingBand workspaceId={workspace.id} dashboard={dashboard} showCustomerLinks={showCustomerLinks} />

        <div>
          <MetricStrip className="sm:grid-cols-2 lg:grid-cols-4">
            <Metric label="Customers" value={dashboard.customersCount} />
            <Metric label="Orders" value={dashboard.commerce.ordersCount} />
            <Metric label="Order value" value={formatMoney(dashboard.commerce.totalSpent)} />
            <Metric label="Active recommendations" value={dashboard.activeRecommendationsCount} />
          </MetricStrip>
          <p className="mt-2 text-xs text-muted-foreground">{AMOUNT_UNIT_NOTE}</p>
        </div>

        <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <div className="min-w-0 space-y-5">
            <NeedsAttention workspaceId={workspace.id} dashboard={dashboard} showCustomerLinks={showCustomerLinks} />

            <ImportantPendingActions workspaceId={workspace.id} notifications={notifications} showCustomerLinks={showCustomerLinks} />

          <Card className="p-5">
            <SectionHeader
              title="Revenue opportunities by priority"
              count={
                dashboard.openOpportunities.total > 0
                  ? `${dashboard.openOpportunities.total} open`
                  : undefined
              }
              action={
                showCustomerLinks &&
                dashboard.openOpportunities.total > 0 && (
                  <Link
                    href={`/workspace/${workspace.id}/customers`}
                    className="inline-flex items-center text-[13px] font-medium text-accent hover:underline max-md:min-h-11"
                  >
                    Review customers
                  </Link>
                )
              }
            />
            <div className="mt-5">
              <OpportunityBreakdown
                workspaceId={workspace.id}
                opportunities={dashboard.openOpportunities}
                showCustomerLinks={showCustomerLinks}
              />
            </div>
          </Card>
          </div>

          <div className="min-w-0 space-y-5 xl:sticky xl:top-4">
          <Card className="p-5">
            <SectionHeader
              title="Connected sources"
              count={integrationStatusSummary(dashboard.integrations) || undefined}
              action={
                <Link
                  href={`/workspace/${workspace.id}/integrations`}
                  className="inline-flex items-center text-[13px] font-medium text-accent hover:underline max-md:min-h-11"
                >
                  Manage
                </Link>
              }
            />
            {dashboard.integrations.length === 0 ? (
              <EmptyState message="No data sources connected yet." className="py-8" />
            ) : (
              <ul className="mt-3 divide-y divide-border">
                {dashboard.integrations.map((integration) => (
                  <li
                    key={integration.provider}
                    className="flex items-center justify-between gap-3 py-2.5"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        aria-hidden
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-subtle text-xs font-semibold text-foreground/70 ring-1 ring-inset ring-border"
                      >
                        {providerLabel(integration.provider).charAt(0)}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-[13px] font-medium text-foreground">
                          {providerLabel(integration.provider)}
                        </p>
                        <p
                          className="text-xs text-muted-foreground"
                          title={formatDateTime(integration.lastSyncedAt)}
                        >
                          {integration.lastSyncedAt
                            ? `Synced ${formatRelative(integration.lastSyncedAt)}`
                            : 'Not synced yet'}
                        </p>
                      </div>
                    </div>
                    <StatusDot
                      tone={integrationStatusTone[integration.status] ?? 'neutral'}
                      className="capitalize"
                    >
                      {integration.status}
                    </StatusDot>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {onboarding.complete && <OnboardingChecklist workspaceId={workspace.id} state={onboarding} canManage={canManage} />}
          </div>
        </div>
      </PageBody>
    </main>
  );
}
