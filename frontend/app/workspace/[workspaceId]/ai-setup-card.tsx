'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { LinkButton } from '@/components/ui/link-button';
import type { AiProviderStatus } from '@/lib/ai-provider';

const skipKey = (workspaceId: string) => `brayn:ai-setup-skipped:${workspaceId}`;

/**
 * Onboarding step: add the workspace's own OpenAI key (BYOK). Skippable — "Skip for now" is remembered in this browser
 * only, and AI features stay off until a key works. A rejected key is never skippable: it is shown until fixed.
 */
export function AiSetupCard({ workspaceId, status, canManage }: { workspaceId: string; status: AiProviderStatus; canManage: boolean }) {
  const invalid = status.status === 'invalid';
  // Hidden until hydrated so a skipped card does not flash on load.
  const [skipped, setSkipped] = useState<boolean | null>(null);
  useEffect(() => setSkipped(window.localStorage.getItem(skipKey(workspaceId)) === '1'), [workspaceId]);

  if (status.status === 'active' || skipped === null || (skipped && !invalid)) return null;

  return (
    <Card className="px-5 py-4" aria-labelledby="ai-setup-title">
      <h2 id="ai-setup-title" className="text-[14px] font-semibold text-foreground">
        {invalid ? 'Your OpenAI key needs attention' : 'Turn on AI with your OpenAI key'}
      </h2>
      <p className="mt-1 text-[13px] leading-5 text-muted-foreground">
        {invalid
          ? 'OpenAI rejected this workspace’s key, so Ask BRAYN, customer summaries and AI agents are paused.'
          : 'Ask BRAYN, customer summaries and AI agents run on this workspace’s own OpenAI API key, billed to your OpenAI account. Until a key is added, AI features stay off.'}
        {!canManage && ' Ask a workspace owner or admin to add it in Settings.'}
      </p>
      {canManage && (
        <div className="mt-3 flex flex-wrap gap-2">
          <LinkButton href={`/workspace/${workspaceId}/settings#ai-provider`} size="sm">
            {invalid ? 'Replace key' : 'Set up AI'}
          </LinkButton>
          {!invalid && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                window.localStorage.setItem(skipKey(workspaceId), '1');
                setSkipped(true);
              }}
            >
              Skip for now
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}
