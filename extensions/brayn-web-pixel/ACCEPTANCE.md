# BRAYN Web Pixel — development-store acceptance checklist

Status: NOT run. Nothing here has been executed against Shopify. Needs explicit approval for every step marked (approval).

## Prerequisites
1. A Shopify **development** store and a **development** app registration for BRAYN (never the production app). (approval)
   `shopify.app.toml` in the repo root is the **production** app (production redirect URLs and compliance webhook). Link
   the dev app to a separate config with `shopify app config link` (creates `shopify.app.<name>.toml`) and pass
   `--config <name>` to every CLI command, so nothing is ever deployed to the production app. Shopify CLI is not
   installed on the founder's machine yet.
2. Backend on a dev deployment with a **disposable** database. `SHOPIFY_WEB_PIXEL_ENABLED=true` on that backend only; `BACKEND_URL` must be the public HTTPS URL of that backend. (approval — config change)
3. Add `write_pixels,read_customer_events` to `scopes` in `shopify.app.toml` (NOT done in this branch — provider scopes were left untouched on purpose) and run `shopify app deploy` of this extension to the dev app only; the CLI adds the extension `uid`. The deployed `scopes` must match what the backend requests at OAuth (`SHOPIFY_OAUTH_SCOPES` + pixel scopes when the flag is on). (approval — Shopify registration/scopes)
4. Install (or reinstall, to re-consent to the new scopes) the dev app on the dev store through BRAYN's Connect Shopify flow.

## Must verify (each is unverified today)
| # | Check | Pass when |
|---|---|---|
| 1 | Auto-provision on fresh install | Integrations card shows "Installed on your store"; Shopify admin > Settings > Customer events lists "BRAYN Tracking" |
| 2 | `webPixelCreate` settings (JSON object, verified against Shopify docs; real store pending) and whether the offline token satisfies "user access permission" | No user error; settings (`apiBase`, `workspaceId`, `pixelToken`) visible to the pixel |
| 3 | `init.customerPrivacy` / `customerPrivacy.subscribe('visitorConsentCollected')` shapes | Pixel's `allowed` flag follows the banner (log once in a dev build, then remove the log) |
| 4 | Strict-sandbox delivery | `fetch` keepalive POST (text/plain, no preflight) reaches `/website-events/pixel`; response readable (ACAO `*`); events appear in BRAYN |
| 5 | Is `browser.sendBeacon` exposed? | Only matters as fallback; record the answer |
| 6 | Consent-required market (EEA/UK) | Declining analytics: **zero** requests to BRAYN. Accepting: events flow. Withdrawing: events stop |
| 7 | Non-consent market | Events flow without a banner |
| 8 | Each standard event | page_viewed, product_viewed, search_submitted, product_added_to_cart, checkout_started, checkout_completed arrive once each, no PII (email/phone/address) in stored payload |
| 9 | Dedupe | Reload / replay the same event id -> one row |
| 10 | Legacy transition | Store with the manual snippet: both active -> click "Switch to the BRAYN pixel" -> snippet requests answered `paused`, counts not doubled; "Turn off pixel" -> snippet counts again |
| 11 | Failure paths | Remove scope -> "Setup failed" with the scope message and tracking unchanged; retry after reconnect succeeds |
| 12 | Uninstall | App uninstall -> pixel token revoked (old token gets 401), pixel gone from Customer events; reinstall -> NEW token |
| 13 | Token not in logs | Search the backend + Render logs for the token value: absent |
| 14 | Existing merchants untouched | A second pre-existing workspace with a snippet is unchanged until its owner clicks the switch |
| 15 | Re-authorisation | Turn the pixel off, then reconnect Shopify: the pixel stays off (no auto-provision) |
| 16 | Kill switch | Set `SHOPIFY_WEB_PIXEL_ENABLED=false` with the pixel on: pixel events get 401, the snippet counts again, the card still offers "Turn off pixel" |
| 17 | Request Origin | Record the `Origin` header the strict sandbox sends. If stable, bind it on the pixel route; otherwise keep the documented quota-abuse risk |
| 18 | Admin API shapes | `WebPixelInput.settings` as an object vs a JSON string; `webPixelUpdate` on a deleted id returns a `NOT_FOUND` user error (then the code re-creates) or a top-level error |
| 19 | Least privilege | Whether `read_customer_events` is actually required; drop it if not |

## Known limits to record, not fix
- The pixel token is public by nature: it proves a caller knows the token, **not** that Shopify sent the event. Stored events carry `authenticity: unverified_public_token`. Rotate by turning the pixel off and on.
- Identity linking (email -> customer) is not available from the pixel; it stays on the signed snippet path.
- The pixel's session id is visitor-day approximated (Shopify gives none).
