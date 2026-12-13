import { apiFetch, ApiError } from '@/lib/api';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { StatusBadge, StatusDot, type BadgeTone } from '@/components/ui/status-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { SectionHeader } from '@/components/ui/section';
import { formatDateTime } from '@/lib/format';
import { ToggleAutomationButton } from './toggle-automation-button';
import { RetryRunButton } from './retry-run-button';
import { actionLabel, triggerLabel } from '../labels';

type Automation = {
  id: string;
  name: string;
  triggerType: string;
  actionType: string;
  enabled: boolean;
  conditions: { priorityIn?: string[]; typeIn?: string[] } | null;
};
type AutomationRun = {
  id: string;
  status: 'skipped' | 'succeeded' | 'failed';
  reason: string | null;
  result: { recommendationsCount?: number; notificationId?: string } | null;
  retryOfRunId: string | null;
  /** Server-computed: a failed run of a retry-safe action that may still be retried. */
  retryable: boolean;
  createdAt: string;
};
type WorkspaceSummary = { id: string; name: string; role: string };

const runTone: Record<AutomationRun['status'], BadgeTone> = {
  succeeded: 'success',
  skipped: 'neutral',
  failed: 'danger',
};

const runDot: Record<AutomationRun['status'], string> = {
  succeeded: 'bg-success',
  skipped: 'bg-muted-foreground/60',
  failed: 'bg-danger',
};

function Step({ n, label, children }: { n: number; label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 flex-1 px-5 py-4">
      <p className="flex items-center gap-2 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">
        <span aria-hidden className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-subtle text-[11px] tabular-nums ring-1 ring-inset ring-border">
          {n}
        </span>
        {label}
      </p>
      <div className="mt-2 text-[14px] font-medium leading-5 text-foreground">{children}</div>
    </div>
  );
}

/** Doc19 Phase 15 UI — execution history, "from trigger to completed action." */
export default async function AutomationDetailPage({ params }: { params: Promise<{ workspaceId: string; automationId: string }> }) {
  const { workspaceId, automationId } = await params;
  const base = `/api/v1/workspaces/${workspaceId}/automations/${automationId}`;

  let automation: Automation, runs: AutomationRun[], memberships: WorkspaceSummary[];
  try {
    [automation, runs, memberships] = await Promise.all([
      apiFetch(base),
      apiFetch(`${base}/runs`),
      apiFetch('/api/v1/users/me/workspaces'),
    ]);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${workspaceId}/automations`} backLabel="Back to Automations" />;
    }
    throw error;
  }

  const role = memberships.find((m) => m.id === workspaceId)?.role;
  const canManage = role === 'owner' || role === 'admin' || role === 'marketing';
  const priorityIn = automation.conditions?.priorityIn ?? [];
  const typeIn = automation.conditions?.typeIn ?? [];
  const hasConditions = automation.triggerType !== 'checkout.abandoned' && (priorityIn.length > 0 || typeIn.length > 0);

  return (
    <main>
      <PageHeader
        title={automation.name}
        backHref={`/workspace/${workspaceId}/automations`}
        backLabel="Automations"
        description={
          <StatusDot tone={automation.enabled ? 'success' : 'neutral'}>{automation.enabled ? 'Enabled' : 'Disabled'}</StatusDot>
        }
        actions={canManage && <ToggleAutomationButton workspaceId={workspaceId} automationId={automationId} enabled={automation.enabled} />}
      />

      <PageBody className="space-y-8">
        <div className="flex flex-col divide-y divide-border overflow-hidden rounded-2xl border border-border bg-surface shadow-panel md:flex-row md:divide-x md:divide-y-0">
          <Step n={1} label="When">{triggerLabel(automation.triggerType)}</Step>
          <Step n={2} label="Only if">
            {hasConditions ? (
              <span className="capitalize">
                {priorityIn.length > 0 && `Priority: ${priorityIn.join(', ')}`}
                {priorityIn.length > 0 && typeIn.length > 0 && ' · '}
                {typeIn.length > 0 && `Type: ${typeIn.join(', ').replace(/_/g, ' ')}`}
              </span>
            ) : (
              <span className="font-normal text-muted-foreground">No conditions — every event</span>
            )}
          </Step>
          <Step n={3} label="Then">{actionLabel(automation.actionType)}</Step>
        </div>

        <section>
          <SectionHeader
            title="Run history"
            count={
              runs.length > 0
                ? `${runs.length} · ${runs.filter((run) => run.status === 'succeeded').length} succeeded · ${runs.filter((run) => run.status === 'failed').length} failed`
                : undefined
            }
          />
          {runs.length === 0 ? (
            <div className="mt-3 overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
              <EmptyState message="No runs yet. Runs appear here each time the trigger fires." className="py-10" />
            </div>
          ) : (
            <ol className="mt-4">
              {runs.map((run, index) => (
                <li key={run.id} className="relative flex gap-4 pb-5 last:pb-0">
                  {/* The rail runs through every dot but the last, so the runs read as one sequence. */}
                  {index < runs.length - 1 && <span aria-hidden className="absolute bottom-0 left-[5px] top-4 w-px bg-border" />}
                  <span aria-hidden className={`relative mt-1.5 h-[11px] w-[11px] shrink-0 rounded-full ring-4 ring-background ${runDot[run.status]}`} />
                  <div className="min-w-0 flex-1 rounded-xl border border-border bg-surface px-4 py-3 shadow-panel">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <StatusBadge tone={runTone[run.status]} className="capitalize">
                        {run.status}
                      </StatusBadge>
                      <span className="text-xs tabular-nums text-muted-foreground">{formatDateTime(run.createdAt)}</span>
                      {canManage && run.retryable && (
                        <span className="ml-auto">
                          <RetryRunButton workspaceId={workspaceId} automationId={automation.id} runId={run.id} />
                        </span>
                      )}
                    </div>
                    <p className="mt-2 text-[13px] leading-5 text-foreground/80 [overflow-wrap:anywhere]">
                      {run.reason && <span>{run.reason}</span>}
                      {run.result?.recommendationsCount !== undefined && <span>{run.result.recommendationsCount} recommendation(s) generated</span>}
                      {run.result?.notificationId !== undefined && <span>Internal notification created</span>}
                      {run.retryOfRunId && <span className="ml-2 text-xs text-muted-foreground">Retry attempt</span>}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </section>
      </PageBody>
    </main>
  );
}
