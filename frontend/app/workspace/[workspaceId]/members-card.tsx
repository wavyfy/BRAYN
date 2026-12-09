import { Card } from '@/components/ui/card';
import { RoleBadge } from '@/components/ui/badge';
import { formatDate } from '@/lib/format';
import { AddMemberForm } from './add-member-form';
import { MemberRowActions } from './member-row-actions';
import { workspaceRoles } from './roles';

export type Membership = { id: string; userId: string; role: string; createdAt?: string };

const roleOrder: Record<string, number> = Object.fromEntries(
  workspaceRoles.map((role, index) => [role, index]),
);

/** The members endpoint returns the internal user id and role only — no name or email — so the id is the identity shown. */
export const shortId = (userId: string) => userId.slice(0, 8);

/** Members of the workspace, owners first. Everyone in the workspace may read the list; management follows `callerRole`. */
export function MembersCard({
  workspaceId,
  members,
  currentUserId,
  callerRole,
}: {
  workspaceId: string;
  members: Membership[];
  currentUserId: string;
  callerRole: string | undefined;
}) {
  const canManage = callerRole === 'owner' || callerRole === 'admin';
  const ownerCount = members.filter((member) => member.role === 'owner').length;
  const sorted = [...members].sort((a, b) => (roleOrder[a.role] ?? 99) - (roleOrder[b.role] ?? 99));

  return (
    <Card>
      <div className="flex items-center justify-between border-b border-border px-4 py-3">
        <h2 className="text-sm font-semibold text-foreground">Members</h2>
        <span className="text-[13px] tabular-nums text-muted-foreground">{members.length}</span>
      </div>
      <ul className="divide-y divide-border">
        {sorted.map((member) => {
          const isSelf = member.userId === currentUserId;
          const label = isSelf ? 'yourself' : `member ${shortId(member.userId)}`;
          return (
            <li
              key={member.id}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-mono text-xs text-foreground/80" title={member.userId}>
                  {shortId(member.userId)}
                </span>
                {isSelf && <span className="text-xs font-medium text-foreground">You</span>}
                <RoleBadge role={member.role} />
                {member.createdAt && (
                  <span className="text-xs text-muted-foreground">
                    Joined {formatDate(member.createdAt)}
                  </span>
                )}
              </div>
              <MemberRowActions
                workspaceId={workspaceId}
                userId={member.userId}
                role={member.role}
                callerRole={callerRole}
                ownerCount={ownerCount}
                isSelf={isSelf}
                memberLabel={label}
              />
            </li>
          );
        })}
      </ul>
      {canManage && (
        <div className="border-t border-border bg-subtle/50 px-4 py-4">
          <AddMemberForm workspaceId={workspaceId} callerRole={callerRole} />
        </div>
      )}
    </Card>
  );
}
