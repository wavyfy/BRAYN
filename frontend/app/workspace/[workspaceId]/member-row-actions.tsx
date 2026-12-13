'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { removeMember, transferOwnership, updateMemberRole } from '../../actions';
import { workspaceRoles } from './roles';
import { memberAccess } from '@/lib/access';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import { ErrorText } from '@/components/ui/alert';

/**
 * Role, removal and ownership-transfer controls for one member row. Offers only what the caller's role and the
 * backend's rules allow (see `memberAccess`); the backend still enforces every one of them. Nothing renders when
 * there is nothing to offer, so a read-only row is just text.
 */
export function MemberRowActions({
  workspaceId,
  userId,
  role,
  callerRole,
  ownerCount,
  isSelf,
  memberLabel,
}: {
  workspaceId: string;
  userId: string;
  role: string;
  callerRole: string | undefined;
  ownerCount: number;
  isSelf: boolean;
  /** Human label for this member in control names and dialogs (never exposes more than the row already shows). */
  memberLabel: string;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();
  const { confirm, dialog } = useConfirm();
  const access = memberAccess({
    callerRole,
    targetRole: role,
    isSelf,
    ownerCount,
    roles: workspaceRoles,
  });

  async function run(action: () => Promise<unknown>, failureMessage: string) {
    setPending(true);
    setError(null);
    try {
      await action();
      router.refresh();
    } catch {
      setError(failureMessage);
    } finally {
      setPending(false);
    }
  }

  async function changeRole(next: string) {
    // Ownership changes are the sensitive ones; every other role switch is reversible in one click.
    if (
      (next === 'owner' || role === 'owner') &&
      !(await confirm({
        title: next === 'owner' ? 'Grant the owner role?' : 'Remove the owner role?',
        message: `Change ${memberLabel} from ${role} to ${next}?`,
        confirmLabel: 'Change role',
        tone: 'danger',
      }))
    ) {
      return;
    }
    await run(
      () => updateMemberRole(workspaceId, userId, next),
      'Could not change this member’s role.',
    );
  }

  if (!access.changeRole && !access.remove && !access.makeOwner) return null;

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2">
      {access.changeRole && (
        <Select
          aria-label={`Role for ${memberLabel}`}
          value={role}
          disabled={pending}
          onChange={(e) => void changeRole(e.target.value)}
          className="h-8 text-xs"
        >
          {access.assignableRoles.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </Select>
      )}
      {access.remove && (
        <Button
          type="button"
          variant="danger"
          size="sm"
          disabled={pending}
          aria-label={`Remove ${memberLabel}`}
          onClick={async () => {
            if (
              await confirm({
                title: 'Remove this member?',
                message: `Remove ${memberLabel} from the workspace?`,
                confirmLabel: 'Remove member',
                tone: 'danger',
              })
            ) {
              run(() => removeMember(workspaceId, userId), 'Could not remove this member.');
            }
          }}
        >
          Remove
        </Button>
      )}
      {access.makeOwner && (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={pending}
          aria-label={`Make ${memberLabel} the owner`}
          onClick={async () => {
            if (
              await confirm({
                title: 'Transfer ownership?',
                message: `Transfer workspace ownership to ${memberLabel}? You will become an admin.`,
                confirmLabel: 'Transfer ownership',
                tone: 'danger',
              })
            ) {
              run(() => transferOwnership(workspaceId, userId), 'Could not transfer ownership.');
            }
          }}
        >
          Make owner
        </Button>
      )}
      {error && <ErrorText className="basis-full">{error}</ErrorText>}
      {dialog}
    </div>
  );
}
