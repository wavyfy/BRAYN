import type { ReactNode } from 'react';
import { apiFetch, ApiError } from '@/lib/api';
import { ApiErrorState } from '@/components/api-error-state';
import { StatusBadge } from '@/components/ui/status-badge';
import { AskIcon } from '@/components/ui/icons';
import { SectionError } from './section-error';
import { Avatar } from '@/components/ui/avatar';
import { Metric } from '@/components/ui/metric';
import { SectionHeader } from '@/components/ui/section';
import { formatDateTime, formatRelative, providerLabel } from '@/lib/format';
import { formatMoney } from '@/lib/money';
import { RecalculateHealthButton } from './recalculate-health-button';
import { DetectOpportunitiesButton } from './detect-opportunities-button';
import { GenerateRecommendationsButton } from './generate-recommendations-button';
import { AskBraynCard } from './ask-brayn-card';
import { AiUnavailableNotice } from '@/components/ai-unavailable-notice';
import { isAiAvailable } from '@/lib/ai-provider';
import { loadAiProviderStatus } from '@/lib/ai-provider-status';
import { byokUiEnabled } from '@/lib/byok-ui';
import { NextBestAction } from './next-best-action';
import { ActivityTimeline, type ActivityEntry } from './activity-timeline';
import { RiskEngagement, type CustomerHealthState, type HealthHistoryEntry } from './risk-engagement';
import { RevenueOpportunities, type RevenueOpportunity, type Recommendation } from './revenue-opportunities';
import { CustomerMemory, type MemoryEntry } from './customer-memory';
import { CustomerPreferences, type Preference } from './customer-preferences';
import { CustomerSummary, RefreshSummaryButton, type CustomerSummaryView } from './customer-summary';
import { EraseCustomerButton } from './erase-customer-button';

type CustomerRecord = {
  canonicalCustomerId: string;
  profile: { email: string | null; firstName: string | null; lastName: string | null; phone: string | null };
  sourceCustomers: { provider: string; externalId: string }[];
  commerceContext: {
    ordersCount: number;
    totalSpent: string;
    lastOrderAt: string | null;
    ordersLast90Days: number;
    recentOrders: { provider: string; externalId: string; totalPrice: string | null; createdAt: string }[];
  };
  behaviouralContext: {
    eventsCount: number;
    lastActivityAt: string | null;
    recentEvents: { eventType: string; occurredAt: string }[];
  };
};

type SectionResult<T> = { ok: true; data: T } | { ok: false; message: string };

/** A section-level fetch: an expected API error becomes an inline message for that section instead of failing the whole page. */
async function fetchSection<T>(path: string): Promise<SectionResult<T>> {
  try {
    return { ok: true, data: (await apiFetch(path)) as T };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, message: error.message };
    throw error;
  }
}

function customerName(customer: CustomerRecord): string {
  const name = [customer.profile.firstName, customer.profile.lastName].filter(Boolean).join(' ');
  return name || customer.profile.email || 'Unnamed customer';
}

function contactLine(customer: CustomerRecord): string | undefined {
  const parts = [customer.profile.email, customer.profile.phone].filter((v): v is string => Boolean(v));
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** Relative time for scanning, exact time on hover; "—" when there's nothing to date. */
function When({ value }: { value: string | null }) {
  if (!value) return <>—</>;
  return <span title={formatDateTime(value)}>{formatRelative(value)}</span>;
}

/** A labelled cluster of related panels, so the page reads as three jobs rather than one long list. */
function Group({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="space-y-4">
      <p className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-foreground">
        <span aria-hidden className="h-4 w-1 rounded-full bg-accent" />
        {label}
      </p>
      {children}
    </div>
  );
}

/** One page section: a tinted title bar over its own surface. */
function Panel({ id, title, count, action, children }: { id?: string; title: string; count?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} className="scroll-mt-4 overflow-hidden rounded-2xl border border-border-strong bg-surface shadow-raised">
      <SectionHeader title={title} count={count} action={action} className="min-h-12 border-b border-border-strong bg-subtle px-4 py-2" />
      <div className="p-4">{children}</div>
    </section>
  );
}

/**
 * Doc19 Phase 8 / doc11 Customer Intelligence View — a customer intelligence
 * workspace. Identity + key metrics lead; the main column groups what to do
 * now and what is known about the customer; the side rail holds risk and
 * activity; Ask BRAYN floats over the page.
 */
export default async function CustomerDetailPage({
  params,
}: {
  params: Promise<{ workspaceId: string; canonicalCustomerId: string }>;
}) {
  const { workspaceId, canonicalCustomerId } = await params;
  const base = `/api/v1/workspaces/${workspaceId}/customers/${canonicalCustomerId}`;

  let customer: CustomerRecord, activity: ActivityEntry[];
  let opportunitiesResult: SectionResult<RevenueOpportunity[]>, recommendationsResult: SectionResult<Recommendation[]>;
  try {
    [customer, activity, opportunitiesResult, recommendationsResult] = await Promise.all([
      apiFetch(base),
      apiFetch(`${base}/activity`),
      fetchSection<RevenueOpportunity[]>(`${base}/opportunities`),
      fetchSection<Recommendation[]>(`${base}/recommendations`),
    ]);
  } catch (error) {
    if (error instanceof ApiError) {
      return (
        <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${workspaceId}/customers`} backLabel="Back to Customers" />
      );
    }
    throw error;
  }

  // Health is calculated on demand — "not yet calculated" (404) is an expected empty state, not a page-level error.
  const byok = byokUiEnabled();
  const [health, memoryResult, preferencesResult, summaryResult, historyResult, membershipsResult, aiStatus] = await Promise.all([
    apiFetch(`${base}/health`).catch((error: unknown): null => {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }) as Promise<CustomerHealthState | null>,
    fetchSection<MemoryEntry[]>(`${base}/memory`),
    fetchSection<Preference[]>(`${base}/preferences`),
    fetchSection<CustomerSummaryView>(`${base}/summary`),
    fetchSection<HealthHistoryEntry[]>(`${base}/health/history`),
    // Only to decide whether to offer the owner-only erase action; the backend enforces the role regardless.
    fetchSection<Array<{ id: string; role: string }>>('/api/v1/users/me/workspaces'),
    byok ? loadAiProviderStatus(workspaceId) : Promise.resolve(null),
  ]);
  // BYOK: AI actions (Ask BRAYN, summary refresh) are offered only while the workspace has a working key.
  const aiAvailable = !byok || isAiAvailable(aiStatus);
  const isOwner = membershipsResult.ok && membershipsResult.data.find((membership) => membership.id === workspaceId)?.role === 'owner';

  const opportunities = opportunitiesResult.ok ? opportunitiesResult.data : [];
  const recommendations = recommendationsResult.ok ? recommendationsResult.data : [];
  const recommendedIds = new Set(recommendations.map((recommendation) => recommendation.sourceOpportunityId));
  const needsRecommendations = recommendationsResult.ok && opportunities.some((opportunity) => !recommendedIds.has(opportunity.id));
  const { commerceContext, behaviouralContext } = customer;
  const name = customerName(customer);
  const contact = contactLine(customer);

  return (
    <main>
      {/* Profile card: who the customer is and the five numbers behind them, in one raised surface. No back-link: the shell's Customers item provides it. */}
      <div className="px-6 pb-6 pt-8 lg:px-8">
        <header className="mx-auto max-w-[1280px] overflow-hidden rounded-2xl border border-border bg-surface shadow-raised">
          <div className="flex flex-wrap items-center gap-4 border-b border-border bg-accent-soft/50 px-5 py-5 sm:px-6">
            <Avatar name={name} size="lg" />
            <div className="min-w-0">
              <h1 className="font-display text-[28px] font-medium leading-9 tracking-[-0.01em] text-foreground [overflow-wrap:anywhere]">{name}</h1>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
                {contact && <span className="[overflow-wrap:anywhere]">{contact}</span>}
                {customer.sourceCustomers.map((source) => (
                  <StatusBadge key={`${source.provider}:${source.externalId}`} tone="neutral">
                    {providerLabel(source.provider)}
                  </StatusBadge>
                ))}
              </div>
            </div>
            {isOwner && (
              <div className="ml-auto">
                <EraseCustomerButton workspaceId={workspaceId} canonicalCustomerId={canonicalCustomerId} />
              </div>
            )}
          </div>
          <aside aria-label="Customer facts">
            <dl className="flex flex-wrap gap-px bg-border [&>*]:max-w-full [&>*]:flex-[1_1_150px] [&>*]:bg-surface">
              <Metric label="Total spent" value={formatMoney(commerceContext.totalSpent)} />
              <Metric label="Orders" value={commerceContext.ordersCount} hint={`${commerceContext.ordersLast90Days} in the last 90 days`} />
              <Metric label="Last order" value={<When value={commerceContext.lastOrderAt} />} compact />
              <Metric
                label="Open opportunities"
                value={opportunitiesResult.ok ? opportunities.length : '—'}
                hint={recommendationsResult.ok && recommendations.length > 0 ? `${recommendations.length} with a recommendation` : undefined}
              />
              <Metric
                label="Website behaviour"
                compact
                value={`${behaviouralContext.eventsCount} event${behaviouralContext.eventsCount === 1 ? '' : 's'}`}
                hint={
                  <>
                    Last active <When value={behaviouralContext.lastActivityAt} />
                  </>
                }
              />
            </dl>
          </aside>
        </header>
      </div>

      {/* Section index: one click to any block of this long page (plain anchors, no script). */}
      <nav aria-label="On this page" className="mx-auto max-w-[1280px] px-6 pb-4 lg:px-8">
        <ul className="flex flex-wrap gap-1.5 text-[13px]">
          {[
            ['opportunities', 'Opportunities'],
            ['summary', 'Summary'],
            ['risk', 'Risk & engagement'],
            ['activity', 'Activity'],
            ['memory', 'Memory & preferences'],
          ].map(([id, label]) => (
            <li key={id}>
              <a
                href={`#${id}`}
                className="inline-flex min-h-8 items-center rounded-full border border-border bg-surface px-3 font-medium text-muted-foreground transition-colors hover:border-accent/40 hover:bg-accent-soft hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11"
              >
                {label}
              </a>
            </li>
          ))}
        </ul>
      </nav>

      <div className="mx-auto grid max-w-[1280px] grid-cols-1 items-start gap-8 px-6 pb-28 lg:grid-cols-[minmax(0,1fr)_380px] lg:px-8">
        {/* Main column — what to do about this customer first, then what we know about them. */}
        <div className="min-w-0 space-y-10">
          <Group label="Act now">
            <NextBestAction opportunities={opportunities} recommendations={recommendations} />

            <Panel
              id="opportunities"
              title="Revenue opportunities"
              count={opportunitiesResult.ok && opportunities.length > 0 ? `${opportunities.length} open` : undefined}
              action={
                <>
                  {needsRecommendations && <GenerateRecommendationsButton workspaceId={workspaceId} canonicalCustomerId={canonicalCustomerId} />}
                  <DetectOpportunitiesButton workspaceId={workspaceId} canonicalCustomerId={canonicalCustomerId} />
                </>
              }
            >
              {!opportunitiesResult.ok ? (
                <SectionError what="Opportunities" message={opportunitiesResult.message} />
              ) : (
                <>
                  {!recommendationsResult.ok && <SectionError what="Recommendations" message={recommendationsResult.message} boxed={false} />}
                  <RevenueOpportunities
                    workspaceId={workspaceId}
                    canonicalCustomerId={canonicalCustomerId}
                    opportunities={opportunities}
                    recommendations={recommendations}
                  />
                </>
              )}
            </Panel>
          </Group>

          <Group label="About this customer">
            <Panel
              id="summary"
              title="Summary"
              action={aiAvailable ? <RefreshSummaryButton workspaceId={workspaceId} canonicalCustomerId={canonicalCustomerId} hasSummary={summaryResult.ok && Boolean(summaryResult.data.summary)} /> : undefined}
            >
              {summaryResult.ok ? <CustomerSummary view={summaryResult.data} /> : <SectionError what="Summary" message={summaryResult.message} />}
            </Panel>

            <Panel id="memory" title="Memory" count={memoryResult.ok && memoryResult.data.length > 0 ? memoryResult.data.length : undefined}>
              {memoryResult.ok ? (
                <CustomerMemory workspaceId={workspaceId} canonicalCustomerId={canonicalCustomerId} entries={memoryResult.data} />
              ) : (
                <SectionError what="Memory" message={memoryResult.message} />
              )}
            </Panel>

            <Panel title="Preferences" count={preferencesResult.ok && preferencesResult.data.length > 0 ? preferencesResult.data.length : undefined}>
              {preferencesResult.ok ? (
                <CustomerPreferences workspaceId={workspaceId} canonicalCustomerId={canonicalCustomerId} preferences={preferencesResult.data} />
              ) : (
                <SectionError what="Preferences" message={preferencesResult.message} />
              )}
            </Panel>
          </Group>
        </div>

        {/* Side rail — reference material: risk, then the activity and website-behaviour journey (scrolls inside its panel). */}
        <aside aria-label="Customer context" className="min-w-0">
          <Group label="Health & history">
            <Panel id="risk" title="Risk & engagement" action={<RecalculateHealthButton workspaceId={workspaceId} canonicalCustomerId={canonicalCustomerId} />}>
              <RiskEngagement health={health} history={historyResult.ok ? historyResult.data : []} />
            </Panel>

            <Panel id="activity" title="Activity" count={activity.length > 0 ? activity.length : undefined}>
              <div className="max-h-[32rem] overflow-y-auto [scrollbar-gutter:stable]" tabIndex={0} role="region" aria-label="Activity timeline">
                <ActivityTimeline activity={activity} />
              </div>
            </Panel>
          </Group>
        </aside>
      </div>

      {/* Ask BRAYN floats over the page. A native popover: no script, closes on Escape or an outside click, and keeps the conversation while closed. */}
      <button
        type="button"
        popoverTarget="ask-brayn"
        aria-label="Open Ask BRAYN"
        className="fixed bottom-6 right-6 z-30 inline-flex h-14 items-center gap-2.5 rounded-full bg-accent pl-4 pr-5 text-[15px] font-semibold text-accent-foreground shadow-[0_10px_30px_-6px_rgb(var(--scrim)/0.5)] ring-4 ring-accent/25 transition hover:scale-105 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-focus"
      >
        <AskIcon className="h-5 w-5 translate-y-[1.5px]" />
        <span className="leading-none">Ask BRAYN</span>
      </button>
      <div
        id="ask-brayn"
        popover="auto"
        className="fixed inset-auto bottom-24 right-6 m-0 max-h-[min(640px,calc(100vh-8rem))] w-[min(420px,calc(100vw-3rem))] overflow-y-auto rounded-2xl border-2 border-accent bg-surface p-0 text-foreground shadow-[0_24px_60px_-12px_rgb(var(--scrim)/0.55)] backdrop:bg-scrim/45"
      >
        <section aria-labelledby="ask-brayn-heading">
          {aiAvailable ? (
            <AskBraynCard
              workspaceId={workspaceId}
              canonicalCustomerId={canonicalCustomerId}
              context={{
                customerName: name,
                healthCalculated: health !== null,
                openOpportunities: opportunitiesResult.ok ? opportunities.length : null,
                activeRecommendations: recommendationsResult.ok ? recommendations.length : null,
              }}
            />
          ) : (
            <div className="p-4">
              <h2 id="ask-brayn-heading" className="mb-2 text-sm font-semibold text-foreground">
                Ask BRAYN
              </h2>
              <AiUnavailableNotice workspaceId={workspaceId} status={aiStatus} compact />
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
