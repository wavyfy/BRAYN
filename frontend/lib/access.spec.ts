import { describe, expect, it } from 'vitest';
import { canViewAutomations, canViewCustomers, memberAccess } from './access';

describe('route access used to hide links', () => {
  it.each([
    ['owner', true, true],
    ['admin', true, true],
    ['marketing', false, true],
    ['analyst', false, true],
    ['support', false, false],
    ['unknown', false, false],
    [undefined, false, false],
  ])('%s: customers %s, automations %s', (role, customers, automations) => {
    expect(canViewCustomers(role)).toBe(customers);
    expect(canViewAutomations(role)).toBe(automations);
  });
});

describe('memberAccess (mirrors the backend membership rules)', () => {
  const roles = ['owner', 'admin', 'marketing', 'support', 'analyst'];
  const access = (callerRole: string | undefined, targetRole: string, extra: { isSelf?: boolean; ownerCount?: number } = {}) =>
    memberAccess({ callerRole, targetRole, isSelf: false, ownerCount: 1, roles, ...extra });

  it('offers nothing to roles that cannot manage members', () => {
    for (const caller of ['marketing', 'support', 'analyst', 'nope', undefined]) {
      expect(access(caller, 'support')).toEqual({ changeRole: false, remove: false, makeOwner: false, assignableRoles: [] });
    }
  });

  it('lets an admin manage non-owners but never grant or touch ownership', () => {
    const result = access('admin', 'support');
    expect(result).toMatchObject({ changeRole: true, remove: true, makeOwner: false });
    expect(result.assignableRoles).not.toContain('owner');
    expect(access('admin', 'owner', { ownerCount: 2 })).toMatchObject({ changeRole: false, remove: false, makeOwner: false });
  });

  it('lets an owner manage anyone, offering ownership transfer for other members only', () => {
    expect(access('owner', 'support')).toMatchObject({ changeRole: true, remove: true, makeOwner: true });
    expect(access('owner', 'support').assignableRoles).toContain('owner');
    expect(access('owner', 'support', { isSelf: true }).makeOwner).toBe(false);
  });

  it('protects the last owner and allows changing an owner only when another owner exists', () => {
    expect(access('owner', 'owner', { isSelf: true, ownerCount: 1 })).toMatchObject({ changeRole: false, remove: false });
    expect(access('owner', 'owner', { ownerCount: 2 })).toMatchObject({ changeRole: true, remove: true, makeOwner: false });
  });
});
