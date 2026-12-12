/**
 * Privacy filter for events that arrive through the Shopify pixel's public token. The pixel itself already minimises
 * what it sends, but its token is public, so the server never trusts the payload shape: only an allowlist of scalar
 * fields is stored, and URLs lose their query string, fragment, credentials and any checkout/order/account path tail.
 * Mirrors `extensions/brayn-web-pixel/src/core.ts` (the extension is outside this workspace and cannot import this).
 */

const MAX_TEXT = 500;
/** Path segments whose tail is an opaque capability token (checkout/order status/cart/invoice links) or account data. */
const SENSITIVE_PATH = /\/(checkouts?|orders?|account|invoices?|authentication|cart\/c|gift_cards)(\/.*)$/i;

export function sanitizePixelUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cut = value.split('#')[0]!.split('?')[0]!;
  const match = /^(https?:\/\/[^/@\s]+)(\/[^\s]*)?$/i.exec(cut); // `@` in the authority = embedded credentials: reject
  if (!match) return undefined;
  const path = (match[2] ?? '/').replace(SENSITIVE_PATH, '/$1/[redacted]');
  return `${match[1]}${path}`.slice(0, MAX_TEXT);
}

const TEXT_FIELDS: Record<string, number> = { title: 200, productId: 128, action: 16, stage: 16, currency: 8 };
const NUMBER_FIELDS = ['quantity', 'total', 'resultCount'] as const;

/** `URL` rejects some inputs the pattern above lets through (`http://a:b`); those are dropped, not a 500. */
function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

export function sanitizePixelPayload(payload: Record<string, unknown> | undefined): Record<string, unknown> {
  const input = payload ?? {};
  const out: Record<string, unknown> = {};
  const url = sanitizePixelUrl(input.url);
  if (url) out.url = url;
  // Referrer is reduced to its origin: its path/query can carry search terms or identifiers.
  // `orderId` is deliberately never stored: an order identifier would tie a public-token event to a person who may erase it.
  const referrer = sanitizePixelUrl(input.referrer);
  if (referrer) out.referrer = originOf(referrer);
  for (const [key, max] of Object.entries(TEXT_FIELDS)) {
    const value = input[key];
    if (typeof value === 'string' && value) out[key] = value.slice(0, max);
  }
  for (const key of NUMBER_FIELDS) {
    const value = input[key];
    if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
  }
  // A title can carry what the path hid (e.g. an order name): drop it wherever the URL was redacted.
  if (typeof out.url === 'string' && out.url.includes('[redacted]')) delete out.title;
  return out;
}
