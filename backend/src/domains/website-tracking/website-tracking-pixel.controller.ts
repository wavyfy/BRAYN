import { Controller, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { WorkspaceMembershipGuard } from '../workspace/workspace-membership.guard';
import { RequireWorkspaceRole } from '../workspace/require-workspace-role.decorator';
import { IntegrationService } from '../integration/integration.service';
import { ShopifyPixelService } from '../integration/providers/shopify/shopify-pixel.service';
import { WebsiteTrackingKeyService } from './website-tracking-key.service';

/**
 * Guided activation of the Shopify app pixel (the one-app replacement for pasting the tracking script). Owner/admin
 * only, like the rest of website-tracking settings. Nothing here changes how an existing merchant is tracked until
 * `activate` succeeds — that is the explicit, merchant-initiated switch.
 */
@Controller('workspaces/:workspaceId/website-tracking/pixel')
@UseGuards(WorkspaceMembershipGuard)
@RequireWorkspaceRole('owner', 'admin')
export class WebsiteTrackingPixelController {
  constructor(
    private readonly pixel: ShopifyPixelService,
    private readonly integrationService: IntegrationService,
    private readonly keys: WebsiteTrackingKeyService,
  ) {}

  @Get()
  async status(@Param('workspaceId') workspaceId: string) {
    return this.describe(workspaceId);
  }

  @Post('activate')
  @HttpCode(HttpStatus.OK)
  async activate(@Param('workspaceId') workspaceId: string) {
    await this.pixel.activate(workspaceId);
    return this.describe(workspaceId);
  }

  @Post('deactivate')
  @HttpCode(HttpStatus.OK)
  async deactivate(@Param('workspaceId') workspaceId: string) {
    await this.pixel.deactivate(workspaceId);
    return this.describe(workspaceId);
  }

  /** Everything the Integrations page needs, truthfully: what is installed, what Shopify enforces, what is unverified. */
  private async describe(workspaceId: string) {
    const [state, settings, shopify] = await Promise.all([
      this.pixel.getState(workspaceId),
      this.keys.getSettings(workspaceId),
      this.integrationService.getCredentials(workspaceId, 'shopify'),
    ]);
    const shopDomain = shopify?.shopDomain ?? null;
    const shopHandle = shopDomain ? shopDomain.replace(/\.myshopify\.com$/i, '') : null;
    return {
      ...state,
      shopConnected: Boolean(shopify?.accessToken),
      shopDomain,
      // Admin deep link where the merchant sees which visitors Shopify lets the pixel track (customer privacy settings).
      privacySettingsUrl: shopHandle ? `https://admin.shopify.com/store/${shopHandle}/settings/privacy` : null,
      customerEventsUrl: shopHandle ? `https://admin.shopify.com/store/${shopHandle}/settings/customer_events` : null,
      // A manual snippet exists (a write key was issued): activating the pixel pauses it, so it can be removed.
      legacySnippet: { writeKeyConfigured: settings.writeKeyConfigured, lastEventAt: settings.lastEventAt },
    };
  }
}
