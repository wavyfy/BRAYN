import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConflictError } from '../../../../common/errors/app-error';
import { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import type { Env } from '../../../../config/env.schema';
import { IntegrationService } from '../../integration.service';
import { ShopifyAdapter } from './shopify.adapter';

export type PixelFailureReason = 'missing_scope' | 'not_deployed' | 'shopify_error';

export interface ShopifyPixelState {
  /** The deployment has pixel provisioning switched on (SHOPIFY_WEB_PIXEL_ENABLED). */
  enabled: boolean;
  /** `pixel`: events come from the app pixel and the manual snippet is paused. `legacy`: the manual snippet, if any. */
  mode: 'legacy' | 'pixel';
  status: 'none' | 'active' | 'failed';
  failureReason: PixelFailureReason | null;
}

const PIXEL_KEYS = ['trackingMode', 'pixelToken', 'pixelId', 'pixelStatus', 'pixelError', 'pixelProvisionedAt'] as const;

/**
 * Provisions the BRAYN web pixel on a Shopify shop (the one-app tracking path that replaces pasting a script), and
 * keeps its state in the workspace's `website_tracking` credentials (no new table).
 *
 * Security model:
 * - The pixel runs in a browser sandbox, so nothing in its settings is secret. `pixelToken` is a random, per-workspace,
 *   ingest-only credential: it can write anonymous page/product/cart/checkout events to ONE workspace through the pixel
 *   endpoint, can never carry an identity_signal, and is rotated or revoked here (deactivate, uninstall).
 * - Consent is Shopify's: the extension declares analytics purposes, so Shopify runs it only for visitors who allowed
 *   them where consent is required.
 *
 * Existing merchants are never switched automatically: a workspace that already has a manual snippet (a write key)
 * stays on `legacy` until the merchant explicitly activates the pixel, and only a *successful* activation pauses the
 * snippet. A failed provisioning changes nothing about how the workspace is tracked.
 */
@Injectable()
export class ShopifyPixelService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly integrationService: IntegrationService,
    private readonly shopifyAdapter: ShopifyAdapter,
    private readonly logger: StructuredLoggerService,
  ) {}

  isEnabled(): boolean {
    return this.config.get('SHOPIFY_WEB_PIXEL_ENABLED', { infer: true }) === 'true';
  }

  async getState(workspaceId: string): Promise<ShopifyPixelState> {
    const credentials = (await this.integrationService.getCredentials(workspaceId, 'website_tracking')) ?? {};
    return {
      enabled: this.isEnabled(),
      mode: credentials.trackingMode === 'pixel' ? 'pixel' : 'legacy',
      status: credentials.pixelStatus === 'active' ? 'active' : credentials.pixelStatus === 'failed' ? 'failed' : 'none',
      failureReason: (credentials.pixelError as PixelFailureReason | undefined) ?? null,
    };
  }

  /**
   * Merchant-initiated (or first-install) activation. Idempotent: repeating it re-sends the same settings to the same
   * pixel. Returns the resulting state; a Shopify failure is recorded as `failed` and never thrown.
   */
  async activate(workspaceId: string): Promise<ShopifyPixelState> {
    if (!this.isEnabled()) throw new ConflictError('The Shopify pixel is not enabled on this deployment.');
    const shopify = await this.integrationService.getCredentials(workspaceId, 'shopify');
    if (!shopify?.accessToken || !shopify.shopDomain) throw new ConflictError('Connect your Shopify store first.');

    await this.ensureWebsiteTrackingConnected(workspaceId);
    const existing = (await this.integrationService.getCredentials(workspaceId, 'website_tracking')) ?? {};
    const pixelToken = existing.pixelToken || randomBytes(24).toString('base64url');

    try {
      const { id } = await this.shopifyAdapter.upsertWebPixel(
        shopify,
        { apiBase: this.config.get('BACKEND_URL', { infer: true }), workspaceId, pixelToken },
        existing.pixelId || undefined,
      );
      await this.write(workspaceId, {
        ...existing,
        trackingMode: 'pixel',
        pixelToken,
        pixelId: id,
        pixelStatus: 'active',
        pixelProvisionedAt: new Date().toISOString(),
        pixelError: undefined,
      });
      this.logger.event('log', 'Shopify web pixel provisioned', 'ShopifyPixel', { workspaceId });
    } catch (error) {
      const reason = classify(error);
      // Only the failure is recorded: mode/token are untouched, so a merchant on the manual snippet keeps tracking.
      await this.write(workspaceId, { ...existing, pixelStatus: 'failed', pixelError: reason });
      this.logger.event('warn', 'Shopify web pixel provisioning failed', 'ShopifyPixel', { workspaceId, reason });
    }
    return this.getState(workspaceId);
  }

  /** First install only: never throws, never touches a workspace that already has a manual snippet or a pixel. */
  async autoProvisionAfterInstall(workspaceId: string): Promise<void> {
    if (!this.isEnabled()) return;
    try {
      const existing = (await this.integrationService.getCredentials(workspaceId, 'website_tracking')) ?? {};
      if (existing.writeKey || existing.pixelToken) return;
      await this.activate(workspaceId);
    } catch (error) {
      this.logger.event('warn', 'Shopify web pixel auto-provisioning skipped', 'ShopifyPixel', { workspaceId, reason: classify(error) });
    }
  }

  /** Merchant turns the pixel off: removes it from the shop (best effort) and revokes the token; the snippet resumes. */
  async deactivate(workspaceId: string): Promise<ShopifyPixelState> {
    const existing = (await this.integrationService.getCredentials(workspaceId, 'website_tracking')) ?? {};
    if (existing.pixelId) {
      const shopify = await this.integrationService.getCredentials(workspaceId, 'shopify');
      if (shopify?.accessToken && shopify.shopDomain) {
        await this.shopifyAdapter.deleteWebPixel(shopify, existing.pixelId).catch((error) => {
          this.logger.event('warn', 'Shopify web pixel removal failed; token revoked anyway', 'ShopifyPixel', { workspaceId, reason: classify(error) });
        });
      }
    }
    await this.revokeForWorkspace(workspaceId);
    return this.getState(workspaceId);
  }

  /**
   * Revokes the pixel token and resets the pixel state without calling Shopify (uninstall: the app's token is already
   * revoked and Shopify removes the app's pixel itself). Everything else in the credentials is kept.
   */
  async revokeForWorkspace(workspaceId: string): Promise<void> {
    const existing = await this.integrationService.getCredentials(workspaceId, 'website_tracking');
    if (!existing || !PIXEL_KEYS.some((key) => existing[key] !== undefined)) return;
    await this.write(workspaceId, existing, true);
  }

  private async ensureWebsiteTrackingConnected(workspaceId: string): Promise<void> {
    const rows = await this.integrationService.listByWorkspace(workspaceId);
    const current = rows.find((row) => row.provider === 'website_tracking');
    if (!current || current.status === 'disconnected') {
      await this.integrationService.connect(workspaceId, 'website_tracking');
    }
  }

  /** Replaces the credentials; `clearPixel` drops every pixel key, otherwise undefined values are dropped. */
  private async write(workspaceId: string, next: Record<string, string | undefined>, clearPixel = false): Promise<void> {
    const entries = Object.entries(next).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !(clearPixel && (PIXEL_KEYS as readonly string[]).includes(entry[0])),
    );
    await this.integrationService.setCredentials(workspaceId, 'website_tracking', Object.fromEntries(entries));
  }
}

/** Codes per Shopify's ErrorsWebPixelUserErrorCode: NO_EXTENSION / INVALID_SETTINGS(_DEFINITION) / INVALID_RUNTIME_CONTEXT mean the deployed extension is absent or out of date. */
function classify(error: unknown): PixelFailureReason {
  const message = error instanceof Error ? error.message : '';
  if (/access denied|scope/i.test(message)) return 'missing_scope';
  if (/web_pixel:(INVALID|NO_EXTENSION|NOT_FOUND|BLANK)|no extension|not found/i.test(message)) return 'not_deployed';
  return 'shopify_error';
}
