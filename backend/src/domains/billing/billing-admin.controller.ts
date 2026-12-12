import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/api/zod-validation.pipe';
import { Public } from '../../common/auth/public.decorator';
import { BillingAdminGuard } from './billing-admin.guard';
import { BillingService } from './billing.service';
import { TIERS } from './catalog';

const couponSchema = z.strictObject({
  tier: z.enum(TIERS),
  workspaceIds: z.array(z.uuid()).min(1).max(20),
  maxRedemptions: z.number().int().min(1).max(20),
  redeemByDays: z.number().int().min(1).max(90),
  accessDays: z.number().int().min(1).max(366),
});

@Controller('internal/billing')
@Public()
@UseGuards(BillingAdminGuard)
export class BillingAdminController {
  constructor(private readonly billing: BillingService) {}

  @Post('coupons')
  create(@Body(new ZodValidationPipe(couponSchema)) body: z.infer<typeof couponSchema>) {
    return this.billing.createCoupon(body);
  }

  @Post('coupons/:couponId/revoke')
  @HttpCode(200)
  revoke(@Param('couponId', ParseUUIDPipe) couponId: string) {
    return this.billing.revokeCoupon(couponId);
  }

  @Post('reconcile')
  @HttpCode(200)
  reconcile() {
    return this.billing.reconcileAll();
  }
}
