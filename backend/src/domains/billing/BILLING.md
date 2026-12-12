# Billing (Razorpay, Test Mode only)

Owner-only subscriptions for Starter, Growth and Pro, billed monthly, quarterly (10% off) or yearly (20% off).
Merchants pay their AI provider directly with their own keys; BRAYN bills no AI tokens.

## Switches (all off by default)

| Variable | Effect |
| --- | --- |
| `BRAYN_BILLING_PAYMENTS=test` | Allows calls to Razorpay. Only `rzp_test_` key ids are accepted; there is no live value. |
| `BRAYN_BILLING_CATALOG` | Monthly base price (paise) and limits per tier. No price, no purchase. |
| `BRAYN_BILLING_ENFORCEMENT=true` | Turns entitlement checks on. Nothing calls them yet (see `ENFORCEMENT.md`). |
| `BRAYN_BILLING_UI=true` (frontend) | Shows Settings → Plan and billing. |
| `BRAYN_BILLING_ADMIN_SECRET` | Operator secret for complimentary codes and reconciliation. |

## Before first use

1. Apply migration `0058_billing.sql` to that environment's database. It only adds tables.
2. In the Razorpay dashboard, Test Mode: enable Subscriptions, create API keys, and add a webhook to
   `<backend>/api/v1/billing/webhooks/razorpay` with a secret, subscribed to the `subscription.*` events.
3. Set the variables above and `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.

## Behaviour

- Access: `active` or `pending` (Razorpay retrying a failed charge). `halted`, `paused`, `cancelled` give none.
- Cancelling an active subscription takes effect at the end of the paid period.
- A webhook only triggers a fresh fetch from Razorpay; "Refresh status" and `reconcile` do the same by hand.
- No lock or database connection is held while Razorpay is called. A fetched state is written only if the row has not
  changed since before the fetch; one live subscription per workspace is enforced by a unique index.
- Owner actions run one at a time per workspace in each server process. A checkout that loses the slot cancels the
  Razorpay subscription it created.
- Razorpay subscriptions give access only where test payments are on and `BRAYN_ENV` is `development`. Change this
  before live payments exist.
- A `payment_without_access` row in `billing_audit_log` means Razorpay captured, or holds as authorised, a payment on a
  subscription that gives no access. One row per payment. Nothing alerts on it yet: refund or release it from the
  Razorpay dashboard, and check its current state there first. Found on cancel or abandon, on subscription and payment
  webhooks (a payment event is traced through its invoice), and by `POST /internal/billing/reconcile`, which rechecks
  checkouts created in the last 30 days that closed unpaid. Concurrent detection can write a duplicate row.
- Payment history is read from Razorpay, not stored. Every change is written to `billing_audit_log`.
- Nothing here blocks reading data, ingestion, erasure, redaction or disconnecting.

## Complimentary access (operator)

A code is shown once, works only for the workspaces it names, and ends after `accessDays`.

```bash
curl -X POST "$BACKEND/api/v1/internal/billing/coupons" \
  -H "Authorization: Bearer $BRAYN_BILLING_ADMIN_SECRET" -H 'Content-Type: application/json' \
  -d '{"tier":"pro","workspaceIds":["<uuid>"],"maxRedemptions":1,"redeemByDays":7,"accessDays":90}'

curl -X POST "$BACKEND/api/v1/internal/billing/coupons/<id>/revoke" -H "Authorization: Bearer $BRAYN_BILLING_ADMIN_SECRET"
curl -X POST "$BACKEND/api/v1/internal/billing/reconcile" -H "Authorization: Bearer $BRAYN_BILLING_ADMIN_SECRET"
```
