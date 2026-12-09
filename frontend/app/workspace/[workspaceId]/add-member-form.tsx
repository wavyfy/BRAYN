'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { addMember } from '../../actions';
import { workspaceRoles } from './roles';
import { Button } from '@/components/ui/button';
import { PlusIcon } from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select } from '@/components/ui/select';
import { ErrorText } from '@/components/ui/alert';

/** Only an owner may grant the owner role (backend `assertMayChangeOwnership`), so an admin is not offered it. */
export function AddMemberForm({
  workspaceId,
  callerRole,
}: {
  workspaceId: string;
  callerRole: string | undefined;
}) {
  const [userId, setUserId] = useState('');
  const [role, setRole] = useState<(typeof workspaceRoles)[number]>('support');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        setPending(true);
        setError(null);
        try {
          await addMember(workspaceId, userId, role);
          setUserId('');
          router.refresh();
        } catch {
          setError('Could not add this member. They may already belong to the workspace.');
        } finally {
          setPending(false);
        }
      }}
    >
      <div>
        <p className="text-sm font-medium text-foreground">Add member</p>
        <p className="mt-0.5 text-xs text-muted-foreground">
          Adds an existing BRAYN user by their user ID. Email invitations are not available yet.
        </p>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          <Label htmlFor="member-user-id">BRAYN user ID</Label>
          <Input
            id="member-user-id"
            type="text"
            value={userId}
            onChange={(e) => setUserId(e.target.value)}
            required
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="member-role">Role</Label>
          <Select
            id="member-role"
            value={role}
            onChange={(e) => setRole(e.target.value as (typeof workspaceRoles)[number])}
          >
            {workspaceRoles
              .filter((r) => r !== 'owner' || callerRole === 'owner')
              .map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
          </Select>
        </div>
        <Button type="submit" loading={pending}>
          {!pending && <PlusIcon />}
          {pending ? 'Adding…' : 'Add'}
        </Button>
      </div>
      {error && <ErrorText>{error}</ErrorText>}
    </form>
  );
}
