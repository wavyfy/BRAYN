import { Table, TableBody, TableHead, Th } from '@/components/ui/table';
import { apiFetch, ApiError } from '@/lib/api';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { SectionHeader } from '@/components/ui/section';
import { EmptyState } from '@/components/ui/empty-state';
import { formatDateTime } from '@/lib/format';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import { AiActionDecisionButtons } from './ai-action-decision-buttons';
import { ShieldIcon } from '@/components/ui/icons';

type AiActionRequest = {
  id: string;
  action: string;
  riskLevel: 'low' | 'medium' | 'high';
  permissionDecision: 'permitted' | 'denied' | null;
  approvalState: 'not_required' | 'pending' | 'approved' | 'denied';
  executionStatus: 'blocked_validation' | 'blocked_permission' | 'blocked_approval' | 'duplicate' | 'executed' | 'failed';
  failureReason: string | null;
  resultSummary?: { mode?: string } | null;
  createdAt: string;
};

const statusTone: Record<AiActionRequest['executionStatus'], BadgeTone> = {
  executed: 'success',
  failed: 'danger',
  blocked_permission: 'warning',
  blocked_approval: 'warning',
  blocked_validation: 'neutral',
  duplicate: 'neutral',
};

const riskTone: Record<AiActionRequest['riskLevel'], BadgeTone> = {
  low: 'neutral',
  medium: 'info',
  high: 'danger',
};

/** Action-specific approval confirmations; any other action keeps the generic "It will execute immediately." */
const APPROVE_CONFIRMATIONS: Record<string, string> = {
  // Phase 1: approval runs a simulation only (#8 Decision A).
  'order.refund_request':
    'Approve this refund request? This only records a simulated refund — no refund will be processed with the store.',
};

/** A simulated execution (e.g. Phase 1 `order.refund_request`) changed nothing at the store — never show it as a plain success. */
const isSimulated = (request: AiActionRequest) => request.executionStatus === 'executed' && request.resultSummary?.mode === 'simulated';

function outcomeTone(request: AiActionRequest): BadgeTone {
  if (request.approvalState === 'denied') return 'neutral';
  if (isSimulated(request)) return 'info';
  return statusTone[request.executionStatus];
}

function describeOutcome(request: AiActionRequest): string {
  if (request.approvalState === 'denied') return 'Denied';
  if (isSimulated(request)) return 'Approved — simulated, not processed with the store';
  switch (request.executionStatus) {
    case 'executed':
      return 'Executed';
    case 'failed':
      return 'Execution failed';
    case 'blocked_permission':
      return 'Blocked — permission denied';
    case 'blocked_approval':
      return 'Blocked — approval required';
    case 'blocked_validation':
      return 'Blocked — invalid input';
    case 'duplicate':
      return 'Duplicate — already requested';
  }
}

/**
 * Doc19 Phase 14 Visible Result — "Merchant can clearly see when an AI
 * action: Can execute automatically / Requires approval / Is blocked."
 * A `pending` row additionally gets Approve/Deny (doc19 Phase 14
 * Approval-Grant Workflow; doc24 AI Action UX). No registered production
 * action currently sets `requiresApproval: true` (Phase 12 Step 7's two
 * actions are both low-risk), so this list/the Approve/Deny controls are
 * expected to read empty/unused until one exists — see this slice's
 * completion report.
 */
export default async function AiActionsPage({ params }: { params: Promise<{ workspaceId: string }> }) {
  const { workspaceId } = await params;

  let requests: AiActionRequest[];
  try {
    requests = await apiFetch(`/api/v1/workspaces/${workspaceId}/ai-actions`);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${workspaceId}`} backLabel="Back to Workspace" />;
    }
    throw error;
  }

  // Decisions waiting on a human come first; each group stays newest-first (the API order is not relied on).
  const ordered = [...requests].sort(
    (a, b) =>
      Number(b.approvalState === 'pending') - Number(a.approvalState === 'pending') || Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
  const pendingRequests = ordered.filter((request) => request.approvalState === 'pending');
  const history = ordered.filter((request) => request.approvalState !== 'pending');
  const pending = pendingRequests.length;
  const failed = requests.filter((request) => request.executionStatus === 'failed').length;
  const blocked = requests.filter((request) => request.executionStatus.startsWith('blocked_') && request.approvalState !== 'pending').length;

  return (
    <main>
      <PageHeader
        title="AI Actions"
       
        description="AI Action Control — every AI or tool-initiated action request, and how it was decided."
        actions={pending > 0 && <StatusBadge tone="warning">{pending} awaiting approval</StatusBadge>}
      />

      <PageBody className="space-y-8">
        {requests.length > 0 && (
          <p className="text-[13px] text-muted-foreground">
            {requests.length} {requests.length === 1 ? 'request' : 'requests'} · {pending} awaiting approval · {failed} failed · {blocked} blocked. Each decision is
            recorded with its risk and outcome.
          </p>
        )}

        {requests.length === 0 ? (
          <div className="overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
            <EmptyState icon={<ShieldIcon />} title="No AI actions yet" message="No AI actions have been requested yet. When BRAYN or a tool asks to take an action, it appears here with its risk, approval and outcome." />
          </div>
        ) : (
          <>
            {/* The inbox: what is waiting on a person comes first and carries its own decision buttons. */}
            <section>
              <SectionHeader className="border-l-4 border-accent pl-3" title="Awaiting your decision" count={pending > 0 ? pending : undefined} />
              {pending === 0 ? (
                <p className="mt-3 rounded-xl border border-dashed border-border-strong px-5 py-6 text-center text-[13px] text-muted-foreground">
                  Nothing is waiting for approval.
                </p>
              ) : (
                <ul className="mt-3 space-y-3">
                  {pendingRequests.map((request) => (
                    <li key={request.id} className="relative overflow-hidden rounded-xl border border-warning/30 bg-surface px-5 py-4 shadow-raised">
                      <span aria-hidden className="absolute inset-y-0 left-0 w-1 bg-warning" />
                      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                        <p className="min-w-0 font-display text-[19px] font-medium capitalize leading-6 text-foreground [overflow-wrap:anywhere]">{request.action.replace(/[._]/g, ' ')}</p>
                        <p className="text-xs tabular-nums text-muted-foreground">Requested {formatDateTime(request.createdAt)}</p>
                      </div>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <StatusBadge tone={riskTone[request.riskLevel]} className="capitalize">
                          {request.riskLevel} risk
                        </StatusBadge>
                        <StatusBadge tone={outcomeTone(request)}>{describeOutcome(request)}</StatusBadge>
                      </div>
                      {request.failureReason && <p className="mt-2 max-w-xl text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{request.failureReason}</p>}
                      <AiActionDecisionButtons workspaceId={workspaceId} requestId={request.id} confirmMessage={APPROVE_CONFIRMATIONS[request.action]} />
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {history.length > 0 && (
              <section>
                <SectionHeader className="border-l-4 border-accent pl-3" title="Decision history" count={history.length} />
                <div className="mt-3 overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
                  <Table>
                    <TableHead>
                      <tr>
                        <Th className="px-4 py-2 font-medium">Action</Th>
                        <Th className="px-4 py-2 font-medium">Outcome</Th>
                        <Th className="hidden px-4 py-2 text-right font-medium md:table-cell">Requested</Th>
                      </tr>
                    </TableHead>
                    <TableBody>
                      {history.map((request) => (
                        <tr key={request.id} className="align-top">
                          <td className="px-4 py-3">
                            <span className="font-medium capitalize text-foreground [overflow-wrap:anywhere]">{request.action.replace(/[._]/g, ' ')}</span>
                            {request.failureReason && <p className="mt-0.5 max-w-md text-muted-foreground [overflow-wrap:anywhere]">{request.failureReason}</p>}
                            <div className="mt-1.5">
                              <StatusBadge tone={riskTone[request.riskLevel]} className="capitalize">
                                {request.riskLevel} risk
                              </StatusBadge>
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <StatusBadge tone={outcomeTone(request)} className="whitespace-normal">{describeOutcome(request)}</StatusBadge>
                            {/* Below md the Requested column is hidden, so the time stays visible here. */}
                            <p className="mt-1 text-xs text-muted-foreground md:hidden">{formatDateTime(request.createdAt)}</p>
                          </td>
                          <td className="hidden whitespace-nowrap px-4 py-3 text-right text-muted-foreground md:table-cell">{formatDateTime(request.createdAt)}</td>
                        </tr>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </section>
            )}
          </>
        )}
      </PageBody>
    </main>
  );
}
