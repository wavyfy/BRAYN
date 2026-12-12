import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/api/zod-validation.pipe';
import { RequestContext } from '../../common/logging/request-context';
import { RequireWorkspaceRole } from '../workspace/require-workspace-role.decorator';
import { WorkspaceMembershipGuard } from '../workspace/workspace-membership.guard';
import { BillingService } from './billing.service';
import { INTERVALS, TIERS } from './catalog';

const checkoutSchema = z.strictObject({ tier: z.enum(TIERS), interval: z.enum(INTERVALS) });
const redeemSchema = z.strictObject({ code: z.string().trim().min(16).max(64) });

/** Set by the guard from the authenticated caller and the checked route, never from the request body. */
const caller = () => {
  const context = RequestContext.get()!;
  // Lower case: the database matches a uuid in any case, the coupon list compares text.
  return { workspaceId: context.workspaceId!.toLowerCase(), actor: context.actorUserId! };
};

/** Billing is owner-only. Every workspace billing route belongs here, under the same class-level boundary. */
@Controller('workspaces/:workspaceId/billing')
@UseGuards(WorkspaceMembershipGuard)
@RequireWorkspaceRole('owner')
export class BillingController {
  constructor(private readonly billing: BillingService) {}

  @Get()
  get() {
    return this.billing.view(caller().workspaceId);
  }

  @Post('checkout')
  checkout(@Body(new ZodValidationPipe(checkoutSchema)) body: z.infer<typeof checkoutSchema>) {
    const { workspaceId, actor } = caller();
    return this.billing.exclusive(workspaceId, () => this.billing.checkout(workspaceId, actor, body.tier, body.interval));
  }

  @Post('cancel')
  @HttpCode(204)
  cancel() {
    const { workspaceId, actor } = caller();
    return this.billing.exclusive(workspaceId, () => this.billing.cancel(workspaceId, actor));
  }

  @Post('sync')
  @HttpCode(204)
  sync() {
    const { workspaceId, actor } = caller();
    return this.billing.exclusive(workspaceId, () => this.billing.sync(workspaceId, actor));
  }

  @Post('redeem')
  @HttpCode(204)
  redeem(@Body(new ZodValidationPipe(redeemSchema)) body: z.infer<typeof redeemSchema>) {
    const { workspaceId, actor } = caller();
    return this.billing.exclusive(workspaceId, () => this.billing.redeem(workspaceId, actor, body.code));
  }
}
