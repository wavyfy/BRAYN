import Link from 'next/link';
import { apiFetch, ApiError } from '@/lib/api';
import { Card } from '@/components/ui/card';
import { KnowledgeIcon } from '@/components/ui/icons';
import { ApiErrorState } from '@/components/api-error-state';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { StatusBadge, type BadgeTone } from '@/components/ui/status-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { SectionHeader } from '@/components/ui/section';
import { formatDateTime, formatRelative } from '@/lib/format';
import { CreateEntryForm } from './create-entry-form';
import { KnowledgeDocumentList, UploadDocumentForm } from './knowledge-documents';
import type { KnowledgeDocument } from '@/app/actions';
import { ErrorText } from '@/components/ui/alert';
import { knowledgeUploadUiEnabled } from '@/lib/knowledge-upload-ui';

type Entry = { id: string; type: 'knowledge' | 'policy'; title: string; content: string; version: number; updatedAt: string };
type WorkspaceSummary = { id: string; name: string; role: string };

const typeTone: Record<Entry['type'], BadgeTone> = {
  knowledge: 'info',
  policy: 'warning',
};

/** Doc19 Phase 10 — "Merchant can add business knowledge/policies and see them available to BRAYN." */
export default async function KnowledgePage(props: {
  params: Promise<{ workspaceId: string }>;
  searchParams: Promise<{ type?: string }>;
}) {
  const [{ workspaceId }, searchParams] = await Promise.all([props.params, props.searchParams]);
  // The list endpoint supports `?type=knowledge|policy`; anything else means "all".
  const type = searchParams.type === 'knowledge' || searchParams.type === 'policy' ? searchParams.type : undefined;

  let entries: Entry[], memberships: WorkspaceSummary[], documents: KnowledgeDocument[] | null;
  const uploads = knowledgeUploadUiEnabled();
  try {
    [entries, memberships, documents] = await Promise.all([
      apiFetch(`/api/v1/workspaces/${workspaceId}/knowledge${type ? `?type=${type}` : ''}`),
      apiFetch('/api/v1/users/me/workspaces'),
      // A failing document list must not take the entries (and their create/edit) down with it.
      uploads
        ? apiFetch(`/api/v1/workspaces/${workspaceId}/knowledge-documents`).catch((error: unknown): null => {
            if (error instanceof ApiError) return null;
            throw error;
          })
        : null,
    ]);
  } catch (error) {
    if (error instanceof ApiError) {
      return <ApiErrorState status={error.status} message={error.message} backHref={`/workspace/${workspaceId}`} backLabel="Back to Workspace" />;
    }
    throw error;
  }

  const role = memberships.find((m) => m.id === workspaceId)?.role;
  const canManage = role === 'owner' || role === 'admin';
  const policies = entries.filter((entry) => entry.type === 'policy').length;

  return (
    <main>
      <PageHeader title="Knowledge & Policies" description="Merchant Knowledge & Policy Store — what BRAYN's analyst knows about how your business works." />

      <PageBody>
        <div className={canManage ? 'grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_400px] [&>:last-child]:xl:sticky [&>:last-child]:xl:top-4' : ''}>
          <section>
            <SectionHeader
              title="Entries"
              count={entries.length > 0 ? (type ? `${entries.length} ${type === 'policy' ? (entries.length === 1 ? 'policy' : 'policies') : 'knowledge'}` : `${entries.length - policies} knowledge · ${policies} polic${policies === 1 ? 'y' : 'ies'}`) : undefined}
            />
            <nav aria-label="Filter entries by type" className="mt-3 inline-flex rounded-xl bg-subtle p-1 ring-1 ring-inset ring-border">
              {([[undefined, 'All'], ['knowledge', 'Knowledge'], ['policy', 'Policies']] as const).map(([value, label]) => (
                <Link
                  key={label}
                  href={value ? `?type=${value}` : '?'}
                  aria-current={type === value ? 'page' : undefined}
                  className={`inline-flex min-h-8 items-center rounded-lg px-3.5 text-[13px] transition duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus max-md:min-h-11 ${type === value ? 'bg-accent-soft font-medium text-foreground ring-1 ring-inset ring-accent/40' : 'text-muted-foreground hover:bg-accent-soft/60 hover:text-foreground'}`}
                >
                  {label}
                </Link>
              ))}
            </nav>
            {entries.length === 0 ? (
              <div className="mt-4 overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
                <EmptyState
                  icon={<KnowledgeIcon />}
                  title="Nothing here yet"
                  message={`No ${type === 'policy' ? 'policy' : type === 'knowledge' ? 'knowledge' : 'knowledge or policy'} entries yet${canManage ? ' — add one to give BRAYN context about your business.' : '.'}`}
                />
              </div>
            ) : (
              <div className="mt-5 space-y-7">
                {/* Unfiltered, policies (rules BRAYN must respect) read before the background knowledge. */}
                {[
                  { label: 'Policies', items: entries.filter((entry) => entry.type === 'policy') },
                  { label: 'Knowledge', items: entries.filter((entry) => entry.type === 'knowledge') },
                ]
                  .filter((group) => group.items.length > 0)
                  .map((group) => (
                    <div key={group.label}>
                      {!type && policies > 0 && policies < entries.length && (
                        <h3 className="mb-2.5 text-[11px] font-medium uppercase tracking-[0.08em] text-muted-foreground">{group.label}</h3>
                      )}
                      <ul className="space-y-3">
                        {group.items.map((entry) => (
                          <li key={entry.id}>
                            <Link
                              href={`/workspace/${workspaceId}/knowledge/${entry.id}`}
                              className="group block rounded-xl border border-border bg-surface px-5 py-4 shadow-panel transition duration-150 hover:border-accent/40 hover:bg-accent-soft/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                            >
                              <div className="flex items-start justify-between gap-3">
                                <p className="min-w-0 font-display text-[18px] font-medium leading-6 text-foreground [overflow-wrap:anywhere]">{entry.title}</p>
                                <StatusBadge tone={typeTone[entry.type]} className="mt-0.5 shrink-0 capitalize">
                                  {entry.type}
                                </StatusBadge>
                              </div>
                              <p className="mt-1.5 line-clamp-2 text-[13px] leading-5 text-muted-foreground">{entry.content}</p>
                              <p className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
                                <span className="tabular-nums">v{entry.version}</span>
                                <span aria-hidden>·</span>
                                <span title={formatDateTime(entry.updatedAt)}>Updated {formatRelative(entry.updatedAt)}</span>
                              </p>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
              </div>
            )}

            {uploads && (
            <div className="mt-10">
              <SectionHeader
                title="Documents"
                count={documents && documents.length > 0 ? `${documents.length} ${documents.length === 1 ? 'file' : 'files'}` : undefined}
                description="Uploaded files BRAYN can search as background knowledge. Documents never act as policies."
              />
              {documents === null ? (
                <ErrorText className="mt-4">Documents could not be loaded. Reload the page to try again.</ErrorText>
              ) : documents.length === 0 ? (
                <div className="mt-4 overflow-hidden rounded-xl border border-border bg-surface shadow-panel">
                  <EmptyState
                    icon={<KnowledgeIcon />}
                    title="No documents yet"
                    message={canManage ? 'Upload a handbook, FAQ or terms document so Ask BRAYN can cite it.' : 'An owner or admin can upload documents for BRAYN to use.'}
                  />
                </div>
              ) : (
                <KnowledgeDocumentList workspaceId={workspaceId} documents={documents} canManage={canManage} />
              )}
            </div>
            )}
          </section>

          {canManage && (
            <div className="space-y-6">
              <Card className="p-4">
                <SectionHeader title="New entry" description="Knowledge describes your business; policies are rules BRAYN must respect." />
                <div className="mt-4">
                  <CreateEntryForm workspaceId={workspaceId} />
                </div>
              </Card>
              {uploads && (
              <Card className="p-4">
                <SectionHeader title="Upload document" description="BRAYN extracts the text and keeps it as searchable knowledge." />
                <div className="mt-4">
                  <UploadDocumentForm workspaceId={workspaceId} />
                </div>
              </Card>
              )}
            </div>
          )}
        </div>
      </PageBody>
    </main>
  );
}
