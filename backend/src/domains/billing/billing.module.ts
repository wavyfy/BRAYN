import { Module } from '@nestjs/common';
import { WorkspaceModule } from '../workspace/workspace.module';
import { BillingController } from './billing.controller';
import { EntitlementService } from './entitlement.service';

/**
 * Owns: plans, subscriptions, entitlements, usage limits, billing provider integration. So far only the owner-only
 * boundary and the entitlement seam exist: no plan, price, provider or table.
 */
@Module({
  imports: [WorkspaceModule],
  controllers: [BillingController],
  providers: [EntitlementService],
  exports: [EntitlementService],
})
export class BillingModule {}
