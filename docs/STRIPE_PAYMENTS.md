# Stripe SANDBOX payments: official profile badge (Assignment 8)

A signed-in user can buy NiviBox's **official profile badge** with a Stripe
**sandbox** payment. Every checkout attempt and its outcome is stored in
PostgreSQL, and admins get a protected Payments page.

> **Sandbox only.** No real money and no real cards. Only Stripe's published
> test cards are used (e.g. `4242 4242 4242 4242`). The server **refuses to
> start** with a live key (`sk_live_…` / `rk_live_…`).
>
> The badge is a **purchased app feature**. The UI labels it "purchased app
> badge" and never claims identity verification.

## 1. Test environment

Stripe live payments are not available in Pakistan, and account onboarding
blocked the dashboard sandbox, so this uses Stripe's documented **anonymous
sandbox** created with the official Stripe CLI:

```powershell
stripe sandbox create --email <you>
```

It prints sandbox API keys and a claim URL; the sandbox expires after 7 days
unless claimed (`stripe sandboxes claim`). The CLI stays logged in to that
sandbox, so `stripe listen`, `stripe trigger` and `stripe refunds create` all
work against it.

**Chosen test price: 500 minor units USD = USD 5.00** (`BADGE_PRICE_MINOR=500`,
`BADGE_CURRENCY=USD`). USD is supported by every Stripe sandbox and 500 cents
is above Stripe's 50-cent minimum. The price exists only on the server
(`config/stripe.js`); the browser never sends an amount.

## 2. Setup

1. `npm install` (adds the `stripe` SDK).
2. Run the migration once:
   `psql -U postgres -d <db> -v ON_ERROR_STOP=1 -f migrations/011_stripe_badge_payments.sql`
   (undo: `011_stripe_badge_payments.down.sql`). The server refuses to start
   without the three new tables.
3. In `backend/.env` (never in the frontend, never committed):
   ```
   STRIPE_SECRET_KEY=sk_test_...        # from `stripe sandbox create`
   STRIPE_WEBHOOK_SECRET=whsec_...      # printed by `stripe listen` (step 4)
   BADGE_PRICE_MINOR=500
   BADGE_CURRENCY=USD
   ```
4. Forward Stripe's webhooks to the local API (keep this terminal open):
   ```powershell
   stripe listen --forward-to localhost:5000/api/payments/stripe/webhook --events checkout.session.completed,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed,checkout.session.expired,payment_intent.payment_failed,charge.refunded
   ```
   It prints `Your webhook signing secret is whsec_…`. Put that in
   `STRIPE_WEBHOOK_SECRET` and restart the API. The secret stays in the local
   `.env` only (redact it in screenshots).
5. `npm run dev` in `backend`, `npm run dev` in `frontend`.

On startup the API logs `Stripe SANDBOX payments enabled: official badge = 500 minor units USD.` — never the key.

## 3. Database (migration 011)

| Table | Purpose |
| --- | --- |
| `payment_transactions` | One row per Checkout Session / attempt. `amount_minor` (bigint cents), `currency` (ISO `char(3)`), `status`, unique `stripe_checkout_session_id` and `stripe_payment_intent_id`, `refunded_minor`, `paid_at`, `refunded_at`, `failure_code`/`failure_message`, `created_at`/`updated_at` (timestamptz). |
| `stripe_webhook_events` | Every verified event processed: Stripe event id (PK = dedupe), type, linked transaction, `outcome`, `processed_at`. No payloads. |
| `user_badges` | Entitlement. PK `(user_id, badge_type)`, unique `payment_transaction_id`, `granted_at`, `revoked_at`. |

Indexes: `(user_id, created_at DESC)`, `(status, created_at DESC)`,
`(created_at DESC)`, and a **partial unique index allowing one `pending` row
per user and product**.

Constraints enforce: amount > 0, upper-case 3-letter currency, known
statuses, `0 ≤ refunded_minor ≤ amount_minor`, paid rows have `paid_at`, and
status/refund consistency (`refunded` ⇔ fully refunded). All foreign keys to
`users` are `ON DELETE RESTRICT`, so the ledger survives account changes.
`users.id` is `integer` in this schema, so `user_id` columns are `integer`
(transaction ids are `bigint`).

Not stored anywhere: card numbers, CVC, card brand/last4, raw webhook bodies,
Stripe customer objects. `audit_logs` is **not** used as the payment ledger.

### Status machine

```
pending ──checkout.session.completed (paid) / async_payment_succeeded──▶ paid ──charge.refunded (partial)──▶ partially_refunded
   │                                                                     │                                        │
   ├─checkout.session.expired──▶ expired                                 └──────────charge.refunded (full)────────┴──▶ refunded (badge revoked)
   ├─checkout.session.async_payment_failed──▶ failed
   └─payment_intent.payment_failed──▶ stays pending, failure_code/message recorded (Checkout lets the user retry)
```

* A paid row never goes back to pending/failed/expired (late `expired` or
  `async_payment_failed` events are recorded as `no_change`).
* A verified paid event for a `failed`/`expired` row is still honoured (the
  money was received).
* **Partial refund policy:** status `partially_refunded`, `refunded_minor`
  updated, **badge kept** (treated as a goodwill discount). **Full refund:**
  status `refunded`, badge revoked. `amount_refunded` on the charge is
  cumulative, so repeated or out-of-order refund events cannot double-count.
* After a full refund the user may buy again; the same `user_badges` row is
  re-activated and points at the new payment.

## 4. API contract

All responses use the usual envelope `{ success, data, meta? }` /
`{ success: false, error: { code, message, details? } }`.

### `POST /api/payments/badge/checkout` (signed in)

Body: ignored entirely (`validateBody({})` strips every field — amount,
currency, product or user id from the browser never reach the code).

| Result | Meaning |
| --- | --- |
| `201 { transaction, checkoutUrl, reused: false }` | New pending row + new Stripe Checkout Session (`mode=payment`, server price, `client_reference_id=<user id>`, metadata `transaction_id`, `user_id`, `product_code`, idempotency key `nivibox-checkout-tx-<row id>`, expires after `CHECKOUT_TTL_MINUTES`). |
| `200 { …, reused: true }` | The user already has an open checkout: the **same** session URL is returned (repeat clicks / several tabs). |
| `409 BADGE_ALREADY_ACTIVE` | The user already has the badge. |
| `409 PAYMENT_PROCESSING` | The previous session is complete; waiting for the webhook. |
| `502 PAYMENT_PROVIDER_ERROR` | Stripe failed; the attempt is stored as `failed` (`checkout_create_failed`). |
| `503 PAYMENTS_NOT_CONFIGURED` | No `STRIPE_SECRET_KEY`. |

Clicks are serialised per user with a PostgreSQL advisory lock; an open
session close to expiry is expired at Stripe and replaced.

### `GET /api/payments/me?limit&offset` (signed in)

```json
{ "data": {
    "offer": { "productCode": "official_badge", "name": "…", "description": "…", "amountMinor": 500, "currency": "USD", "sandbox": true, "enabled": true },
    "badge": { "type": "official_badge", "active": true, "grantedAt": "…", "revokedAt": null, "transactionId": 12 },
    "transactions": [{ "id": 12, "productCode": "official_badge", "amountMinor": 500, "currency": "USD", "status": "paid",
                       "refundedMinor": 0, "createdAt": "…", "paidAt": "…", "refundedAt": null,
                       "failureCode": null, "failureMessage": null, "stripeCheckoutSessionId": "cs_test_…" }] },
  "meta": { "total": 1, "limit": 20, "offset": 0 } }
```

### `POST /api/payments/stripe/webhook` (Stripe only)

Mounted in `app.js` **before** `cors`, `express.json()` and `checkOrigin`,
with `express.raw({ type: "application/json" })`. No cookie; the
`Stripe-Signature` header is verified against the raw body with
`STRIPE_WEBHOOK_SECRET` (5-minute tolerance). Missing/forged/altered/old →
`400 WEBHOOK_SIGNATURE_INVALID`, nothing stored. Valid → `200 { received: true, duplicate }`.

Handled: `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
`checkout.session.async_payment_failed`, `checkout.session.expired`,
`payment_intent.payment_failed`, `charge.refunded`. Other types are recorded
as `ignored_event_type`.

Each event runs in **one PostgreSQL transaction**: insert the event id
(`ON CONFLICT DO NOTHING` → duplicate), lock the transaction row
(`FOR UPDATE`), check that session id, transaction id, user, product,
amount, currency and `payment_status=paid` all match, mark paid, and grant the
badge. If anything fails, the whole transaction rolls back and Stripe retries.
A session that does not match (e.g. from `stripe trigger`) grants nothing
(`unmatched_session` / `rejected_mismatch`). If a second payment ever
succeeds while the badge is already active, it is marked paid and refunded
automatically (`duplicate_payment_refunding`), never double-granted.

### `GET /api/admin/payments` (admin)

Behind `authenticate` + `requireAdmin` (router-wide): anonymous 401, normal
user **403 `ADMIN_REQUIRED`**. `Cache-Control: private, no-store`.

Query: `status` (one of `pending, paid, failed, expired, partially_refunded, refunded`),
`from`, `to` (`YYYY-MM-DD`, inclusive, database time zone), `userId`, `limit`
(1–100), `offset`. Invalid values → `400 VALIDATION_ERROR`.

Each item: `id, user { id, name, email }, productCode, amountMinor, currency,
status, refundedMinor, netMinor, createdAt, updatedAt, paidAt, refundedAt,
failureCode, failureMessage, stripeCheckoutSessionId, stripePaymentIntentId, badgeActive`.

`meta = { total, limit, offset, filters, summary }` where `summary` covers
**all** rows matching the filters: `{ sandbox: true, paidCount, byCurrency: [{ currency, paidCount, grossMinor, refundedMinor, netMinor, pendingCount, failedCount, expiredCount, refundedCount, partiallyRefundedCount }] }`.
Paid = rows whose payment succeeded (`paid`, `partially_refunded`,
`refunded`); net = gross − refunded.

### `GET /api/admin/payments/:id` (admin)

`{ payment }` = the item above + `checkoutExpiresAt` + `events: [{ eventId, type, outcome, processedAt }]`.

### Profiles

`GET /api/users/:id` now includes `officialBadge: boolean` (active badge).

## 5. Tests

`npm test` includes `tests/payments.test.js` (25 tests, fake Stripe client,
real signature checks with the Stripe SDK):

* server price used, browser amount/currency/user id ignored;
* 10 simultaneous clicks → one session, one pending row;
* forged / missing / wrong-secret / altered / 1-hour-old signatures → 400, nothing stored;
* success via webhook only (user never returns) → paid + badge + profile flag;
* duplicate delivery → applied once; late events don't regress paid;
* amount / currency / user / product mismatch → not fulfilled;
* decline, expiry, async failure and async success;
* partial refund (badge kept), full refund (badge revoked), duplicate/stale refund events, re-purchase;
* second payment while active → auto-refund, original badge kept;
* admin list/detail, filters validation, 401/403 for non-admins.

## 6. Manual sandbox test plan (evidence)

Run `stripe listen …` (section 2) and both apps. Use **test cards only**:

| Case | How | Expect |
| --- | --- | --- |
| Success | Profile → *Buy official badge (sandbox)* → card `4242 4242 4242 4242`, any future date, any CVC | Result page "Payment confirmed"; row `paid`; badge on profile; admin row Paid |
| Decline | Card `4000 0000 0000 0002` | Stripe shows decline; row stays `pending` with `failure_code=generic_decline`; profile "Declined (checkout still open)"; no badge |
| Cancel | Click ← back on Checkout | Result page "canceled"; later `checkout.session.expired` → `expired` |
| Expire now | `stripe checkout sessions expire cs_test_…` | Row `expired`, no badge |
| Never returns | Pay, then close the tab before the redirect | Badge still granted by the webhook |
| Duplicate delivery | `stripe events resend evt_…` | Log says `duplicate`; one event row, one badge |
| Full refund | `stripe refunds create --payment-intent pi_…` | Row `refunded`, `refunded_minor=500`, badge removed, admin net reduced |
| Forged webhook | `curl -X POST localhost:5000/api/payments/stripe/webhook -H "Stripe-Signature: t=1,v1=bad" -d "{}"` | 400 `WEBHOOK_SIGNATURE_INVALID` |
| Non-admin | Call `GET /api/admin/payments` with a normal user's cookie | 403 |

Verify each case with:

```sql
SELECT id, user_id, amount_minor, currency, status, refunded_minor, paid_at, failure_code,
       stripe_checkout_session_id, stripe_payment_intent_id
FROM payment_transactions ORDER BY id DESC LIMIT 5;
SELECT * FROM user_badges ORDER BY granted_at DESC LIMIT 5;
SELECT stripe_event_id, event_type, outcome, payment_transaction_id FROM stripe_webhook_events ORDER BY processed_at DESC LIMIT 10;
```

Screenshots for the hand-off (redact keys, `whsec_…`, emails): Stripe test
payment, matching PostgreSQL row, profile badge, admin portal row.
