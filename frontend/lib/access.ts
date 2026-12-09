/**
 * Which pages the backend lets a role open, used only to hide links that would end in 403. Mirrors the controller
 * guards (not doc28's wider matrix); the backend stays the enforcement point. An unknown role gets nothing.
 */
const CUSTOMER_ROLES = ['owner', 'admin'];
const AUTOMATION_ROLES = ['owner', 'admin', 'marketing', 'analyst'];

export const canViewCustomers = (role: string | undefined) => CUSTOMER_ROLES.includes(role ?? '');
export const canViewAutomations = (role: string | undefined) => AUTOMATION_ROLES.includes(role ?? '');

export type MemberAccess = { changeRole: boolean; remove: boolean; makeOwner: boolean; assignableRoles: readonly string[] };

const NO_MEMBER_ACCESS: MemberAccess = { changeRole: false, remove: false, makeOwner: false, assignableRoles: [] };

/**
 * Which membership actions to offer on a member row, mirroring WorkspaceMembershipService (doc 28): only an owner or
 * admin manages members; only an owner may grant, change or remove ownership; the last owner can't be changed or
 * removed (ownership moves by transfer). Hides actions that would end in 401/409; the backend remains the enforcer.
 */
export function memberAccess({
  callerRole,
  targetRole,
  isSelf,
  ownerCount,
  roles,
}: {
  callerRole: string | undefined;
  targetRole: string;
  isSelf: boolean;
  ownerCount: number;
  roles: readonly string[];
}): MemberAccess {
  const callerIsOwner = callerRole === 'owner';
  if (!callerIsOwner && callerRole !== 'admin') return NO_MEMBER_ACCESS;

  if (targetRole === 'owner') {
    if (!callerIsOwner || ownerCount <= 1) return NO_MEMBER_ACCESS;
    return { changeRole: true, remove: true, makeOwner: false, assignableRoles: roles };
  }
  return {
    changeRole: true,
    remove: true,
    makeOwner: callerIsOwner && !isSelf,
    assignableRoles: callerIsOwner ? roles : roles.filter((role) => role !== 'owner'),
  };
}
