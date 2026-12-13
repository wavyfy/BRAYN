import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { ShopifyUninstallService } from './shopify-uninstall.service';
import type { DatabaseService } from '../../../../database/database.service';
import type { IntegrationService } from '../../integration.service';
import type { ShopifyPixelService } from './shopify-pixel.service';
import type { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import type { Env } from '../../../../config/env.schema';

const CLIENT_SECRET = 'client_secret';
const SHOP = 'acme.myshopify.com';
const BODY = JSON.stringify({ id: 1, myshopify_domain: SHOP });

function signedHeaders(overrides: Record<string, string> = {}, body = BODY, secret = CLIENT_SECRET): Record<string, string> {
  return {
    'x-shopify-topic': 'app/uninstalled',
    'x-shopify-shop-domain': SHOP,
    'x-shopify-hmac-sha256': createHmac('sha256', secret).update(body, 'utf8').digest('base64'),
    ...overrides,
  };
}

function makeService(
  options: {
    rows?: { workspaceId: string; status: string; shopifyShopId: string }[];
    conflicts?: { workspaceId: string; status: string; shopifyShopId: string }[];
    clientSecret?: string | undefined;
  } = {},
) {
  const chain: Record<string, unknown> = {};
  chain.from = vi.fn(() => chain);
  const rows = options.rows ?? [{ workspaceId: 'ws_1', status: 'connected', shopifyShopId: '1' }];
  chain.where = vi.fn(async () => rows);
  const client = { select: vi.fn(() => chain) };
  const env: Partial<Env> = { SHOPIFY_APP_CLIENT_SECRET: 'clientSecret' in options ? options.clientSecret : CLIENT_SECRET };
  const config = { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
  const integrationService = {
    disconnect: vi.fn(async () => ({})),
    resolveShopHolders: vi.fn(async () => ({ holders: rows, conflicts: options.conflicts ?? [] })),
  } as unknown as IntegrationService;
  const logger = { event: vi.fn() } as unknown as StructuredLoggerService;
  const pixel = { revokeForWorkspace: vi.fn(async () => undefined) };

  return {
    service: new ShopifyUninstallService(config, { client } as unknown as DatabaseService, integrationService, logger, pixel as unknown as ShopifyPixelService),
    client,
    integrationService,
    pixel,
  };
}

describe('ShopifyUninstallService', () => {
  it('disconnects the shop’s integration (credentials cleared, data kept — disconnect() never deletes data)', async () => {
    const { service, integrationService } = makeService();

    await expect(service.handle(BODY, signedHeaders())).resolves.toEqual({ disconnected: 1 });
    expect(integrationService.disconnect).toHaveBeenCalledWith('ws_1', 'shopify', '1');
  });

  it('revokes the app pixel only of live rows this installation owns: never a retained former holder or another store', async () => {
    const { service, pixel } = makeService({
      rows: [
        { workspaceId: 'ws_1', status: 'connected', shopifyShopId: '1' },
        { workspaceId: 'ws_2', status: 'disconnected', shopifyShopId: '1' },
      ],
      conflicts: [{ workspaceId: 'ws_other', status: 'connected', shopifyShopId: '2' }],
    });

    await service.handle(BODY, signedHeaders());

    expect(pixel.revokeForWorkspace.mock.calls).toEqual([['ws_1']]);
  });

  it('revokes before it disconnects, and a failed revoke leaves the row live so Shopify retries', async () => {
    const { service, pixel, integrationService } = makeService();
    const order: string[] = [];
    pixel.revokeForWorkspace.mockImplementationOnce(async () => {
      order.push('revoke');
      return undefined;
    });
    (integrationService.disconnect as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      order.push('disconnect');
      return {};
    });
    await service.handle(BODY, signedHeaders());
    expect(order).toEqual(['revoke', 'disconnect']);

    pixel.revokeForWorkspace.mockRejectedValueOnce(new Error('db down'));
    (integrationService.disconnect as ReturnType<typeof vi.fn>).mockClear();
    await expect(service.handle(BODY, signedHeaders())).rejects.toThrow('db down');
    expect(integrationService.disconnect).not.toHaveBeenCalled();
  });

  it('a repeated uninstall revokes nothing: the rows are already disconnected', async () => {
    const { service, pixel } = makeService({ rows: [{ workspaceId: 'ws_1', status: 'disconnected', shopifyShopId: '1' }] });

    await service.handle(BODY, signedHeaders());

    expect(pixel.revokeForWorkspace).not.toHaveBeenCalled();
  });

  it('disconnects every workspace connected to that shop (one app token per shop, now revoked for all)', async () => {
    const { service, integrationService } = makeService({
      rows: [
        { workspaceId: 'ws_1', status: 'connected', shopifyShopId: '1' },
        { workspaceId: 'ws_2', status: 'error', shopifyShopId: '1' },
      ],
    });

    await expect(service.handle(BODY, signedHeaders())).resolves.toEqual({ disconnected: 2 });
    expect(integrationService.disconnect).toHaveBeenCalledWith('ws_2', 'shopify', '1');
  });

  it('touches only the Shopify connection this installation owns: never website tracking, other integrations, retained former holders or another same-domain store', async () => {
    const { service, integrationService } = makeService({
      rows: [
        { workspaceId: 'ws_current', status: 'connected', shopifyShopId: '1' },
        { workspaceId: 'ws_former', status: 'disconnected', shopifyShopId: '1' }, // retained former holder (data kept)
      ],
      conflicts: [{ workspaceId: 'ws_other', status: 'connected', shopifyShopId: '2' }],
    });

    await expect(service.handle(BODY, signedHeaders())).resolves.toEqual({ disconnected: 1 });
    // Exactly one call, for the current holder's Shopify row. website_tracking / woocommerce / flexype are never named.
    expect(vi.mocked(integrationService.disconnect).mock.calls).toEqual([['ws_current', 'shopify', '1']]);
  });

  it('mixed integrations: a workspace that also has website tracking and WooCommerce loses only its Shopify connection', async () => {
    const { service, integrationService } = makeService({ rows: [{ workspaceId: 'ws_1', status: 'connected', shopifyShopId: '1' }] });
    await service.handle(BODY, signedHeaders());
    expect(vi.mocked(integrationService.disconnect).mock.calls.map((call) => call[1])).toEqual(['shopify']);
    expect(Object.keys(integrationService)).not.toContain('disconnectWebsiteTracking');
  });

  it('resolves by the payload shop id (stable across domain aliases) and never disconnects a same-domain different store', async () => {
    const { service, integrationService } = makeService({ conflicts: [{ workspaceId: 'ws_other', status: 'connected', shopifyShopId: '2' }] });

    await expect(service.handle(BODY, signedHeaders())).resolves.toEqual({ disconnected: 1 });
    expect(integrationService.resolveShopHolders).toHaveBeenCalledWith(SHOP, '1');
    expect(integrationService.disconnect).toHaveBeenCalledTimes(1);
    expect(integrationService.disconnect).toHaveBeenCalledWith('ws_1', 'shopify', '1');
  });

  it('is harmless when repeated: an already-disconnected integration is a successful no-op', async () => {
    const { service, integrationService } = makeService({ rows: [{ workspaceId: 'ws_1', status: 'disconnected', shopifyShopId: '1' }] });

    await expect(service.handle(BODY, signedHeaders())).resolves.toEqual({ disconnected: 0 });
    expect(integrationService.disconnect).not.toHaveBeenCalled();
  });

  it('is a successful no-op for a shop BRAYN does not know', async () => {
    const { service } = makeService({ rows: [] });

    await expect(service.handle(BODY, signedHeaders())).resolves.toEqual({ disconnected: 0 });
  });

  it('rejects a delivery not signed with the app client secret, touching nothing', async () => {
    const { service, integrationService } = makeService();

    await expect(service.handle(BODY, signedHeaders({}, BODY, 'attacker_secret'))).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(integrationService.resolveShopHolders).not.toHaveBeenCalled();
    expect(integrationService.disconnect).not.toHaveBeenCalled();
  });

  it('rejects any topic other than app/uninstalled', async () => {
    const { service, integrationService } = makeService();

    await expect(service.handle(BODY, signedHeaders({ 'x-shopify-topic': 'orders/create' }))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(integrationService.disconnect).not.toHaveBeenCalled();
  });

  it('rejects a missing or malformed shop domain header', async () => {
    const { service } = makeService();

    await expect(service.handle(BODY, signedHeaders({ 'x-shopify-shop-domain': 'evil.example.com' }))).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('fails closed when the app client secret is not configured', async () => {
    const { service } = makeService({ clientSecret: undefined });

    await expect(service.handle(BODY, signedHeaders())).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  });
});
