import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../../../../database/database.service';
import { ProviderError, UnauthenticatedError, ValidationError } from '../../../../common/errors/app-error';
import { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import { IntegrationService } from '../../integration.service';
import { ShopifyPixelService } from './shopify-pixel.service';
import {
  isJsonObject,
  SHOPIFY_APP_UNINSTALLED_TOPIC,
  SHOPIFY_DOMAIN_PATTERN,
  shopifyNumericId,
  verifyShopifyHmac,
} from './shopify.adapter';
import type { Env } from '../../../../config/env.schema';

export interface ShopifyUninstallResult {
  disconnected: number;
}

/**
 * Handles Shopify's `app/uninstalled` webhook: the merchant removed the
 * app, so Shopify has revoked BRAYN's access token for that shop. Every
 * BRAYN integration connected to that shop is disconnected via the normal
 * `IntegrationService.disconnect()` — credentials cleared, status
 * `disconnected` (which WebhookIngestService and sync already refuse), and
 * all historical merchant data kept. Nothing else is touched: the workspace's other integrations, including its own
 * `website_tracking` credentials (independent of the Shopify installation), and retained former holders of the shop
 * stay as they are (deletion is shop/redact's job, which
 * Shopify sends separately after its own retention window).
 *
 * App-level like ShopifyComplianceService (one route for every shop, signed
 * with SHOPIFY_APP_CLIENT_SECRET, resolved by the payload's shop id) rather than the
 * per-workspace webhook pipeline: that pipeline rejects deliveries for a
 * disconnected integration, so a retried uninstall would loop on a 409.
 * Synchronous and idempotent — an already-disconnected or unknown shop is a
 * successful no-op, so a redelivery is harmless; a failure throws (non-2xx)
 * so Shopify retries.
 */
@Injectable()
export class ShopifyUninstallService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly database: DatabaseService,
    private readonly integrationService: IntegrationService,
    private readonly logger: StructuredLoggerService,
    private readonly shopifyPixel: ShopifyPixelService,
  ) {}

  async handle(rawBody: string, headers: Record<string, string>): Promise<ShopifyUninstallResult> {
    const clientSecret = this.config.get('SHOPIFY_APP_CLIENT_SECRET', { infer: true });
    if (!clientSecret) {
      throw new ProviderError('Shopify app webhooks are not configured.');
    }
    if (!verifyShopifyHmac(rawBody, headers, clientSecret)) {
      throw new UnauthenticatedError('Webhook signature verification failed.');
    }
    if (headers['x-shopify-topic'] !== SHOPIFY_APP_UNINSTALLED_TOPIC) {
      throw new ValidationError('This endpoint only accepts app/uninstalled.');
    }
    // The payload is the Shop resource. Nothing touches the database before it yields a numeric shop id.
    const shopId = this.payloadShopId(rawBody);
    if (!shopId) {
      this.logger.event('warn', 'Shopify app/uninstalled rejected: body has no numeric shop id', 'ShopifyUninstallService', {});
      throw new ValidationError('The app/uninstalled body must be a shop with a numeric id.');
    }

    const shopDomain = headers['x-shopify-shop-domain'];
    if (!shopDomain || !SHOPIFY_DOMAIN_PATTERN.test(shopDomain)) {
      throw new ValidationError('Missing or invalid X-Shopify-Shop-Domain.');
    }

    // Connections are selected by the payload's shop id against the stored one. Resolution reads rows by id or domain,
    // so both of its lists are filtered here; the others are only reported when nothing was disconnected.
    const { holders, conflicts } = await this.integrationService.resolveShopHolders(shopDomain, shopId);
    const rows = [...holders, ...conflicts];
    const matching = rows.filter((row) => row.shopifyShopId === shopId);
    let disconnected = 0;
    for (const integration of matching) {
      // A row that is already disconnected is a retained former holder (or a redelivery): its data and its workspace's
      // other integrations are never touched. Only the live connection this installation owned is disconnected.
      if (integration.status === 'disconnected') continue;
      // The pixel token dies with the installation that owns it, and only that: revoked BEFORE the disconnect so a
      // failure leaves the row live and Shopify's retry repeats both steps (revocation is idempotent). The workspace's
      // own website-tracking connection, snippet settings and imported events stay, as in the #65 uninstall contract.
      await this.shopifyPixel.revokeForWorkspace(integration.workspaceId);
      if (await this.integrationService.disconnect(integration.workspaceId, 'shopify', shopId)) disconnected++;
    }

    if (disconnected > 0) {
      this.logger.event('log', 'Shopify app/uninstalled processed', 'ShopifyUninstallService', {
        shopDomain,
        matched: matching.length,
        disconnected,
      });
    } else {
      const unmatched = rows.filter((row) => row.shopifyShopId !== shopId && row.status !== 'disconnected');
      this.logger.event('error', 'Shopify app/uninstalled disconnected nothing', 'ShopifyUninstallService', {
        matched: matching.length,
        disconnected,
        unmatched: unmatched.length,
        connectionIds: [...matching, ...unmatched].map((row) => row.id),
      });
    }

    return { disconnected };
  }

  private payloadShopId(rawBody: string): string | undefined {
    try {
      const body: unknown = JSON.parse(rawBody);
      return isJsonObject(body) ? shopifyNumericId(body.id) : undefined;
    } catch {
      return undefined;
    }
  }
}
