import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { ZodValidationPipe } from '../../common/api/zod-validation.pipe';
import { RequestContext } from '../../common/logging/request-context';
import { UnauthenticatedError } from '../../common/errors/app-error';
import { WorkspaceMembershipService } from './workspace-membership.service';
import { WorkspaceMembershipGuard } from './workspace-membership.guard';
import { RequireWorkspaceRole } from './require-workspace-role.decorator';
import { addMemberSchema, type AddMemberInput } from './dto/add-member.schema';
import { updateMemberRoleSchema, type UpdateMemberRoleInput } from './dto/update-member-role.schema';

/**
 * Protected by the global AuthGuard by default (Step 6) — no @Public().
 * Tenant-isolated and role-gated via WorkspaceMembershipGuard (doc 28 —
 * Tenant Isolation, Permission Enforcement, Phase 1 Permission Matrix):
 * the caller must already be a member of the target workspace to see its
 * membership, and must be an owner/admin member to change it.
 * `workspaceId` is client-supplied (URL param) so it is never trusted as
 * authorization on its own.
 */
@Controller('workspaces/:workspaceId/members')
@UseGuards(WorkspaceMembershipGuard)
export class WorkspaceMembershipController {
  constructor(private readonly membershipService: WorkspaceMembershipService) {}

  @Post()
  @RequireWorkspaceRole('owner', 'admin')
  async addMember(
    @Param('workspaceId') workspaceId: string,
    @Body(new ZodValidationPipe(addMemberSchema))
    body: AddMemberInput,
  ) {
    return this.membershipService.addMember(workspaceId, this.actorUserId(), body.userId, body.role);
  }

  @Get()
  async list(@Param('workspaceId') workspaceId: string) {
    return this.membershipService.listByWorkspace(workspaceId);
  }

  @Patch(':userId')
  @RequireWorkspaceRole('owner', 'admin')
  async updateRole(
    @Param('workspaceId') workspaceId: string,
    @Param('userId') userId: string,
    @Body(new ZodValidationPipe(updateMemberRoleSchema))
    body: UpdateMemberRoleInput,
  ) {
    return this.membershipService.updateRole(workspaceId, this.actorUserId(), userId, body.role);
  }

  @Delete(':userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequireWorkspaceRole('owner', 'admin')
  async removeMember(@Param('workspaceId') workspaceId: string, @Param('userId') userId: string) {
    await this.membershipService.removeMember(workspaceId, this.actorUserId(), userId);
  }

  /** Doc 28 "Permission Changes" — the only way to remove/demote the last owner. */
  @Post(':userId/ownership-transfer')
  @RequireWorkspaceRole('owner')
  async transferOwnership(@Param('workspaceId') workspaceId: string, @Param('userId') userId: string) {
    return this.membershipService.transferOwnership(workspaceId, this.actorUserId(), userId);
  }

  /** The internal user id WorkspaceMembershipGuard resolved for this request. Fails closed if it is missing. */
  private actorUserId(): string {
    const actorUserId = RequestContext.get()?.actorUserId;
    if (!actorUserId) {
      throw new UnauthenticatedError('A bearer token is required.');
    }
    return actorUserId;
  }
}
