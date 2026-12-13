import { Module } from '@nestjs/common';
import { WorkspaceModule } from '../workspace/workspace.module';
import { IntegrationModule } from '../integration/integration.module';
import { IdentityResolutionModule } from '../identity-resolution/identity-resolution.module';
import { WebsiteEventController } from './website-event.controller';
import { WebsiteEventIngestService } from './website-event-ingest.service';
import { WebsiteTrackingKeyController } from './website-tracking-key.controller';
import { WebsiteTrackingPixelController } from './website-tracking-pixel.controller';
import { WebsiteTrackingKeyService } from './website-tracking-key.service';
import { RedisService } from '../../common/rate-limit/redis.service';
import { CommerceModule } from '../commerce/commerce.module';

/**
 * Website Behaviour domain (doc06 Integration Sources — "Website
 * Tracking"; doc22 — "Website Behaviour"). Part 1: schema + event
 * intake. Part 2: the storefront capture mechanism (`frontend/public/
 * tracking.js`) and its write-key authenticity check. Part 3: anonymous
 * → known identity linking — see `WebsiteEventIngestService`/
 * `IdentityResolutionService.resolveWebsiteVisitor()`'s doc comments for
 * what is deliberately still not built.
 *
 * Imports WorkspaceModule for WorkspaceMembershipGuard (the write-key
 * endpoint is authenticated, unlike the public event-intake endpoint),
 * IntegrationModule for IntegrationService's credential storage, and
 * IdentityResolutionModule for the identity-signal hand-off — same reuse
 * pattern as DashboardModule/IntegrationController.
 */
@Module({
  imports: [WorkspaceModule, IntegrationModule, IdentityResolutionModule, CommerceModule],
  controllers: [WebsiteEventController, WebsiteTrackingKeyController, WebsiteTrackingPixelController],
  // RedisService is a root-module provider (not exported by any module); its client is lazy and stateless, so a second instance here is harmless.
  providers: [WebsiteEventIngestService, WebsiteTrackingKeyService, RedisService],
})
export class WebsiteTrackingModule {}
