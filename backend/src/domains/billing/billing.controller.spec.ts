import type { ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { describe, expect, it } from 'vitest';
import { RequestContext } from '../../common/logging/request-context';
import type { UserService } from '../workspace/user.service';
import type { WorkspaceMembershipService } from '../workspace/workspace-membership.service';
import { WorkspaceMembershipGuard } from '../workspace/workspace-membership.guard';
import { BillingController } from './billing.controller';

/** The real guard reading the real decorator metadata off the controller, so dropping either one fails here. */
function access(role: string | null) {
  const guard = new WorkspaceMembershipGuard(
    new Reflector(),
    { findOrCreateByClerkId: async () => ({ id: 'user_1' }) } as unknown as UserService,
    { findMembership: async () => (role ? { role } : null) } as unknown as WorkspaceMembershipService,
  );
  const context = {
    switchToHttp: () => ({ getRequest: () => ({ params: { workspaceId: 'ws_1' } }) }),
    getHandler: () => BillingController.prototype.get,
    getClass: () => BillingController,
  } as unknown as ExecutionContext;
  return RequestContext.run({ correlationId: 'c1', userId: 'clerk_1' }, () => guard.canActivate(context));
}

describe('BillingController authorization', () => {
  it('is behind the workspace membership guard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, BillingController)).toContain(WorkspaceMembershipGuard);
  });

  it('lets the owner in', async () => {
    await expect(access('owner')).resolves.toBe(true);
    expect(new BillingController().get()).toEqual({ state: 'not_configured' });
  });

  it.each(['admin', 'marketing', 'support', 'analyst', null])('refuses %s', async (role) => {
    await expect(access(role)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
