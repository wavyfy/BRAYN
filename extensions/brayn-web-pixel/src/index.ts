import { register } from '@shopify/web-pixels-extension';
import { createPixel, EVENT_MAP, type PixelSettings, type ShopifyPixelEvent } from './core';

/**
 * Wires the pure core to Shopify's web pixel API (strict sandbox, web worker). Consent comes from the standard
 * `customerPrivacy` API: `init.customerPrivacy` for the initial state and `customerPrivacy.subscribe('visitorConsentCollected')`
 * for changes (the only event that API offers). Still unverified against a real store: that exact shape, and which
 * Origin the sandbox's requests carry (the ingest route does not depend on it).
 */
register(({ analytics, browser, init, settings, customerPrivacy }) => {
  // Deny until proven granted; updated whenever Shopify reports a consent change.
  let allowed = init?.customerPrivacy?.analyticsProcessingAllowed === true;
  customerPrivacy.subscribe('visitorConsentCollected', (event: { customerPrivacy?: { analyticsProcessingAllowed?: boolean } }) => {
    allowed = event.customerPrivacy?.analyticsProcessingAllowed === true;
  });

  const pixel = createPixel({
    settings: settings as PixelSettings,
    analyticsAllowed: () => allowed,
    post: async (url, body) => {
      // Shopify's documented pattern: fetch with keepalive. text/plain keeps it a CORS-simple request (no preflight);
      // the route answers with Access-Control-Allow-Origin: * so the opaque-origin sandbox can complete the call.
      try {
        await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body, keepalive: true });
      } catch {
        // The request may already have been delivered (an unreadable response rejects); sendBeacon is a last resort
        // only when the sandbox exposes it. A duplicate is harmless: the server dedupes on the event id.
        if (browser.sendBeacon) await browser.sendBeacon(url, body);
      }
    },
  });

  for (const name of Object.keys(EVENT_MAP)) {
    analytics.subscribe(name, (event) => void pixel.handle(name, event as unknown as ShopifyPixelEvent));
  }
});
