import Link from 'next/link';
import { PageBody, PageHeader } from '@/components/ui/page-header';
import { apiFetch, ApiError } from '@/lib/api';
import { WorkspaceAnalystForm, type KnowledgeCounts } from './workspace-analyst-form';
import { AiUnavailableNotice } from '@/components/ai-unavailable-notice';
import { isAiAvailable } from '@/lib/ai-provider';
import { loadAiProviderStatus } from '@/lib/ai-provider-status';

type Entry = { type: 'knowledge' | 'policy'; title: string };

/** Questions about the merchant's own entries; capped so the chips stay a short, scannable row. */
function suggestionsFrom(entries: Entry[]): string[] | undefined {
  if (entries.length === 0) return undefined;
  const policies = entries.filter((entry) => entry.type === 'policy');
  const picked = [
    ...policies.slice(0, 2).map((entry) => `What does our “${entry.title}” policy say?`),
    ...entries.filter((entry) => entry.type === 'knowledge').slice(0, 1).map((entry) => `Summarise what we know about “${entry.title}”.`),
  ];
  return [...picked, 'Summarise the policies BRAYN knows about.'].slice(0, 4);
}

/** Workspace-level entry to the Merchant Business Analyst. Open to every role, like the backend endpoint (Doc28 matrix). */
export default async function AnalystPage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;

  // Real entry titles and counts make the suggestions and the "drawing on" line honest; if the list can't be read, fall back to generic prompts.
  let entries: Entry[] | null = null;
  const aiStatusPromise = loadAiProviderStatus(workspaceId);
  try {
    entries = await apiFetch(`/api/v1/workspaces/${workspaceId}/knowledge`);
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
  }
  // BYOK: no workspace key, no AI — the form is replaced by setup guidance rather than failing on submit.
  const aiStatus = await aiStatusPromise;
  // Owners and admins get the key form inline when AI is off; the backend enforces the role regardless.
  const memberships = await apiFetch('/api/v1/users/me/workspaces').catch((error: unknown): null => {
    if (error instanceof ApiError) return null;
    throw error;
  });
  const role = Array.isArray(memberships) ? (memberships as Array<{ id: string; role: string }>).find((m) => m.id === workspaceId)?.role : undefined;
  const canManageAi = role === 'owner' || role === 'admin';
  const counts: KnowledgeCounts | null = entries
    ? { knowledge: entries.filter((e) => e.type === 'knowledge').length, policies: entries.filter((e) => e.type === 'policy').length }
    : null;

  return (
    <main>
      <PageHeader title="Ask BRAYN" description="Merchant Business Analyst — ask questions answered from your Knowledge & Policies." />
      <PageBody>
        <div className="mx-auto max-w-3xl">
          {isAiAvailable(aiStatus) ? (
            <WorkspaceAnalystForm workspaceId={workspaceId} suggestions={entries ? suggestionsFrom(entries) : undefined} counts={counts} />
          ) : (
            <AiUnavailableNotice workspaceId={workspaceId} status={aiStatus} canManage={canManageAi} />
          )}
          <p className="mt-4 text-center text-xs text-muted-foreground">
            Answers draw on your{' '}
            <Link
              href={`/workspace/${workspaceId}/knowledge`}
              className="underline underline-offset-2 hover:text-foreground"
            >
              Knowledge &amp; Policies
            </Link>
            . This conversation is kept only in this tab. For questions about one customer, open that customer and use Ask BRAYN there (owners and admins).
          </p>
        </div>
      </PageBody>
    </main>
  );
}
