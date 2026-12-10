import { randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ConflictError, NotFoundError } from '../../../../common/errors/app-error';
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

    // Phase 1 (row lock, no network): stage the token. It is unusable until trackingMode flips to 'pixel' in phase 3.
    const candidate = randomBytes(24).toString('base64url');
    let pixelToken = candidate;
    let existingPixelId: string | undefined;
    await this.integrationService.updateWebsiteTrackingCredentials(workspaceId, (current) => {
      pixelToken = current.pixelToken || candidate;
      existingPixelId = current.pixelId || undefined;
      return current.pixelToken ? null : { ...current, pixelToken };
    });

    // Phase 2 (no lock held): the Shopify call.
    let result: { id: string } | null = null;
    let failure: PixelFailureReason | null = null;
    try {
      result = await this.shopifyAdapter.upsertWebPixel(
        shopify,
        { apiBase: this.config.get('BACKEND_URL', { infer: true }), workspaceId, pixelToken },
        existingPixelId,
      );
    } catch (error) {
      failure = classify(error);
    }

    // Phase 3 (row lock): commit only if the staged token is still the workspace's token. A revoke, uninstall or
    // rotation that ran meanwhile wins: its state is never overwritten and a revoked token never comes back.
    let superseded = false;
    await this.integrationService.updateWebsiteTrackingCredentials(workspaceId, (current) => {
      if (current.pixelToken !== pixelToken) {
        superseded = true;
        return null;
      }
      if (result) {
        const next: Record<string, string> = { ...current, trackingMode: 'pixel', pixelId: result.id, pixelStatus: 'active', pixelProvisionedAt: new Date().toISOString() };
        delete next.pixelError;
        return next;
      }
      // Failure: record it only. Mode is untouched, and a token that was only staged is dropped so a retry starts clean.
      const next: Record<string, string> = { ...current, pixelStatus: 'failed', pixelError: failure ?? 'shopify_error' };
      if (current.trackingMode !== 'pixel') delete next.pixelToken;
      return next;
    });

    if (superseded) {
      // Revoked while provisioning: remove the pixel we just created so it is not left orphaned on the shop.
      if (result) await this.shopifyAdapter.deleteWebPixel(shopify, result.id).catch(() => undefined);
      this.logger.event('warn', 'Shopify web pixel activation superseded by a revoke', 'ShopifyPixel', { workspaceId });
    } else if (result) {
      this.logger.event('log', 'Shopify web pixel provisioned', 'ShopifyPixel', { workspaceId });
    } else {
      this.logger.event('warn', 'Shopify web pixel provisioning failed', 'ShopifyPixel', { workspaceId, reason: failure });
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

  /**
   * Merchant turns the pixel off: the token is revoked FIRST (atomically, so ingest stops at once), then the pixel is
   * removed from the shop (best effort; a failure leaves a harmless orphan that no longer has a valid token).
   */
  async deactivate(workspaceId: string): Promise<ShopifyPixelState> {
    const pixelId = await this.revokeForWorkspace(workspaceId);
    if (pixelId) {
      const shopify = await this.integrationService.getCredentials(workspaceId, 'shopify');
      if (shopify?.accessToken && shopify.shopDomain) {
        await this.shopifyAdapter.deleteWebPixel(shopify, pixelId).catch((error) => {
          this.logger.event('warn', 'Shopify web pixel removal failed; token revoked anyway', 'ShopifyPixel', { workspaceId, reason: classify(error) });
        });
      }
    }
    return this.getState(workspaceId);
  }

  /**
   * Revokes the pixel token and resets the pixel state without calling Shopify (uninstall: the app's token is already
   * revoked and Shopify removes the app's pixel itself). Everything else in the credentials is kept. Returns the id of
   * the pixel that was registered, if any. Atomic under the credential row lock.
   */
  async revokeForWorkspace(workspaceId: string): Promise<string | undefined> {
    let pixelId: string | undefined;
    try {
      await this.integrationService.updateWebsiteTrackingCredentials(workspaceId, (current) => {
        if (!PIXEL_KEYS.some((key) => current[key] !== undefined)) return null;
        pixelId = current.pixelId || undefined;
        return Object.fromEntries(Object.entries(current).filter(([key]) => !(PIXEL_KEYS as readonly string[]).includes(key)));
      });
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    return pixelId;
  }

  private async ensureWebsiteTrackingConnected(workspaceId: string): Promise<void> {
    const rows = await this.integrationService.listByWorkspace(workspaceId);
    const current = rows.find((row) => row.provider === 'website_tracking');
    if (!current || current.status === 'disconnected') {
      await this.integrationService.connect(workspaceId, 'website_tracking');
    }
  }
}

/** Codes per Shopify's ErrorsWebPixelUserErrorCode: NO_EXTENSION / INVALID_SETTINGS(_DEFINITION) / INVALID_RUNTIME_CONTEXT mean the deployed extension is absent or out of date. */
function classify(error: unknown): PixelFailureReason {
  const message = error instanceof Error ? error.message : '';
  if (/access denied|scope/i.test(message)) return 'missing_scope';
  if (/web_pixel:(INVALID|NO_EXTENSION|NOT_FOUND|BLANK)|no extension|not found/i.test(message)) return 'not_deployed';
  return 'shopify_error';
}
