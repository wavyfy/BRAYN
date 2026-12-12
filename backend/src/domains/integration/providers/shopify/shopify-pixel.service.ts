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

/** How long one pixel lifecycle operation may hold the lease; an operation that dies is taken over after this. */
const PIXEL_OP_LEASE_MS = 60_000;
const newLease = (opId: string) => `${opId}.${Date.now() + PIXEL_OP_LEASE_MS}`;
const leaseOf = (value: string | undefined) => {
  if (!value) return null;
  const dot = value.lastIndexOf('.');
  return { opId: value.slice(0, dot), expiresAt: Number(value.slice(dot + 1)) };
};
const liveLease = (value: string | undefined) => {
  const lease = leaseOf(value);
  return lease && lease.expiresAt > Date.now() ? lease : null;
};

const PIXEL_KEYS = [
  'trackingMode',
  'pixelToken',
  'pixelId',
  'pixelStatus',
  'pixelError',
  'pixelProvisionedAt',
] as const;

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
    const credentials =
      (await this.integrationService.getCredentials(workspaceId, 'website_tracking')) ?? {};
    return {
      enabled: this.isEnabled(),
      mode: credentials.trackingMode === 'pixel' ? 'pixel' : 'legacy',
      status:
        credentials.pixelStatus === 'active'
          ? 'active'
          : credentials.pixelStatus === 'failed'
            ? 'failed'
            : 'none',
      failureReason: (credentials.pixelError as PixelFailureReason | undefined) ?? null,
    };
  }

  /**
   * Merchant-initiated (or first-install) activation. Idempotent: repeating it re-sends the same settings to the same
   * pixel. Returns the resulting state; a Shopify failure is recorded as `failed` and never thrown.
   */
  async activate(workspaceId: string): Promise<ShopifyPixelState> {
    if (!this.isEnabled())
      throw new ConflictError('The Shopify pixel is not enabled on this deployment.');
    const shopify = await this.integrationService.getCredentials(workspaceId, 'shopify');
    if (!shopify?.accessToken || !shopify.shopDomain)
      throw new ConflictError('Connect your Shopify store first.');

    await this.ensureWebsiteTrackingConnected(workspaceId, shopify);

    // Phase 1 (short row lock, no network): take the pixel lease and stage the token. The lease serializes every
    // operation that touches the shop's ONE pixel (activate / deactivate); the staged token is unusable until
    // trackingMode flips to 'pixel' in phase 3. A disconnected integration is refused by the update itself.
    const opId = randomBytes(9).toString('base64url');
    const candidate = randomBytes(24).toString('base64url');
    let pixelToken = candidate;
    let existingPixelId: string | undefined;
    await this.integrationService.updateWebsiteTrackingCredentials(workspaceId, (current) => {
      if (liveLease(current.pixelOp))
        throw new ConflictError(
          'Another pixel operation is running for this store. Try again in a minute.',
        );
      pixelToken = current.pixelToken || candidate;
      existingPixelId = current.pixelId || undefined;
      return { ...current, pixelToken, pixelOp: newLease(opId) };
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

    // Phase 3 (short row lock): commit only while we still own the lease AND the staged token is still the workspace's.
    // - lost: the lease expired and another operation took over (or the integration was disconnected). We cannot know
    //   what that operation made, so we change and delete nothing; a later activation re-asserts the settings.
    // - superseded: a revoke/uninstall removed our token. We still own the lease, so no other operation can be touching
    //   the pixel: it is ours to remove, and the lease is kept until it is gone.
    let outcome = 'committed' as 'committed' | 'failed' | 'superseded' | 'lost';
    try {
      await this.integrationService.updateWebsiteTrackingCredentials(
        workspaceId,
        (current) => {
          if (leaseOf(current.pixelOp)?.opId !== opId) {
            outcome = 'lost';
            return null;
          }
          if (current.pixelToken !== pixelToken) {
            outcome = 'superseded';
            return null; // lease stays ours until the cleanup below releases it
          }
          const next: Record<string, string> = { ...current };
          delete next.pixelOp;
          if (result) {
            Object.assign(next, {
              trackingMode: 'pixel',
              pixelId: result.id,
              pixelStatus: 'active',
              pixelProvisionedAt: new Date().toISOString(),
            });
            delete next.pixelError;
          } else {
            // Failure: record it only. Mode is untouched, and a token that was only staged is dropped so a retry starts clean.
            outcome = 'failed';
            Object.assign(next, { pixelStatus: 'failed', pixelError: failure ?? 'shopify_error' });
            if (current.trackingMode !== 'pixel') delete next.pixelToken;
          }
          return next;
        },
        { allowDisconnected: true },
      );
    } catch (error) {
      // The commit itself failed (database trouble): free the lease best-effort so a retry is not locked out until expiry.
      await this.releaseLease(workspaceId, opId).catch(() => undefined);
      throw error;
    }

    if (outcome === 'superseded') {
      if (result)
        await this.shopifyAdapter.deleteWebPixel(shopify, result.id).catch(() => undefined);
      await this.releaseLease(workspaceId, opId);
      this.logger.event(
        'warn',
        'Shopify web pixel activation superseded by a revoke',
        'ShopifyPixel',
        { workspaceId },
      );
    } else if (outcome === 'lost') {
      this.logger.event(
        'warn',
        'Shopify web pixel activation lost its lease; nothing changed',
        'ShopifyPixel',
        { workspaceId },
      );
    } else if (outcome === 'committed') {
      this.logger.event('log', 'Shopify web pixel provisioned', 'ShopifyPixel', { workspaceId });
    } else {
      this.logger.event('warn', 'Shopify web pixel provisioning failed', 'ShopifyPixel', {
        workspaceId,
        reason: failure,
      });
    }
    return this.getState(workspaceId);
  }

  /** First install only: never throws, never touches a workspace that already has a manual snippet or a pixel. */
  async autoProvisionAfterInstall(workspaceId: string): Promise<void> {
    if (!this.isEnabled()) return;
    try {
      // First install only: any website_tracking row, even turned off or disconnected, is a merchant choice that a
      // later re-authorisation must not override.
      const rows = await this.integrationService.listByWorkspace(workspaceId);
      if (rows.some((row) => row.provider === 'website_tracking')) return;
      await this.activate(workspaceId);
    } catch (error) {
      this.logger.event('warn', 'Shopify web pixel auto-provisioning skipped', 'ShopifyPixel', {
        workspaceId,
        reason: classify(error),
      });
    }
  }

  /**
   * Merchant turns the pixel off: the token is revoked FIRST (atomically, so ingest stops at once), then the pixel is
   * removed from the shop under the pixel lease. If another operation holds the lease (an activation in flight) the
   * removal is left to it: it finds its token gone and deletes its own pixel. A failed removal leaves a harmless
   * orphan (its token is revoked); the next activation adopts it.
   */
  async deactivate(workspaceId: string): Promise<ShopifyPixelState> {
    const { pixelId, opId } = await this.revoke(workspaceId, true);
    if (opId) {
      try {
        const shopify = await this.integrationService.getCredentials(workspaceId, 'shopify');
        if (pixelId && shopify?.accessToken && shopify.shopDomain) {
          await this.shopifyAdapter.deleteWebPixel(shopify, pixelId).catch((error) => {
            this.logger.event(
              'warn',
              'Shopify web pixel removal failed; token revoked anyway',
              'ShopifyPixel',
              { workspaceId, reason: classify(error) },
            );
          });
        }
      } finally {
        await this.releaseLease(workspaceId, opId);
      }
    }
    return this.getState(workspaceId);
  }

  /**
   * Revokes the pixel token and resets the pixel state without calling Shopify (uninstall: the app's token is already
   * revoked and Shopify removes the app's pixel itself). Everything else in the credentials is kept, and so is a lease
   * held by an operation in flight. Returns the id of the pixel that was registered, if any. Atomic under the row lock.
   */
  async revokeForWorkspace(workspaceId: string): Promise<string | undefined> {
    return (await this.revoke(workspaceId, false)).pixelId;
  }

  /** Clears every pixel key. With `lease`, also takes the pixel lease when nobody else holds it (to remove the pixel). */
  private async revoke(
    workspaceId: string,
    lease: boolean,
  ): Promise<{ pixelId?: string; opId?: string }> {
    const out: { pixelId?: string; opId?: string } = {};
    try {
      await this.integrationService.updateWebsiteTrackingCredentials(
        workspaceId,
        (current) => {
          if (!PIXEL_KEYS.some((key) => current[key] !== undefined)) return null;
          out.pixelId = current.pixelId || undefined;
          const next = Object.fromEntries(
            Object.entries(current).filter(
              ([key]) => !(PIXEL_KEYS as readonly string[]).includes(key),
            ),
          );
          if (lease && !liveLease(current.pixelOp)) {
            out.opId = randomBytes(9).toString('base64url');
            next.pixelOp = newLease(out.opId);
          }
          return next;
        },
        { allowDisconnected: true },
      );
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
    return out;
  }

  private async releaseLease(workspaceId: string, opId: string): Promise<void> {
    try {
      await this.integrationService.updateWebsiteTrackingCredentials(
        workspaceId,
        (current) => {
          if (leaseOf(current.pixelOp)?.opId !== opId) return null;
          const next = { ...current };
          delete next.pixelOp;
          return next;
        },
        { allowDisconnected: true },
      );
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
    }
  }

  /**
   * A missing or disconnected tracking integration is (re)connected by activation (an explicit merchant action, or the
   * first install), but only once Shopify has accepted this app's token for the shop: an installation that cannot
   * authorize never revives tracking. The reconnect starts from empty credentials (see IntegrationService.connect).
   */
  private async ensureWebsiteTrackingConnected(workspaceId: string, shopify: Record<string, string>): Promise<void> {
    const rows = await this.integrationService.listByWorkspace(workspaceId);
    const current = rows.find((row) => row.provider === 'website_tracking');
    if (current && current.status !== 'disconnected') return;
    try {
      await this.shopifyAdapter.fetchShopIdentity(shopify);
    } catch {
      throw new ConflictError('Shopify did not authorize this request. Reconnect your Shopify store and try again.');
    }
    await this.integrationService.connect(workspaceId, 'website_tracking');
  }
}

/** Codes per Shopify's ErrorsWebPixelUserErrorCode: NO_EXTENSION / INVALID_SETTINGS(_DEFINITION) / INVALID_RUNTIME_CONTEXT mean the deployed extension is absent or out of date. */
function classify(error: unknown): PixelFailureReason {
  const message = error instanceof Error ? error.message : '';
  if (/access denied|scope/i.test(message)) return 'missing_scope';
  if (/web_pixel:(INVALID|NO_EXTENSION|NOT_FOUND|BLANK)|no extension|not found/i.test(message))
    return 'not_deployed';
  return 'shopify_error';
}
