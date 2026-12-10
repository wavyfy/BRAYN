import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { ShopifyPixelService } from './shopify-pixel.service';
import { ShopifyOAuthService, decodeShopifyCallbackQuery } from './shopify-oauth.service';
import { ValidationError } from '../../../../common/errors/app-error';
import type { Env } from '../../../../config/env.schema';
import { STORE_OWNED_ELSEWHERE_MESSAGE, type IntegrationService } from '../../integration.service';
import type { ShopifyAdapter } from './shopify.adapter';
import type { StructuredLoggerService } from '../../../../common/logging/structured-logger.service';

const VALID_KEY = 'a'.repeat(64);
const CLIENT_ID = 'test-client-id';
const CLIENT_SECRET = 'test-client-secret';
const SHOP = 'test-store.myshopify.com';

/** First-install pixel provisioning is exercised in shopify-pixel.service.spec; here it is a no-op. */
const makePixel = () => ({ isEnabled: () => false, autoProvisionAfterInstall: vi.fn(async () => undefined) }) as unknown as ShopifyPixelService;

function makeConfig(overrides: Partial<Env> = {}): ConfigService<Env, true> {
  const env: Partial<Env> = {
    BRAYN_CREDENTIAL_ENCRYPTION_KEY: VALID_KEY,
    FRONTEND_URL: 'http://localhost:3000',
    BACKEND_URL: 'http://localhost:3001',
    SHOPIFY_APP_CLIENT_ID: CLIENT_ID,
    SHOPIFY_APP_CLIENT_SECRET: CLIENT_SECRET,
    ...overrides,
  };
  return { get: (key: keyof Env) => env[key] } as unknown as ConfigService<Env, true>;
}

function makeLogger(): StructuredLoggerService {
  return { event: vi.fn() } as unknown as StructuredLoggerService;
}

function makeIntegrationService(overrides: Partial<IntegrationService> = {}): IntegrationService {
  return {
    prepareStoreConnection: vi.fn(async () => 'ok' as const),
    connectStore: vi.fn(async () => 'ok' as const),
    setSetupError: vi.fn(async () => undefined),
    ...overrides,
  } as unknown as IntegrationService;
}

function makeAdapter(overrides: Partial<ShopifyAdapter> = {}): ShopifyAdapter {
  return {
    verifyConnection: vi.fn(async () => true),
    fetchShopIdentity: vi.fn(async () => ({ shopId: '548380009', myshopifyDomain: 'test-store.myshopify.com' })),
    ensureWebhookSubscriptions: vi.fn(async () => ({ created: [], existing: [] })),
    ...overrides,
  } as unknown as ShopifyAdapter;
}

/** Percent-encodes like a real browser would — the raw bytes Shopify's redirect would actually send. */
function toRawQueryString(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

/** Matches Shopify's official `stringifyQueryForAdmin` (shopify-api-js) — sorted keys via URLSearchParams, not naive concatenation. See buildHmacMessage's doc comment (Part 18). */
function shopifyCanonicalMessage(params: Record<string, string>): string {
  const usp = new URLSearchParams();
  for (const key of Object.keys(params)
    .filter((k) => k !== 'hmac' && k !== 'signature')
    .sort((a, b) => a.localeCompare(b))) {
    usp.append(key, params[key]);
  }
  return usp.toString();
}

/** Returns both the Nest-style already-decoded `query` object and the raw query string `verifyHmac` now works from — both derived from the same params, so they always agree. */
function signedQuery(overrides: Record<string, string | undefined> = {}): { query: Record<string, string>; rawQuery: string } {
  // Spread after the defaults so an explicit `undefined` override actually deletes that key.
  const merged: Record<string, string | undefined> = { code: 'auth-code', shop: SHOP, timestamp: '1700000000', ...overrides };
  const base = Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined)) as Record<string, string>;

  const message = shopifyCanonicalMessage(base);
  const hmac = createHmac('sha256', CLIENT_SECRET).update(message).digest('hex');
  const query = { ...base, hmac };
  return { query, rawQuery: toRawQueryString(query) };
}

describe('ShopifyOAuthService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('buildAuthorizeUrl()', () => {
    it('builds an authorize URL with the exact required scopes, redirect_uri, and an opaque state, plus a session-binding cookie value', () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      const result = service.buildAuthorizeUrl('ws_1', SHOP);
      const url = new URL(result.authorizeUrl);

      expect(url.origin + url.pathname).toBe(`https://${SHOP}/admin/oauth/authorize`);
      expect(url.searchParams.get('client_id')).toBe(CLIENT_ID);
      expect(url.searchParams.get('scope')).toBe('read_customers,read_orders,read_products');
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3001/api/v1/integrations/shopify/oauth/callback');
      expect(url.searchParams.get('state')).toBeTruthy();
      expect(result.cookieValue).toBeTruthy();
      expect(result.cookieMaxAgeSeconds).toBeGreaterThan(0);
    });

    it('rejects a malformed shop domain without building a URL', () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      expect(() => service.buildAuthorizeUrl('ws_1', 'not-a-shop-domain')).toThrow(ValidationError);
    });
  });

  describe('decodeShopifyCallbackQuery()', () => {
    it('preserves a literal, unencoded "+" as "+" rather than decoding it as a space', () => {
      expect(decodeShopifyCallbackQuery('host=admin+store')).toEqual({ host: 'admin+store' });
    });

    it('decodes a percent-encoded "%2B" to "+"', () => {
      expect(decodeShopifyCallbackQuery('state=abc%2Bdef')).toEqual({ state: 'abc+def' });
    });

    it('decodes ordinary percent-encoding (e.g. "%3D" to "=", "%2F" to "/")', () => {
      expect(decodeShopifyCallbackQuery('code=xyz%3D%3D&shop=test%2Fstore')).toEqual({ code: 'xyz==', shop: 'test/store' });
    });

    it('throws on malformed percent-encoding rather than silently misparsing it', () => {
      expect(() => decodeShopifyCallbackQuery('bad=100%')).toThrow();
    });

    it('returns an empty object for an empty raw query', () => {
      expect(decodeShopifyCallbackQuery('')).toEqual({});
    });
  });

  describe('handleCallback()', () => {
    function start(service: ShopifyOAuthService, workspaceId = 'ws_1') {
      const { authorizeUrl, cookieValue } = service.buildAuthorizeUrl(workspaceId, SHOP);
      const state = new URL(authorizeUrl).searchParams.get('state')!;
      return { state, cookieValue };
    }

    async function startThenCallback(
      service: ShopifyOAuthService,
      queryOverrides: Record<string, string | undefined> = {},
    ): Promise<string> {
      const { state, cookieValue } = start(service);
      const { query, rawQuery } = signedQuery({ state, ...queryOverrides });
      return service.handleCallback(query, cookieValue, rawQuery);
    }

    it('redirects to a generic error when state is missing or undecryptable', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const { query, rawQuery } = signedQuery({ state: 'garbage' });

      const redirect = await service.handleCallback(query, 'irrelevant', rawQuery);

      expect(redirect).toBe('http://localhost:3000?shopify=error');
    });

    it('redirects with reason=session_mismatch when the binding cookie is missing', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const { state } = start(service);
      const { query, rawQuery } = signedQuery({ state });

      const redirect = await service.handleCallback(query, undefined, rawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=session_mismatch');
    });

    it('redirects with reason=session_mismatch when the binding cookie does not match the state that was issued', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const { state } = start(service);
      const { query, rawQuery } = signedQuery({ state });

      const redirect = await service.handleCallback(query, 'someone-elses-cookie-value', rawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=session_mismatch');
    });

    it('rejects a state minted for a different workspace even with a technically-valid cookie value from that other flow', async () => {
      // Simulates the CSRF this binding exists to stop: attacker mints a
      // valid state+cookie for their own workspace, then drops the state
      // into a link a victim clicks — the victim's browser never received
      // the attacker's cookie, so the flow must fail closed.
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const attackerFlow = start(service, 'attacker-ws');
      const victimBrowserCookie = 'victim-never-had-this-cookie';
      const { query, rawQuery } = signedQuery({ state: attackerFlow.state });

      const redirect = await service.handleCallback(query, victimBrowserCookie, rawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/attacker-ws/integrations?shopify=error&reason=session_mismatch');
    });

    it('redirects with reason=invalid_shop when shop fails the domain pattern', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      const redirect = await startThenCallback(service, { shop: 'evil.example.com' });

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=invalid_shop');
    });

    it('redirects with reason=invalid_signature when the hmac does not match, and logs only the workspaceId', async () => {
      const logger = makeLogger();
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), logger, makePixel());
      const { state, cookieValue } = start(service);
      const query = { code: 'auth-code', shop: SHOP, state, hmac: 'deadbeef', timestamp: '1700000000' };

      const redirect = await service.handleCallback(query, cookieValue, toRawQueryString(query));

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=invalid_signature');
      expect(logger.event).toHaveBeenCalledWith('warn', 'Shopify OAuth callback: HMAC verification failed', 'ShopifyOAuth', {
        workspaceId: 'ws_1',
      });
    });

    it('never logs the actual hmac/code/state/shop/timestamp/host values or the raw query on HMAC failure', async () => {
      const logger = makeLogger();
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), logger, makePixel());
      const { state, cookieValue } = start(service);
      const query = { code: 'super-secret-auth-code', shop: SHOP, state, hmac: 'deadbeef', timestamp: '1700000000', host: 'admin+store' };
      const rawQuery = toRawQueryString(query);

      await service.handleCallback(query, cookieValue, rawQuery);

      const loggedCalls = (logger.event as ReturnType<typeof vi.fn>).mock.calls;
      const serialized = JSON.stringify(loggedCalls);
      expect(serialized).not.toContain('super-secret-auth-code');
      expect(serialized).not.toContain('deadbeef');
      expect(serialized).not.toContain(state);
      expect(serialized).not.toContain('admin+store');
      expect(serialized).not.toContain(rawQuery);
      expect(serialized).not.toContain(CLIENT_SECRET);
    });

    it('redirects with reason=invalid_signature when SHOPIFY_APP_CLIENT_SECRET is not configured (fails closed)', async () => {
      const service = new ShopifyOAuthService(
        makeConfig({ SHOPIFY_APP_CLIENT_SECRET: undefined }),
        makeIntegrationService(),
        makeAdapter(),
        makeLogger(), makePixel()
      );
      const { state, cookieValue } = start(service);
      const query = { code: 'auth-code', shop: SHOP, state, hmac: 'deadbeef' };

      const redirect = await service.handleCallback(query, cookieValue, toRawQueryString(query));

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=invalid_signature');
    });

    it('redirects with reason=invalid_signature when the raw query has malformed percent-encoding, instead of throwing', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const { state, cookieValue } = start(service);
      const { query } = signedQuery({ state });
      // A lone '%' is not valid percent-encoding — decodeURIComponent throws on this.
      const malformedRawQuery = `code=auth-code&shop=${SHOP}&state=${encodeURIComponent(state)}&hmac=${query.hmac}&bad=100%`;

      const redirect = await service.handleCallback(query, cookieValue, malformedRawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=invalid_signature');
    });

    it('succeeds when a callback value (e.g. host) contains a literal unencoded "+" — Fastify\'s form-decoding must not corrupt it before HMAC verification', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const { state, cookieValue } = start(service);
      // host is base64 and can legitimately contain '+' — build the raw query with a literal, unencoded '+'.
      const host = 'YWRtaW4rc3RvcmU='; // arbitrary base64-shaped value containing '+'
      const base = { code: 'auth-code', shop: SHOP, timestamp: '1700000000', state, host };
      const message = shopifyCanonicalMessage(base);
      const hmac = createHmac('sha256', CLIENT_SECRET).update(message).digest('hex');
      const query = { ...base, hmac };
      // Raw query string as Shopify would actually send it — '+' left as a literal '+', not %2B.
      const rawQuery = `code=auth-code&shop=${SHOP}&timestamp=1700000000&state=${encodeURIComponent(state)}&host=${host}&hmac=${hmac}`;

      const redirect = await service.handleCallback(query, cookieValue, rawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=connected');
    });

    it('canonicalizes a value containing "/", "+", "=", and a percent-encoded character the same way Shopify\'s official library does (URLSearchParams, not naive concatenation)', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const { state, cookieValue } = start(service);
      // A realistic base64-with-padding value: '/', '+', and '=' all present, plus one already-percent-encoded byte in the raw query.
      const host = 'a/b+c=d%20e';
      const base = { code: 'auth-code', shop: SHOP, timestamp: '1700000000', state, host };
      // Sanity: this value must actually differ under naive concatenation vs URLSearchParams — otherwise this test would pass for the wrong reason.
      const naiveMessage = Object.entries(base)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
      const message = shopifyCanonicalMessage(base);
      expect(message).not.toBe(naiveMessage);
      expect(message).toContain('host=a%2Fb%2Bc%3Dd%2520e'); // '%20' itself gets re-encoded — the raw query byte was literal '%2', '0'... see decode below
      const hmac = createHmac('sha256', CLIENT_SECRET).update(message).digest('hex');
      const query = { ...base, hmac };
      const rawQuery = `code=auth-code&shop=${SHOP}&timestamp=1700000000&state=${encodeURIComponent(state)}&host=${encodeURIComponent(host)}&hmac=${hmac}`;

      const redirect = await service.handleCallback(query, cookieValue, rawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=connected');
    });

    it('excludes both "hmac" and "signature" from the signed message, matching Shopify\'s official library', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      const { state, cookieValue } = start(service);
      const base = { code: 'auth-code', shop: SHOP, timestamp: '1700000000', state };
      const hmac = createHmac('sha256', CLIENT_SECRET).update(shopifyCanonicalMessage(base)).digest('hex');
      // An arbitrary, unrelated 'signature' param present alongside hmac — if it were included in the
      // signed message, this precomputed hmac (which excludes it) would no longer match.
      const query = { ...base, hmac, signature: 'unrelated-app-proxy-signature' };
      const rawQuery = toRawQueryString(query);

      const redirect = await service.handleCallback(query, cookieValue, rawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=connected');
    });

    it('redirects with reason=missing_code when Shopify omits the authorization code', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      const redirect = await startThenCallback(service, { code: undefined });

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=missing_code');
    });

    it('redirects with reason=token_exchange_failed when Shopify rejects the code', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      const redirect = await startThenCallback(service);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=token_exchange_failed');
    });

    it('redirects with reason=verification_failed when the exchanged token does not verify', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
      const adapter = makeAdapter({ verifyConnection: vi.fn(async () => false) });
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), adapter, makeLogger(), makePixel());

      const redirect = await startThenCallback(service);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=verification_failed');
    });

    it('logs the connection-check category and Shopify\'s error message (never the token/domain) when post-exchange verification fails (doc 20 Part 20/22/25)', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
      const logger = makeLogger();
      const adapter = makeAdapter({
        verifyConnection: vi.fn(
          async (
            _credentials: Record<string, string>,
            onDiagnostic?: (d: { category: string; apiVersionHeader: string | null; shopifyError: string | null }) => void,
          ) => {
            onDiagnostic?.({ category: '403', apiVersionHeader: '2024-10', shopifyError: 'This action requires merchant approval for protected customer data' });
            return false;
          },
        ),
      });
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), adapter, logger, makePixel());

      await startThenCallback(service);

      expect(logger.event).toHaveBeenCalledWith(
        'error',
        'Shopify OAuth callback: post-exchange verification failed',
        'ShopifyOAuth',
        {
          workspaceId: 'ws_1',
          grantedScopes: null,
          connectionCheck: {
            category: '403',
            apiVersionHeader: '2024-10',
            shopifyError: 'This action requires merchant approval for protected customer data',
          },
        },
      );
    });

    it('captures the granted `scope` from the token-exchange response and includes it in the failure log — never the access token itself', async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new', scope: 'read_customers,read_orders' }), { status: 200 })),
      );
      const logger = makeLogger();
      const adapter = makeAdapter({ verifyConnection: vi.fn(async () => false) });
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), adapter, logger, makePixel());

      await startThenCallback(service);

      expect(logger.event).toHaveBeenCalledWith(
        'error',
        'Shopify OAuth callback: post-exchange verification failed',
        'ShopifyOAuth',
        expect.objectContaining({ grantedScopes: 'read_customers,read_orders' }),
      );
      const serialized = JSON.stringify((logger.event as ReturnType<typeof vi.fn>).mock.calls);
      expect(serialized).not.toContain('shpat_new');
    });

    it('logs connectionCheck category "unknown" when verifyConnection rejects before ever invoking the diagnostic callback', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
      const logger = makeLogger();
      const adapter = makeAdapter({ verifyConnection: vi.fn(async () => Promise.reject(new Error('boom'))) });
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), adapter, logger, makePixel());

      await startThenCallback(service);

      expect(logger.event).toHaveBeenCalledWith(
        'error',
        'Shopify OAuth callback: post-exchange verification failed',
        'ShopifyOAuth',
        { workspaceId: 'ws_1', grantedScopes: null, connectionCheck: { category: 'unknown', apiVersionHeader: null, shopifyError: null } },
      );
    });

    it('stores the credentials through IntegrationService and redirects to connected on success', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
      const integrationService = makeIntegrationService();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, makeAdapter(), makeLogger(), makePixel());

      const redirect = await startThenCallback(service);

      expect(integrationService.connectStore).toHaveBeenCalledWith('ws_1', 'shopify', {
        shopDomain: SHOP,
        accessToken: 'shpat_new',
        grantType: 'authorization_code',
      }, '548380009', 'test-store.myshopify.com');
      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=connected');
    });

    describe('webhook subscription lifecycle', () => {
      const businessUri = 'http://localhost:3001/api/v1/workspaces/ws_1/integrations/shopify/webhooks';
      const uninstallUri = 'http://localhost:3001/api/v1/integrations/shopify/app-uninstalled';

      it('ensures exactly the required subscriptions after storing credentials: business topics to this workspace, app/uninstalled to the app route', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
        const integrationService = makeIntegrationService();
        const adapter = makeAdapter();
        const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

        await startThenCallback(service);

        expect(adapter.ensureWebhookSubscriptions).toHaveBeenCalledWith(
          { shopDomain: SHOP, accessToken: 'shpat_new', grantType: 'authorization_code' },
          [
            { topic: 'customers/create', uri: businessUri },
            { topic: 'customers/update', uri: businessUri },
            { topic: 'products/create', uri: businessUri },
            { topic: 'products/update', uri: businessUri },
            { topic: 'orders/create', uri: businessUri },
            { topic: 'orders/updated', uri: businessUri },
            { topic: 'refunds/create', uri: businessUri },
            { topic: 'collections/create', uri: businessUri },
            { topic: 'collections/update', uri: businessUri },
            { topic: 'app/uninstalled', uri: uninstallUri },
          ],
        );
        // Registration runs only once the credentials it needs are stored.
        expect(vi.mocked(integrationService.connectStore).mock.invocationCallOrder[0]).toBeLessThan(
          vi.mocked(adapter.ensureWebhookSubscriptions).mock.invocationCallOrder[0],
        );
        expect(integrationService.setSetupError).toHaveBeenCalledWith('ws_1', 'shopify', null);
      });

      it('surfaces a registration failure: marks the integration errored with the reason and redirects with webhook_registration_failed, not connected', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
        const integrationService = makeIntegrationService();
        const adapter = makeAdapter({
          ensureWebhookSubscriptions: vi.fn(async () => {
            throw new Error('Shopify refused webhook subscriptions: orders/create (Access denied)');
          }),
        });
        const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

        const redirect = await startThenCallback(service);

        expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=webhook_registration_failed');
        expect(integrationService.setSetupError).toHaveBeenCalledWith(
          'ws_1',
          'shopify',
          'Webhook registration failed: Shopify refused webhook subscriptions: orders/create (Access denied)',
        );
      });

      it('still redirects (never throws) if recording the registration failure itself fails', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
        const integrationService = makeIntegrationService({
          setSetupError: vi.fn(async () => {
            throw new Error('db down');
          }),
        });
        const adapter = makeAdapter({
          ensureWebhookSubscriptions: vi.fn(async () => {
            throw new Error('boom');
          }),
        });
        const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

        await expect(startThenCallback(service)).resolves.toContain('reason=webhook_registration_failed');
      });

      it('re-runs registration on a repeated OAuth (re-authorization), relying on the adapter to reuse what exists', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 })));
        const adapter = makeAdapter();
        const integrationService = makeIntegrationService();
        const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

        await startThenCallback(service);
        const redirect = await startThenCallback(service);

        expect(adapter.ensureWebhookSubscriptions).toHaveBeenCalledTimes(2);
        expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=connected');
      });
    });

    it('refuses a different store for an existing connection (data of two stores never mixed): no credentials stored, explicit reason', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_other' }), { status: 200 })));
      const integrationService = makeIntegrationService({ prepareStoreConnection: vi.fn(async () => 'different_store' as const) });
      const service = new ShopifyOAuthService(makeConfig(), integrationService, makeAdapter(), makeLogger(), makePixel());

      const redirect = await startThenCallback(service);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=different_store');
      expect(integrationService.prepareStoreConnection).toHaveBeenCalledWith('ws_1', 'shopify', expect.stringMatching(/myshopify\.com$/), '548380009');
      expect(integrationService.connectStore).not.toHaveBeenCalled();
    });

    it('refuses a store another workspace holds: generic reason, nothing stored, no webhook registration', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_x' }), { status: 200 })));
      const integrationService = makeIntegrationService({ prepareStoreConnection: vi.fn(async () => 'owned_elsewhere' as const) });
      const adapter = makeAdapter();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

      const redirect = await startThenCallback(service);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=owned_elsewhere');
      expect(integrationService.connectStore).not.toHaveBeenCalled();
      expect(adapter.ensureWebhookSubscriptions).not.toHaveBeenCalled();
    });

    it('a concurrent OAuth that loses the store-ownership race is refused the same way (DB index, not the pre-check)', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_x' }), { status: 200 })));
      const integrationService = makeIntegrationService({ connectStore: vi.fn(async () => 'owned_elsewhere' as const) });
      const adapter = makeAdapter();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

      const redirect = await startThenCallback(service);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=owned_elsewhere');
      expect(adapter.ensureWebhookSubscriptions).not.toHaveBeenCalled();
    });

    it('cannot read the stable shop identity → verification_failed, nothing stored', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_x' }), { status: 200 })));
      const integrationService = makeIntegrationService();
      const adapter = makeAdapter({
        fetchShopIdentity: vi.fn(async () => {
          throw new Error('Shopify returned no recognizable shop identity.');
        }),
      });
      const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

      expect(await startThenCallback(service)).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=verification_failed');
      expect(integrationService.connectStore).not.toHaveBeenCalled();
    });

    it('a database failure while storing the connection redirects with a generic error (never a raw 500), no webhook registration', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_x' }), { status: 200 })));
      const integrationService = makeIntegrationService({
        connectStore: vi.fn(async () => {
          throw new Error('connection terminated');
        }),
      });
      const adapter = makeAdapter();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

      expect(await startThenCallback(service)).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error');
      expect(adapter.ensureWebhookSubscriptions).not.toHaveBeenCalled();
    });

    it('still stores fresh credentials when the workspace is already connected (re-authorization)', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpat_rotated' }), { status: 200 })));
      const integrationService = makeIntegrationService();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, makeAdapter(), makeLogger(), makePixel());

      const redirect = await startThenCallback(service);

      expect(integrationService.connectStore).toHaveBeenCalledWith('ws_1', 'shopify', {
        shopDomain: SHOP,
        accessToken: 'shpat_rotated',
        grantType: 'authorization_code',
      }, '548380009', 'test-store.myshopify.com');
      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=connected');
    });

    it('requests an expiring offline token (expiring=1) in the token-exchange body', async () => {
      const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
        async () => new Response(JSON.stringify({ access_token: 'shpat_new' }), { status: 200 }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      await startThenCallback(service);

      const exchangeCall = fetchMock.mock.calls.find(([url]) => url.includes('/admin/oauth/access_token'));
      expect(exchangeCall).toBeDefined();
      const [, init] = exchangeCall!;
      const sentBody = new URLSearchParams(init!.body as string);
      expect(sentBody.get('expiring')).toBe('1');
      expect(sentBody.get('client_id')).toBe(CLIENT_ID);
      expect(sentBody.get('client_secret')).toBe(CLIENT_SECRET);
      expect(sentBody.get('code')).toBe('auth-code');
    });

    it('parses refresh_token/expires_in from an expiring-token exchange response and persists the full authorization_code credential shape', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          new Response(
            JSON.stringify({
              access_token: 'shpat_new',
              refresh_token: 'shprt_new',
              expires_in: 3600,
              refresh_token_expires_in: 7776000,
              scope: 'read_customers,read_orders,read_products',
            }),
            { status: 200 },
          ),
        ),
      );
      const integrationService = makeIntegrationService();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, makeAdapter(), makeLogger(), makePixel());

      await startThenCallback(service);

      expect(integrationService.connectStore).toHaveBeenCalledWith('ws_1', 'shopify', {
        shopDomain: SHOP,
        accessToken: 'shpat_new',
        refreshToken: 'shprt_new',
        grantType: 'authorization_code',
        expiresAt: new Date(1_700_000_000_000 + 3600 * 1000).toISOString(),
        refreshTokenExpiresAt: new Date(1_700_000_000_000 + 7776000 * 1000).toISOString(),
      }, '548380009', 'test-store.myshopify.com');
    });

    it('redirects with reason=expired when state is older than the allowed window', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());
      vi.spyOn(Date, 'now').mockReturnValueOnce(1_000_000_000_000);
      const { state, cookieValue } = start(service);
      vi.spyOn(Date, 'now').mockReturnValue(1_000_000_000_000 + 11 * 60 * 1000);
      const { query, rawQuery } = signedQuery({ state });

      const redirect = await service.handleCallback(query, cookieValue, rawQuery);

      expect(redirect).toBe('http://localhost:3000/workspace/ws_1/integrations?shopify=error&reason=expired');
    });
  });

  describe('connectViaClientCredentials()', () => {
    it('rejects a malformed shop domain', async () => {
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      await expect(service.connectViaClientCredentials('ws_1', 'not-a-shop-domain')).rejects.toThrow(ValidationError);
    });

    it('throws when Shopify OAuth is not configured', async () => {
      const service = new ShopifyOAuthService(
        makeConfig({ SHOPIFY_APP_CLIENT_ID: undefined }),
        makeIntegrationService(),
        makeAdapter(),
        makeLogger(), makePixel()
      );

      await expect(service.connectViaClientCredentials('ws_1', SHOP)).rejects.toThrow('Shopify OAuth is not configured.');
    });

    it('mints a token, verifies it, and stores grantType/expiresAt through IntegrationService', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpca_new', expires_in: 86399 }), { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      const integrationService = makeIntegrationService();
      const adapter = makeAdapter();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());
      const before = Date.now();

      await service.connectViaClientCredentials('ws_1', SHOP);

      expect(fetchMock).toHaveBeenCalledWith(
        `https://${SHOP}/admin/oauth/access_token`,
        expect.objectContaining({ method: 'POST', body: `grant_type=client_credentials&client_id=${CLIENT_ID}&client_secret=${CLIENT_SECRET}` }),
      );
      expect(adapter.verifyConnection).toHaveBeenCalledWith(
        expect.objectContaining({ shopDomain: SHOP, accessToken: 'shpca_new', grantType: 'client_credentials' }),
      );
      const stored = (integrationService.connectStore as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(stored[0]).toBe('ws_1');
      expect(stored[1]).toBe('shopify');
      expect(stored[2]).toMatchObject({ shopDomain: SHOP, accessToken: 'shpca_new', grantType: 'client_credentials' });
      expect(new Date(stored[2].expiresAt).getTime()).toBeGreaterThanOrEqual(before + 86399 * 1000);
    });

    it('still stores fresh credentials when the workspace is already connected (re-running for the same store)', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpca_rotated', expires_in: 86399 }), { status: 200 })));
      const integrationService = makeIntegrationService();
      const service = new ShopifyOAuthService(makeConfig(), integrationService, makeAdapter(), makeLogger(), makePixel());

      await service.connectViaClientCredentials('ws_1', SHOP);

      expect(integrationService.connectStore).toHaveBeenCalledWith(
        'ws_1',
        'shopify',
        expect.objectContaining({ accessToken: 'shpca_rotated' }),
        '548380009',
        'test-store.myshopify.com',
      );
    });

    it('refuses a store another workspace holds with a generic conflict (no workspace details)', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpca_x', expires_in: 86399 }), { status: 200 })));
      for (const overrides of [
        { prepareStoreConnection: vi.fn(async () => 'owned_elsewhere' as const) },
        { connectStore: vi.fn(async () => 'owned_elsewhere' as const) },
      ]) {
        const adapter = makeAdapter();
        const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(overrides), adapter, makeLogger(), makePixel());
        await expect(service.connectViaClientCredentials('ws_1', SHOP)).rejects.toThrow(STORE_OWNED_ELSEWHERE_MESSAGE);
        expect(adapter.ensureWebhookSubscriptions).not.toHaveBeenCalled();
      }
    });

    it('throws when Shopify rejects the client-credentials request', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })));
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), makeAdapter(), makeLogger(), makePixel());

      await expect(service.connectViaClientCredentials('ws_1', SHOP)).rejects.toThrow('Shopify rejected the client credentials request.');
    });

    it('throws when the minted token fails post-exchange verification', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpca_new', expires_in: 86399 }), { status: 200 })));
      const adapter = makeAdapter({ verifyConnection: vi.fn(async () => false) });
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), adapter, makeLogger(), makePixel());

      await expect(service.connectViaClientCredentials('ws_1', SHOP)).rejects.toThrow('Could not verify the client-credentials token with Shopify.');
    });

    it('ensures webhook subscriptions after storing the client-credentials token', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpca_new', expires_in: 86399 }), { status: 200 })));
      const adapter = makeAdapter();
      const service = new ShopifyOAuthService(makeConfig(), makeIntegrationService(), adapter, makeLogger(), makePixel());

      await service.connectViaClientCredentials('ws_1', SHOP);

      expect(adapter.ensureWebhookSubscriptions).toHaveBeenCalledWith(expect.objectContaining({ accessToken: 'shpca_new' }), expect.any(Array));
    });

    it('throws (and marks the integration errored) when webhook registration fails on the client-credentials path', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ access_token: 'shpca_new', expires_in: 86399 }), { status: 200 })));
      const integrationService = makeIntegrationService();
      const adapter = makeAdapter({
        ensureWebhookSubscriptions: vi.fn(async () => {
          throw new Error('Access denied');
        }),
      });
      const service = new ShopifyOAuthService(makeConfig(), integrationService, adapter, makeLogger(), makePixel());

      await expect(service.connectViaClientCredentials('ws_1', SHOP)).rejects.toThrow('webhook subscriptions could not be registered');
      expect(integrationService.setSetupError).toHaveBeenCalledWith('ws_1', 'shopify', 'Webhook registration failed: Access denied');
    });
  });
});
