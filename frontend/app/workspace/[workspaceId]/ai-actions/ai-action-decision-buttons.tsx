'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { approveAiActionRequest, denyAiActionRequest } from '@/app/actions';
import { Button } from '@/components/ui/button';
import { CheckIcon, CloseIcon } from '@/components/ui/icons';
import { useConfirm } from '@/components/ui/dialog';
import { ErrorText } from '@/components/ui/alert';

/**
 * Doc19 Phase 14 Approval-Grant Workflow — the smallest real UI for a
 * `pending` request (doc24 AI Action UX: "Approval Required? Yes -> Approve").
 * Only rendered by the page for `approvalState === 'pending'` rows; the
 * backend re-checks owner/admin (doc28) regardless, this is UX only.
 */
export const DEFAULT_APPROVE_CONFIRMATION = 'Approve this action? It will execute immediately.';

export function AiActionDecisionButtons({
  workspaceId,
  requestId,
  confirmMessage = DEFAULT_APPROVE_CONFIRMATION,
}: {
  workspaceId: string;
  requestId: string;
  /** Action-specific approval wording, supplied by the page; defaults to the generic message. */
  confirmMessage?: string;
}) {
  const [pending, setPending] = useState<'approve' | 'deny' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const { confirm, dialog } = useConfirm();

  async function decide(decision: 'approve' | 'deny') {
    setError(null);
    try {
      if (decision === 'approve') {
        // Stay enabled while the dialog is open: a disabled trigger cannot take focus back when the dialog closes.
        if (!(await confirm({ title: 'Approve this action?', message: confirmMessage, confirmLabel: 'Approve' }))) return;
        setPending('approve');
        await approveAiActionRequest(workspaceId, requestId);
      } else {
        setPending('deny');
        await denyAiActionRequest(workspaceId, requestId);
      }
      router.refresh();
    } catch {
      setError(`Could not ${decision} right now. Please try again.`);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="mt-2 flex flex-col items-start gap-1">
      <div className="flex gap-2">
        <Button size="sm" variant="primary" disabled={pending !== null} loading={pending === 'approve'} onClick={() => decide('approve')}>
          {pending !== 'approve' && <CheckIcon />}
          {pending === 'approve' ? 'Approving…' : 'Approve'}
        </Button>
        <Button size="sm" variant="danger" disabled={pending !== null} loading={pending === 'deny'} onClick={() => decide('deny')}>
          {pending !== 'deny' && <CloseIcon />}
          {pending === 'deny' ? 'Denying…' : 'Deny'}
        </Button>
      </div>
      {error && <ErrorText>{error}</ErrorText>}
    {dialog}
    </div>
  );
}
