import { describe, expect, it } from 'vitest';
import { sanitizePixelPayload, sanitizePixelUrl } from './pixel-payload';

describe('sanitizePixelUrl', () => {
  it.each([
    ['https://shop.test/products/a?utm=1&email=jane@x.test#f', 'https://shop.test/products/a'],
    ['https://shop.test', 'https://shop.test/'],
    ['https://shop.test/checkouts/cn/TOKEN/en?key=1', 'https://shop.test/checkouts/[redacted]'],
    ['https://shop.test/12/orders/abc/authenticate', 'https://shop.test/12/orders/[redacted]'],
    ['https://shop.test/cart/c/TOKEN?key=1', 'https://shop.test/cart/c/[redacted]'],
    ['https://shop.test/account/addresses', 'https://shop.test/account/[redacted]'],
  ])('%s -> %s', (input, expected) => expect(sanitizePixelUrl(input)).toBe(expected));

  it('rejects non-http(s), embedded credentials and non-strings', () => {
    expect(sanitizePixelUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizePixelUrl('https://u:p@shop.test/')).toBeUndefined();
    expect(sanitizePixelUrl(42)).toBeUndefined();
  });
});

describe('sanitizePixelPayload', () => {
  it('keeps only allowlisted scalar fields; query text, emails and unknown keys never reach storage', () => {
    const out = sanitizePixelPayload({
      url: 'https://shop.test/p?token=t',
      referrer: 'https://g.test/search/deep?q=a',
      orderId: '5551234',
      title: 'Product',
      query: 'jane@example.com',
      email: 'jane@example.com',
      signature: 'sig',
      productId: '99',
      quantity: 2,
      total: 10.5,
      currency: 'USD',
      resultCount: 3,
      nested: { a: 1 },
      source: 'spoofed',
      authenticity: 'verified',
    });
    expect(out).toEqual({ url: 'https://shop.test/p', referrer: 'https://g.test', title: 'Product', productId: '99', quantity: 2, total: 10.5, currency: 'USD', resultCount: 3 });
  });

  it('drops the title where the url was redacted, and ignores wrongly typed values', () => {
    expect(sanitizePixelPayload({ url: 'https://shop.test/checkouts/cn/T', title: 'Order #1001 for Jane' })).toEqual({ url: 'https://shop.test/checkouts/[redacted]' });
    expect(sanitizePixelPayload({ quantity: '2', total: Number.NaN, productId: 5 })).toEqual({});
    expect(sanitizePixelPayload(undefined)).toEqual({});
  });
  it('drops a referrer the URL parser rejects instead of failing, and redacts gift card links', () => {
    expect(sanitizePixelPayload({ referrer: 'http://a:b' })).toEqual({});
    expect(sanitizePixelUrl('https://shop.test/gift_cards/abc123')).toBe('https://shop.test/gift_cards/[redacted]');
  });
});
