import { Controller, Get, UseGuards } from '@nestjs/common';
import { RequireWorkspaceRole } from '../workspace/require-workspace-role.decorator';
import { WorkspaceMembershipGuard } from '../workspace/workspace-membership.guard';

export type BillingSummary = { state: 'not_configured' };

/** Billing details are owner-only. Every future billing route belongs here, under the same class-level boundary. */
@Controller('workspaces/:workspaceId/billing')
@UseGuards(WorkspaceMembershipGuard)
@RequireWorkspaceRole('owner')
export class BillingController {
  @Get()
  get(): BillingSummary {
    return { state: 'not_configured' };
  }
}
