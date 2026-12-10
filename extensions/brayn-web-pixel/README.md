# brayn-web-pixel

BRAYN's Shopify Web Pixel extension (strict sandbox). Not deployed or registered anywhere; see `ACCEPTANCE.md`
for the development-store checks and prerequisites. `extensions/` is deliberately outside the pnpm workspace
(Shopify CLI manages it), so it has its own install.

## Reproducible checks (from the repo root)

```bash
# Typecheck against the real, pinned @shopify/web-pixels-extension types
cd extensions/brayn-web-pixel
npm install
npm run typecheck

# Unit tests (pure core; uses the frontend's vitest, no extra install needed)
cd ../../frontend
pnpm exec vitest run --root ../extensions/brayn-web-pixel
```

The pure mapping/consent logic is in `src/core.ts`; `src/index.ts` is only the Shopify `register` wiring.

## What is sent (privacy)

Page URLs and referrers are reduced to origin + path: no query string, fragment or credentials, and checkout / order / account / cart-token path tails are replaced by `[redacted]` (the page title is dropped there too). Search terms are never sent, only the result count. The server re-applies the same rules to an allowlist of fields, so a modified client cannot store more.
