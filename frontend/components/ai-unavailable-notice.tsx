import Link from 'next/link';
import type { AiProviderStatus } from '@/lib/ai-provider';
import { AiProviderSettings } from '@/app/workspace/[workspaceId]/settings/ai-provider-settings';

/**
 * Shown in place of an AI feature while the workspace has no working AI key (BYOK: no platform fallback). Owners and
 * admins (`canManage`) get the key form right here, so they can turn AI on without leaving the page; everyone else is
 * told who can.
 */
export function AiUnavailableNotice({
  workspaceId,
  status,
  compact = false,
  canManage = false,
}: {
  workspaceId: string;
  status: AiProviderStatus | null;
  compact?: boolean;
  canManage?: boolean;
}) {
  const title = status === null ? 'AI status could not be loaded' : status.status === 'invalid' ? 'AI key needs attention' : 'AI is not set up for this workspace';
  const message =
    status === null
      ? 'Try again in a moment.'
      : status.status === 'invalid'
        ? 'OpenAI rejected this workspace’s API key, so AI features are paused.'
        : 'BRAYN uses your own OpenAI API key. AI features stay off until an owner or admin adds one.';
  return (
    <div role="status" className={`rounded-xl border border-border bg-surface shadow-panel ${compact ? 'px-4 py-3' : 'p-5'}`}>
      <p className="text-[14px] font-medium text-foreground">{title}</p>
      <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{message}</p>
      {status !== null && canManage && (
        <div id="ai-provider" className="mt-4 scroll-mt-4">
          <AiProviderSettings workspaceId={workspaceId} status={status} canManage />
        </div>
      )}
      {status !== null && !canManage && (
        <Link
          href={`/workspace/${workspaceId}/settings#ai-provider`}
          className="mt-2 inline-flex min-h-8 items-center text-[13px] font-medium text-foreground underline underline-offset-2 hover:text-accent max-md:min-h-11"
        >
          Open AI provider settings
        </Link>
      )}
    </div>
  );
}
