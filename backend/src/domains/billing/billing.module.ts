import { Module } from '@nestjs/common';
import { LoggingModule } from '../../common/logging/logging.module';
import { WorkspaceModule } from '../workspace/workspace.module';
import { BillingAdminController } from './billing-admin.controller';
import { BillingAdminGuard } from './billing-admin.guard';
import { BillingWebhookController } from './billing-webhook.controller';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { EntitlementService } from './entitlement.service';
import { RazorpayClient } from './razorpay.client';

/** Owns: plans, subscriptions, entitlements, usage limits, billing provider integration (Razorpay, Test Mode only). */
@Module({
  imports: [WorkspaceModule, LoggingModule],
  controllers: [BillingController, BillingWebhookController, BillingAdminController],
  providers: [BillingService, EntitlementService, RazorpayClient, BillingAdminGuard],
  exports: [EntitlementService],
})
export class BillingModule {}
