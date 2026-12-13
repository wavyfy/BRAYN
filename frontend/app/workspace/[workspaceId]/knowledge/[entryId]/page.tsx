import { apiFetch, ApiError } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { StatusBadge } from '@/components/ui/status-badge';
import { SectionHeader } from '@/components/ui/section';
import { formatDateTime } from '@/lib/format';
import { EditEntryForm } from './edit-entry-form';

type Entry = { id: string; type: 'knowledge' | 'policy'; title: string; content: string; version: number };
type HistoryEntry = { version: number; title: string; content: string; changedAt: string };
type WorkspaceSummary = { id: string; name: string; role: string };

/** Doc19 Phase 10 — versioning verification: editing shows the resulting version history. */
export default async function KnowledgeEntryPage({ params }: { params: Promise<{ workspaceId: string; entryId: string }> }) {
  const { workspaceId, entryId } = await params;
  const base = `/api/v1/workspaces/${workspaceId}/knowledge/${entryId}`;

  let entry: Entry, history: HistoryEntry[], memberships: WorkspaceSummary[];
  try {
    [entry, history, memberships] = await Promise.all([
      apiFetch(base),
      apiFetch(`${base}/history`),
      apiFetch('/api/v1/users/me/workspaces'),
    ]);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${workspaceId}/knowledge`} backLabel="Back to Knowledge" />;
    }
    throw error;
  }

  const role = memberships.find((m) => m.id === workspaceId)?.role;
  const canManage = role === 'owner' || role === 'admin';

  return (
    <main>
      <PageHeader
        title={entry.title}
        backHref={`/workspace/${workspaceId}/knowledge`}
        backLabel="Knowledge & Policies"
        description={
          <span className="inline-flex items-center gap-2">
            <StatusBadge tone={entry.type === 'policy' ? 'warning' : 'info'} className="capitalize">
              {entry.type}
            </StatusBadge>
            <span className="tabular-nums">Version {entry.version}</span>
          </span>
        }
      />

      <PageBody>
        <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
          {canManage ? (
            <Card className="p-5">
              <SectionHeader title="Edit" />
              <div className="mt-4">
                <EditEntryForm workspaceId={workspaceId} entryId={entryId} currentTitle={entry.title} currentContent={entry.content} />
              </div>
            </Card>
          ) : (
            <article className="rounded-2xl border border-border bg-surface px-6 py-6 shadow-panel sm:px-8">
              <SectionHeader title="Content" />
              <p className="mt-4 max-w-[68ch] whitespace-pre-wrap text-[15px] leading-7 text-foreground">{entry.content}</p>
            </article>
          )}

          <section>
            <SectionHeader title="Version history" count={history.length} />
            <ol className="mt-4">
              {history.map((h, index) => (
                <li key={h.version} className="relative flex gap-3 pb-4 text-[13px] last:pb-0">
                  {index < history.length - 1 && <span aria-hidden className="absolute bottom-0 left-[4px] top-3 w-px bg-border" />}
                  <span aria-hidden className={`relative mt-1.5 h-[9px] w-[9px] shrink-0 rounded-full ring-4 ring-background ${index === 0 ? 'bg-accent' : 'bg-border-strong'}`} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-3">
                      <span className="font-medium tabular-nums text-foreground">v{h.version}</span>
                      <span className="text-xs text-muted-foreground">{formatDateTime(h.changedAt)}</span>
                    </div>
                    <p className="mt-0.5 truncate text-muted-foreground">{h.title}</p>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </div>
      </PageBody>
    </main>
  );
}
