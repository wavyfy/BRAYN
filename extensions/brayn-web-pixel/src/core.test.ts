import { describe, expect, it, vi } from 'vitest';
import { createPixel, toBraynEvent, type ShopifyPixelEvent } from './core';

const settings = { apiBase: 'https://api.test', workspaceId: 'ws_1', pixelToken: 'pt_1' };
const event: ShopifyPixelEvent = {
  id: 'evt-1',
  clientId: 'client-1',
  timestamp: '2026-12-10T10:00:00.000Z',
  context: { document: { location: { href: 'https://shop.test/p' }, title: 'P', referrer: 'https://g.test' } },
};

describe('toBraynEvent', () => {
  it('maps a page view using Shopify’s own ids — no id is generated or stored', () => {
    expect(toBraynEvent('page_viewed', event)).toMatchObject({
      visitorId: 'client-1',
      eventId: 'evt-1',
      eventType: 'page_view',
      sessionId: 'client-1-20261210',
      payload: { url: 'https://shop.test/p', referrer: 'https://g.test' },
    });
  });

  it('never forwards checkout PII (email, phone, address)', () => {
    const mapped = toBraynEvent('checkout_completed', {
      ...event,
      data: { checkout: { email: 'jane@example.com', phone: '+911234567890', shippingAddress: { city: 'X' }, totalPrice: { amount: 9 }, currencyCode: 'INR', order: { id: 'o1' } } },
    });
    const json = JSON.stringify(mapped);
    expect(json).not.toContain('jane@example.com');
    expect(json).not.toContain('+911234567890');
    expect(json).not.toContain('shippingAddress');
    expect(mapped?.payload).toMatchObject({ stage: 'completed', total: 9, currency: 'INR' });
    expect(mapped?.payload).not.toHaveProperty('orderId');
  });

  it('drops unknown events and events without safe ids', () => {
    expect(toBraynEvent('some_other_event', event)).toBeNull();
    expect(toBraynEvent('page_viewed', { ...event, clientId: 'bad id!' })).toBeNull();
    expect(toBraynEvent('page_viewed', { ...event, id: undefined })).toBeNull();
  });
});

describe('event field paths follow Shopify’s published event types', () => {
  it('never sends search terms (they can hold PII); only the result count', () => {
    const payload = toBraynEvent('search_submitted', { ...event, data: { searchResult: { query: 'jane@example.com', productVariants: [{}, {}] } } })!.payload;
    expect(JSON.stringify(payload)).not.toContain('jane');
    expect(payload).toMatchObject({ resultCount: 2 });
    expect(payload).not.toHaveProperty('query');
  });

  it('F2: strips query strings, fragments, credentials and checkout/order tokens from url and referrer', () => {
    const href = (h: string, referrer = 'https://google.test/search?q=secret#x') =>
      toBraynEvent('page_viewed', { ...event, context: { document: { location: { href: h }, title: 'T', referrer } } })!.payload;
    expect(href('https://shop.test/products/a?utm_source=x&token=abc#frag')).toMatchObject({ url: 'https://shop.test/products/a', referrer: 'https://google.test' });
    expect(href('https://shop.test/checkouts/cn/TOKEN123/en-us?key=k')).toMatchObject({ url: 'https://shop.test/checkouts/[redacted]', title: undefined });
    expect(href('https://shop.test/69/orders/abcdef/authenticate?key=1').url).toBe('https://shop.test/69/orders/[redacted]');
    expect(href('https://shop.test/account/orders/1').url).toBe('https://shop.test/account/[redacted]');
    expect(href('https://user:pw@shop.test/x').url).toBeUndefined();
    expect(JSON.stringify(href('https://shop.test/a?email=jane@x.test'))).not.toContain('jane');
  });
  it('reads product and cart ids from productVariant / cartLine.merchandise', () => {
    expect(toBraynEvent('product_viewed', { ...event, data: { productVariant: { id: 'v1', product: { id: 'p1' } } } })?.payload).toMatchObject({ productId: 'p1' });
    expect(toBraynEvent('product_added_to_cart', { ...event, data: { cartLine: { quantity: 2, merchandise: { id: 'v1', product: { id: 'p1' } } } } })?.payload).toMatchObject({ productId: 'p1', quantity: 2 });
  });
});

describe('payload bounds', () => {
  it('clips long free text and coerces odd types so one event never exceeds the server’s 4 KB payload cap', () => {
    const long = 'x'.repeat(5000);
    const mapped = toBraynEvent('page_viewed', { ...event, context: { document: { location: { href: `https://shop.test/?q=${long}` }, title: long, referrer: long } } })!;
    expect(Buffer.byteLength(JSON.stringify(mapped.payload))).toBeLessThan(1500);
    const cart = toBraynEvent('product_added_to_cart', { ...event, data: { cartLine: { quantity: 'two', merchandise: { id: 12345 } } } })!;
    expect(cart.payload).toMatchObject({ productId: '12345' });
    expect(cart.payload.quantity).toBeUndefined();
  });
});

describe('createPixel consent handling', () => {
  const make = (allowed: () => boolean, s = settings) => {
    const post = vi.fn(async () => undefined);
    return { post, pixel: createPixel({ settings: s, analyticsAllowed: allowed, post }) };
  };

  it('denied: sends nothing', async () => {
    const { pixel, post } = make(() => false);
    await expect(pixel.handle('page_viewed', event)).resolves.toBe(false);
    expect(post).not.toHaveBeenCalled();
  });

  it('granted: sends once to the workspace endpoint as text/plain JSON', async () => {
    const { pixel, post } = make(() => true);
    await expect(pixel.handle('page_viewed', event)).resolves.toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0]![0]).toBe('https://api.test/api/v1/workspaces/ws_1/website-events/pixel');
  });

  it('puts the token in the body, never in the URL', async () => {
    const { pixel, post } = make(() => true);
    await pixel.handle('page_viewed', event);
    const [url, body] = post.mock.calls[0]! as unknown as [string, string];
    expect(url).not.toContain('pt_1');
    expect(JSON.parse(body)).toMatchObject({ token: 'pt_1', eventId: 'evt-1', eventType: 'page_view' });
  });

  it('withdrawn: stops sending immediately, granted again resumes', async () => {
    let allowed = true;
    const { pixel, post } = make(() => allowed);
    await pixel.handle('page_viewed', event);
    allowed = false;
    await pixel.handle('page_viewed', { ...event, id: 'evt-2' });
    allowed = true;
    await pixel.handle('page_viewed', { ...event, id: 'evt-3' });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('treats anything but boolean true as denied, and an unconfigured pixel sends nothing', async () => {
    const { pixel, post } = make(() => 'yes' as unknown as boolean);
    await expect(pixel.handle('page_viewed', event)).resolves.toBe(false);
    const unconfigured = make(() => true, { apiBase: 'https://api.test' });
    await expect(unconfigured.pixel.handle('page_viewed', event)).resolves.toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect(unconfigured.post).not.toHaveBeenCalled();
  });

  it('a failing send never throws into the storefront', async () => {
    const pixel = createPixel({ settings, analyticsAllowed: () => true, post: async () => { throw new Error('offline'); } });
    await expect(pixel.handle('page_viewed', event)).resolves.toBe(false);
  });
});
