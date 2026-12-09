import Link from 'next/link';
import { apiFetch, ApiError } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { StatusDot } from '@/components/ui/status-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { SectionHeader } from '@/components/ui/section';
import { AutomationsIcon, ChevronRightIcon } from '@/components/ui/icons';
import { CreateAutomationForm } from './create-automation-form';
import { actionLabel, triggerLabel } from './labels';

type Automation = { id: string; name: string; triggerType: string; actionType: string; enabled: boolean };
type WorkspaceSummary = { id: string; name: string; role: string };

/** Doc19 Phase 15 UI — "Merchant can create and observe a real automation from trigger to completed action." */
export default async function AutomationsPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;

  let automations: Automation[], memberships: WorkspaceSummary[];
  try {
    [automations, memberships] = await Promise.all([
      apiFetch(`/api/v1/workspaces/${workspaceId}/automations`),
      apiFetch('/api/v1/users/me/workspaces'),
    ]);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${workspaceId}`} backLabel="Back to Workspace" />;
    }
    throw error;
  }

  const role = memberships.find((m) => m.id === workspaceId)?.role;
  const canManage = role === 'owner' || role === 'admin' || role === 'marketing';
  const enabledCount = automations.filter((automation) => automation.enabled).length;

  return (
    <main>
      <PageHeader title="Automations" description="Business Action Automation — what BRAYN does automatically when something happens." />

      <PageBody>
        <div className={canManage ? 'grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_380px] [&>:last-child]:xl:sticky [&>:last-child]:xl:top-4' : ''}>
          <section>
            <SectionHeader title="All automations" count={automations.length > 0 ? `${enabledCount} of ${automations.length} enabled` : undefined} />
            {automations.length === 0 ? (
              <div className="mt-3 overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
                <EmptyState icon={<AutomationsIcon />} title="No automations yet" message={canManage ? 'Create one to act on new opportunities or health changes automatically.' : 'No automations have been set up in this workspace.'} />
              </div>
            ) : (
              <div className="mt-3 space-y-6">
                {[
                  { label: 'Enabled', items: automations.filter((automation) => automation.enabled) },
                  { label: 'Disabled', items: automations.filter((automation) => !automation.enabled) },
                ]
                  .filter((group) => group.items.length > 0)
                  .map((group) => (
                    <div key={group.label}>
                      {/* Only label the groups when there is more than one, so a single list stays quiet. */}
                      {enabledCount > 0 && enabledCount < automations.length && (
                        <h3 className="mb-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">{group.label}</h3>
                      )}
                      <ul className="space-y-2">
                        {group.items.map((automation) => (
                          <li key={automation.id}>
                            <Link
                              href={`/workspace/${workspaceId}/automations/${automation.id}`}
                              className="group relative flex items-start gap-4 overflow-hidden rounded-xl border border-border bg-surface py-4 pl-5 pr-4 shadow-panel transition duration-150 hover:border-accent/40 hover:bg-accent-soft/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                            >
                              <span aria-hidden className={`absolute inset-y-0 left-0 w-1 ${automation.enabled ? 'bg-accent' : 'bg-border-strong'}`} />
                              <div className="min-w-0 flex-1">
                                <p className="text-[15px] font-medium leading-5 text-foreground [overflow-wrap:anywhere]">{automation.name}</p>
                                <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                  <span>When</span>
                                  <span className="rounded-md bg-subtle px-1.5 py-0.5 text-foreground/80 ring-1 ring-inset ring-border">{triggerLabel(automation.triggerType)}</span>
                                  <span>then</span>
                                  <span className="rounded-md bg-subtle px-1.5 py-0.5 text-foreground/80 ring-1 ring-inset ring-border">{actionLabel(automation.actionType)}</span>
                                </p>
                              </div>
                              <StatusDot tone={automation.enabled ? 'success' : 'neutral'} className="mt-0.5 shrink-0">
                                {automation.enabled ? 'Enabled' : 'Disabled'}
                              </StatusDot>
                              <ChevronRightIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" />
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
              </div>
            )}
          </section>

          {canManage && (
            <Card className="p-4">
              <SectionHeader title="New automation" description="Pick a trigger and what BRAYN does when it fires." />
              <div className="mt-4">
                <CreateAutomationForm workspaceId={workspaceId} />
              </div>
            </Card>
          )}
        </div>
      </PageBody>
    </main>
  );
}
