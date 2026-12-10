import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { ProviderError } from '../../../../common/errors/app-error';
import type { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';
import type { Env } from '../../../../config/env.schema';
import type { IntegrationService } from '../../integration.service';
import type { ShopifyAdapter } from './shopify.adapter';
import { ShopifyPixelService } from './shopify-pixel.service';

const SHOPIFY = { shopDomain: 'acme.myshopify.com', accessToken: 'tok' };

/** In-memory stand-in for the encrypted credential store of each (workspace, provider). */
function make(opts: { enabled?: boolean; shopify?: Record<string, string> | null; tracking?: Record<string, string> | null; upsert?: () => Promise<{ id: string }> } = {}) {
  const store = new Map<string, Record<string, string>>();
  const key = (workspaceId: string, provider: string) => `${workspaceId}:${provider}`;
  store.set(key('ws_1', 'shopify'), opts.shopify === null ? (undefined as never) : (opts.shopify ?? SHOPIFY));
  if (opts.shopify === null) store.delete(key('ws_1', 'shopify'));
  if (opts.tracking) store.set(key('ws_1', 'website_tracking'), opts.tracking);

  const integrationService = {
    getCredentials: vi.fn(async (workspaceId: string, provider: string) => store.get(key(workspaceId, provider)) ?? null),
    setCredentials: vi.fn(async (workspaceId: string, provider: string, credentials: Record<string, string>) => void store.set(key(workspaceId, provider), credentials)),
    listByWorkspace: vi.fn(async () => (store.has(key('ws_1', 'website_tracking')) ? [{ provider: 'website_tracking', status: 'connected' }] : [])),
    connect: vi.fn(async () => undefined),
  };
  const adapter = {
    upsertWebPixel: vi.fn<(...args: unknown[]) => Promise<{ id: string }>>(opts.upsert ?? (async () => ({ id: 'gid://shopify/WebPixel/1' }))),
    deleteWebPixel: vi.fn(async () => undefined),
  };
  const logger = { event: vi.fn() };
  const env: Partial<Env> = { SHOPIFY_WEB_PIXEL_ENABLED: opts.enabled === false ? 'false' : 'true', BACKEND_URL: 'https://api.test' };
  const service = new ShopifyPixelService(
    { get: (name: keyof Env) => env[name] } as unknown as ConfigService<Env, true>,
    integrationService as unknown as IntegrationService,
    adapter as unknown as ShopifyAdapter,
    logger as unknown as StructuredLoggerService,
  );
  return { service, integrationService, adapter, logger, tracking: () => store.get(key('ws_1', 'website_tracking')) };
}

describe('ShopifyPixelService', () => {
  it('is off unless explicitly enabled: activation is refused and nothing is called', async () => {
    const { service, adapter } = make({ enabled: false });
    await expect(service.activate('ws_1')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(adapter.upsertWebPixel).not.toHaveBeenCalled();
    expect((await service.getState('ws_1')).enabled).toBe(false);
  });

  it('activates: sends workspace-scoped settings (no write key, no identity secret), connects tracking, switches to pixel mode', async () => {
    const { service, adapter, integrationService, tracking } = make();

    const state = await service.activate('ws_1');

    expect(state).toMatchObject({ mode: 'pixel', status: 'active', failureReason: null });
    const [credentials, settings, existingId] = adapter.upsertWebPixel.mock.calls[0]!;
    expect(credentials).toEqual(SHOPIFY);
    expect(Object.keys(settings as object).sort()).toEqual(['apiBase', 'pixelToken', 'workspaceId']);
    expect(settings).toMatchObject({ apiBase: 'https://api.test', workspaceId: 'ws_1' });
    expect(existingId).toBeUndefined();
    expect(integrationService.connect).toHaveBeenCalledWith('ws_1', 'website_tracking');
    expect(tracking()).toMatchObject({ trackingMode: 'pixel', pixelId: 'gid://shopify/WebPixel/1', pixelStatus: 'active' });
    expect(tracking()!.pixelToken).toBe((settings as { pixelToken: string }).pixelToken);
    expect((settings as { pixelToken: string }).pixelToken.length).toBeGreaterThanOrEqual(32);
  });

  it('is idempotent: re-activating reuses the token and updates the same pixel', async () => {
    const { service, adapter, tracking } = make();
    await service.activate('ws_1');
    const token = tracking()!.pixelToken;
    await service.activate('ws_1');

    expect(adapter.upsertWebPixel).toHaveBeenCalledTimes(2);
    expect(adapter.upsertWebPixel.mock.calls[1]![1]).toMatchObject({ pixelToken: token });
    expect(adapter.upsertWebPixel.mock.calls[1]![2]).toBe('gid://shopify/WebPixel/1');
    expect(tracking()!.pixelToken).toBe(token);
  });

  it('keeps the merchant’s existing manual-snippet settings when it activates', async () => {
    const legacy = { writeKey: 'wk', identitySecret: 'is', allowedOrigins: '["https://shop.test"]' };
    const { service, tracking } = make({ tracking: legacy });
    await service.activate('ws_1');
    expect(tracking()).toMatchObject(legacy);
  });

  it('a failed provisioning records the failure but changes nothing about how the workspace is tracked', async () => {
    const legacy = { writeKey: 'wk', identitySecret: 'is', allowedOrigins: '[]' };
    const { service, tracking } = make({ tracking: legacy, upsert: async () => { throw new ProviderError('Shopify GraphQL request returned errors: Access denied for webPixelCreate field.'); } });

    const state = await service.activate('ws_1');

    expect(state).toMatchObject({ mode: 'legacy', status: 'failed', failureReason: 'missing_scope' });
    expect(tracking()).toMatchObject({ ...legacy, pixelStatus: 'failed', pixelError: 'missing_scope' });
    expect(tracking()!.trackingMode).toBeUndefined();
    expect(tracking()!.pixelToken).toBeUndefined();
  });

  it('classifies a pixel that is not deployed in the app, and any other Shopify failure', async () => {
    expect((await make({ upsert: async () => { throw new ProviderError('web_pixel:INVALID'); } }).service.activate('ws_1')).failureReason).toBe('not_deployed');
    for (const code of ['NO_EXTENSION', 'INVALID_SETTINGS', 'INVALID_SETTINGS_DEFINITION', 'INVALID_RUNTIME_CONTEXT']) {
      expect((await make({ upsert: async () => { throw new ProviderError(`web_pixel:${code}`); } }).service.activate('ws_1')).failureReason).toBe('not_deployed');
    }
    expect((await make({ upsert: async () => { throw new ProviderError('Could not reach Shopify: boom'); } }).service.activate('ws_1')).failureReason).toBe('shopify_error');
  });

  it('a retry after a failure succeeds and clears the failure', async () => {
    let calls = 0;
    const { service, tracking } = make({ upsert: async () => { if (++calls === 1) throw new ProviderError('web_pixel:INVALID'); return { id: 'gid://shopify/WebPixel/2' }; } });
    await service.activate('ws_1');
    const state = await service.activate('ws_1');
    expect(state).toMatchObject({ mode: 'pixel', status: 'active', failureReason: null });
    expect(tracking()!.pixelError).toBeUndefined();
  });

  it('partial failure: Shopify created the pixel but BRAYN could not save it — tracking is unchanged and a retry converges', async () => {
    const { service, adapter, integrationService, tracking } = make({ tracking: { writeKey: 'wk_1' } });
    integrationService.setCredentials.mockRejectedValueOnce(new Error('db down'));
    await expect(service.activate('ws_1')).resolves.toMatchObject({ mode: 'legacy', status: 'failed' });
    expect(tracking()).toEqual({ writeKey: 'wk_1', pixelStatus: 'failed', pixelError: 'shopify_error' });

    // The orphan pixel at Shopify is found again (no stored id): the adapter's TAKEN -> lookup -> update path adopts it.
    await expect(service.activate('ws_1')).resolves.toMatchObject({ mode: 'pixel', status: 'active' });
    expect(adapter.upsertWebPixel).toHaveBeenCalledTimes(2);
    expect(adapter.upsertWebPixel.mock.calls[1]![2]).toBeUndefined();
    expect(tracking()).toMatchObject({ writeKey: 'wk_1', trackingMode: 'pixel' });
  });

  it('turning the pixel off and on again rotates the token (the way to cut off a leaked one)', async () => {
    const { service, tracking } = make();
    await service.activate('ws_1');
    const first = tracking()!.pixelToken;
    await service.deactivate('ws_1');
    await service.activate('ws_1');
    expect(tracking()!.pixelToken).not.toBe(first);
  });

  it('refuses to activate without a connected Shopify store', async () => {
    const { service, adapter } = make({ shopify: null });
    await expect(service.activate('ws_1')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(adapter.upsertWebPixel).not.toHaveBeenCalled();
  });

  describe('first install (auto-provisioning)', () => {
    it('provisions a merchant with no snippet and no pixel', async () => {
      const { service, adapter } = make();
      await service.autoProvisionAfterInstall('ws_1');
      expect(adapter.upsertWebPixel).toHaveBeenCalledTimes(1);
    });

    it('never touches a merchant who already has a manual snippet (they switch explicitly)', async () => {
      const { service, adapter } = make({ tracking: { writeKey: 'wk' } });
      await service.autoProvisionAfterInstall('ws_1');
      expect(adapter.upsertWebPixel).not.toHaveBeenCalled();
    });

    it('does nothing when the feature is off, and never throws (an OAuth redirect has nowhere to put it)', async () => {
      const off = make({ enabled: false });
      await expect(off.service.autoProvisionAfterInstall('ws_1')).resolves.toBeUndefined();
      expect(off.adapter.upsertWebPixel).not.toHaveBeenCalled();
      const broken = make();
      broken.integrationService.getCredentials.mockRejectedValue(new Error('db down'));
      await expect(broken.service.autoProvisionAfterInstall('ws_1')).resolves.toBeUndefined();
    });
  });

  describe('deactivation and uninstall', () => {
    it('deactivate removes the pixel from the shop, revokes the token, and hands tracking back to the snippet', async () => {
      const { service, adapter, tracking } = make({ tracking: { writeKey: 'wk' } });
      await service.activate('ws_1');
      const state = await service.deactivate('ws_1');

      expect(adapter.deleteWebPixel).toHaveBeenCalledWith(SHOPIFY, 'gid://shopify/WebPixel/1');
      expect(state).toMatchObject({ mode: 'legacy', status: 'none' });
      expect(tracking()).toEqual({ writeKey: 'wk' });
    });

    it('deactivate still revokes locally when Shopify refuses the removal', async () => {
      const { service, adapter, tracking } = make();
      await service.activate('ws_1');
      adapter.deleteWebPixel.mockRejectedValueOnce(new ProviderError('boom'));
      await service.deactivate('ws_1');
      expect(tracking()!.pixelToken).toBeUndefined();
      expect(tracking()!.trackingMode).toBeUndefined();
    });

    it('revokeForWorkspace (uninstall) clears only pixel state, makes no Shopify call, and is idempotent', async () => {
      const { service, adapter, tracking, integrationService } = make({ tracking: { writeKey: 'wk', identitySecret: 'is' } });
      await service.activate('ws_1');
      adapter.upsertWebPixel.mockClear();

      await service.revokeForWorkspace('ws_1');
      expect(tracking()).toEqual({ writeKey: 'wk', identitySecret: 'is' });
      expect(adapter.deleteWebPixel).not.toHaveBeenCalled();

      const writes = integrationService.setCredentials.mock.calls.length;
      await service.revokeForWorkspace('ws_1');
      expect(integrationService.setCredentials.mock.calls.length).toBe(writes);
    });

    it('reinstall: after an uninstall the workspace starts clean and can be provisioned again with a NEW token', async () => {
      const { service, tracking } = make();
      await service.activate('ws_1');
      const first = tracking()!.pixelToken;
      await service.revokeForWorkspace('ws_1');
      await service.activate('ws_1');
      expect(tracking()!.pixelToken).not.toBe(first);
      expect(tracking()!.trackingMode).toBe('pixel');
    });

    it('revoking a workspace that never had tracking is a no-op', async () => {
      const { service, integrationService } = make();
      await service.revokeForWorkspace('ws_unknown');
      expect(integrationService.setCredentials).not.toHaveBeenCalled();
    });
  });
});
