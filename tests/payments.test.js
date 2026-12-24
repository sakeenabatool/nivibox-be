/**
 * Assignment 8: Stripe SANDBOX payments for the official profile badge.
 *
 * Stripe itself is replaced by a fake client (no network, no money). Webhook
 * events are signed with the REAL Stripe SDK (generateTestHeaderString) and
 * verified by the app exactly as in production, with a test-only secret.
 */
const crypto = require("crypto");
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const Stripe = require("stripe");

const { setup, errorCode, keysOf } = require("./helpers");
const { setStripeClient } = require("../services/stripeClient");

const WEBHOOK_SECRET = "whsec_test_only_secret_for_node_tests_123";
const WEBHOOK = "/api/payments/stripe/webhook";

/** In-memory stand-in for the parts of the Stripe SDK the app uses. */
function createFakeStripe() {
    const sessions = new Map();
    const byKey = new Map();
    const calls = { create: [], retrieve: 0, expire: 0, refunds: [] };
    let counter = 0;
    let failNextCreate = false;

    return {
        calls,
        sessions,
        failNextCreate() { failNextCreate = true; },
        checkout: {
            sessions: {
                async create(params, options = {}) {
                    calls.create.push({ params, options });
                    if (failNextCreate) {
                        failNextCreate = false;
                        const err = new Error("api down");
                        err.type = "StripeAPIError";
                        throw err;
                    }
                    if (options.idempotencyKey && byKey.has(options.idempotencyKey)) return byKey.get(options.idempotencyKey);
                    counter += 1;
                    const id = `cs_test_fake_${Date.now()}_${counter}`;
                    const item = params.line_items[0].price_data;
                    const session = {
                        id,
                        object: "checkout.session",
                        url: `https://checkout.stripe.com/c/pay/${id}`,
                        mode: params.mode,
                        status: "open",
                        payment_status: "unpaid",
                        amount_total: item.unit_amount * params.line_items[0].quantity,
                        currency: item.currency,
                        client_reference_id: params.client_reference_id,
                        metadata: params.metadata,
                        expires_at: params.expires_at,
                        payment_intent: null
                    };
                    sessions.set(id, session);
                    if (options.idempotencyKey) byKey.set(options.idempotencyKey, session);
                    return session;
                },
                async retrieve(id) {
                    calls.retrieve += 1;
                    const s = sessions.get(id);
                    if (!s) throw Object.assign(new Error("No such session"), { type: "StripeInvalidRequestError" });
                    return s;
                },
                async expire(id) {
                    calls.expire += 1;
                    const s = sessions.get(id);
                    if (!s || s.status !== "open") throw Object.assign(new Error("not open"), { type: "StripeInvalidRequestError" });
                    s.status = "expired";
                    s.url = null;
                    return s;
                }
            }
        },
        refunds: {
            async create(params, options) {
                calls.refunds.push({ params, options });
                return { id: `re_test_${calls.refunds.length}`, status: "succeeded" };
            }
        }
    };
}

let ctx, fake, A, B, C, D, E, ADMIN;

const evtId = () => `evt_test_${crypto.randomBytes(8).toString("hex")}`;
const sign = (payload, secret = WEBHOOK_SECRET) => Stripe.webhooks.generateTestHeaderString({ payload, secret });

/** Sends a signed (or deliberately badly signed) webhook delivery. */
function deliver(event, { secret, signature, tamper } = {}) {
    const payload = JSON.stringify(event);
    const header = signature !== undefined ? signature : sign(payload, secret);
    const body = tamper ? payload.replace(/"amount_total":\d+/, "\"amount_total\":1") : payload;
    const headers = header === null ? {} : { "Stripe-Signature": header };
    return ctx.api("POST", WEBHOOK, { rawBody: body, headers, origin: null });
}

/** A Stripe event for a fake session, as Stripe would send it after payment. */
function sessionEvent(type, session, overrides = {}) {
    return {
        id: evtId(),
        object: "event",
        type,
        created: Math.floor(Date.now() / 1000),
        data: {
            object: {
                ...session,
                status: type === "checkout.session.expired" ? "expired" : "complete",
                payment_status: type === "checkout.session.completed" || type === "checkout.session.async_payment_succeeded" ? "paid" : "unpaid",
                payment_intent: `pi_test_${session.id}`,
                ...overrides
            }
        }
    };
}

const checkout = (user, body) => ctx.api("POST", "/api/payments/badge/checkout", { cookie: user.cookie, body: body || {} });
const myPayments = (user) => ctx.api("GET", "/api/payments/me", { cookie: user.cookie });
const txRow = async (id) => (await ctx.db.query("SELECT * FROM payment_transactions WHERE id = $1", [id])).rows[0];
const badgeRow = async (userId) => (await ctx.db.query("SELECT * FROM user_badges WHERE user_id = $1", [userId])).rows[0];
const sessionOf = (res) => fake.sessions.get(res.json.data.transaction.stripeCheckoutSessionId);

/** Checkout + a signed checkout.session.completed: the full happy path. */
async function buyBadge(user) {
    const res = await checkout(user);
    assert.equal(res.status, 201, res.text);
    const session = sessionOf(res);
    const paid = await deliver(sessionEvent("checkout.session.completed", session));
    assert.equal(paid.status, 200, paid.text);
    return { txId: res.json.data.transaction.id, session };
}

before(async () => {
    ctx = await setup();
    fake = createFakeStripe();
    setStripeClient(fake, WEBHOOK_SECRET);
    A = await ctx.createUser("pay-a");
    B = await ctx.createUser("pay-b");
    C = await ctx.createUser("pay-c");
    D = await ctx.createUser("pay-d");
    E = await ctx.createUser("pay-e");
    ADMIN = await ctx.createUser("pay-admin");
    await ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [ADMIN.id]);
});

after(async () => {
    setStripeClient(null);
    const leaks = ctx.findLeaks();
    await ctx.teardown();
    assert.equal(leaks.length, 0, "no password or session material in any response");
});

describe("1. Offer and access", () => {
    test("GET /api/payments/me shows the SERVER price and an inactive badge", async () => {
        const res = await myPayments(A);
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        const { offer, badge, transactions } = res.json.data;
        assert.equal(offer.productCode, "official_badge");
        assert.equal(offer.amountMinor, 500);
        assert.equal(offer.currency, "USD");
        assert.equal(offer.sandbox, true);
        assert.equal(badge.active, false);
        assert.deepEqual(transactions, []);
        assert.deepEqual(keysOf(res.json.meta), ["limit", "offset", "total"]);
    });

    test("signed-out users get 401 on the user payment routes", async () => {
        assert.equal((await ctx.api("POST", "/api/payments/badge/checkout", { body: {} })).status, 401);
        assert.equal((await ctx.api("GET", "/api/payments/me")).status, 401);
    });

    test("no client endpoint can mark a payment paid or grant a badge", async () => {
        for (const [method, url] of [
            ["POST", "/api/payments/me"], ["PUT", "/api/payments/me"], ["PATCH", "/api/payments/badge"],
            ["POST", "/api/payments/badge/grant"], ["POST", "/api/payments/1/confirm"], ["PUT", "/api/users/me/badge"]
        ]) {
            const res = await ctx.api(method, url, { cookie: A.cookie, body: { status: "paid" } });
            assert.equal(res.status, 404, `${method} ${url}`);
        }
        assert.equal(await badgeRow(A.id), undefined);
    });
});

describe("2. Checkout", () => {
    test("browser-sent amount, currency, product and user id are ignored", async () => {
        const res = await checkout(A, { amount: 1, amountMinor: 1, currency: "pkr", productCode: "free", userId: B.id, user_id: B.id });
        assert.equal(res.status, 201, res.text);
        assert.equal(res.json.data.reused, false);
        assert.match(res.json.data.checkoutUrl, /^https:\/\/checkout\.stripe\.com\//);

        const row = await txRow(res.json.data.transaction.id);
        assert.equal(row.user_id, A.id);
        assert.equal(Number(row.amount_minor), 500);
        assert.equal(row.currency, "USD");
        assert.equal(row.status, "pending");

        const { params, options } = fake.calls.create.at(-1);
        assert.equal(params.mode, "payment");
        assert.deepEqual(params.adaptive_pricing, { enabled: false }, "no converted local-currency price");
        assert.equal(params.line_items[0].price_data.unit_amount, 500);
        assert.equal(params.line_items[0].price_data.currency, "usd");
        assert.equal(params.client_reference_id, String(A.id));
        assert.equal(params.metadata.transaction_id, String(row.id));
        assert.equal(params.payment_intent_data.metadata.transaction_id, String(row.id));
        assert.equal(options.idempotencyKey, `nivibox-checkout-tx-${row.id}`);
        assert.match(params.success_url, /\/payments\/result\?session_id=\{CHECKOUT_SESSION_ID\}$/);
    });

    test("repeat clicks (10 at once) reuse ONE open Checkout Session", async () => {
        const before = fake.calls.create.length;
        const results = await Promise.all(Array.from({ length: 10 }, () => checkout(A)));
        assert.ok(results.every((r) => r.status === 200 && r.json.data.reused === true), results.map((r) => r.status).join());
        assert.equal(new Set(results.map((r) => r.json.data.checkoutUrl)).size, 1);
        assert.equal(fake.calls.create.length, before, "no new Stripe session");
        const pending = await ctx.db.query("SELECT count(*)::int AS n FROM payment_transactions WHERE user_id = $1 AND status = 'pending'", [A.id]);
        assert.equal(pending.rows[0].n, 1);
    });

    test("a Stripe failure is recorded as a failed attempt (502), and the next click works", async () => {
        fake.failNextCreate();
        const res = await checkout(E);
        assert.equal(res.status, 502);
        assert.equal(errorCode(res), "PAYMENT_PROVIDER_ERROR");
        const rows = (await ctx.db.query("SELECT status, failure_code FROM payment_transactions WHERE user_id = $1", [E.id])).rows;
        assert.deepEqual(rows, [{ status: "failed", failure_code: "checkout_create_failed" }]);
        assert.equal((await checkout(E)).status, 201);
    });

    test("a pending session close to expiry is expired at Stripe and replaced", async () => {
        const first = await checkout(D);
        const id = first.json.data.transaction.id;
        await ctx.db.query("UPDATE payment_transactions SET checkout_expires_at = now() + interval '30 seconds' WHERE id = $1", [id]);
        const second = await checkout(D);
        assert.equal(second.status, 201);
        assert.notEqual(second.json.data.transaction.id, id);
        assert.equal((await txRow(id)).status, "expired");
        assert.equal(sessionOf(first).status, "expired");
    });
});

describe("3. Webhook signature", () => {
    test("forged, missing, wrong-secret and altered deliveries are rejected and change nothing", async () => {
        const res = await checkout(B);
        const session = sessionOf(res);
        const event = sessionEvent("checkout.session.completed", session);

        const wrongSecret = await deliver(event, { secret: "whsec_attacker_made_this_up_123" });
        const noHeader = await deliver(event, { signature: null });
        const garbage = await deliver(event, { signature: "t=1,v1=deadbeef" });
        const altered = await deliver(event, { tamper: true });
        const old = await deliver(event, {
            signature: Stripe.webhooks.generateTestHeaderString({
                payload: JSON.stringify(event), secret: WEBHOOK_SECRET, timestamp: Math.floor(Date.now() / 1000) - 3600
            })
        });

        for (const r of [wrongSecret, noHeader, garbage, altered, old]) {
            assert.equal(r.status, 400, r.text);
            assert.equal(errorCode(r), "WEBHOOK_SIGNATURE_INVALID");
        }
        const stored = await ctx.db.query("SELECT 1 FROM stripe_webhook_events WHERE stripe_event_id = $1", [event.id]);
        assert.equal(stored.rowCount, 0);
        assert.equal((await txRow(res.json.data.transaction.id)).status, "pending");
        assert.equal(await badgeRow(B.id), undefined);
    });
});

describe("4. Payment outcomes", () => {
    let aTx, aSession, aEvent;

    test("success: a paid user who NEVER returns to the success page still gets the badge", async () => {
        const mine = (await myPayments(A)).json.data.transactions[0];
        aTx = mine.id;
        aSession = fake.sessions.get(mine.stripeCheckoutSessionId);
        aEvent = sessionEvent("checkout.session.completed", aSession);

        const res = await deliver(aEvent);
        assert.equal(res.status, 200);
        assert.deepEqual(res.json, { received: true, duplicate: false });

        const row = await txRow(aTx);
        assert.equal(row.status, "paid");
        assert.ok(row.paid_at);
        assert.equal(row.stripe_payment_intent_id, `pi_test_${aSession.id}`);
        const badge = await badgeRow(A.id);
        assert.equal(Number(badge.payment_transaction_id), aTx);
        assert.equal(badge.revoked_at, null);

        const me = (await myPayments(A)).json.data;
        assert.equal(me.badge.active, true);
        assert.equal(me.badge.transactionId, aTx);
        const profile = await ctx.api("GET", `/api/users/${A.id}`, { cookie: B.cookie });
        assert.equal(profile.json.data.user.officialBadge, true);
    });

    test("duplicate delivery of the same event is recognised and applied once", async () => {
        const again = await deliver(aEvent);
        assert.equal(again.status, 200);
        assert.equal(again.json.duplicate, true);
        const events = await ctx.db.query("SELECT outcome FROM stripe_webhook_events WHERE stripe_event_id = $1", [aEvent.id]);
        assert.deepEqual(events.rows, [{ outcome: "paid_badge_granted" }]);
        assert.equal((await ctx.db.query("SELECT count(*)::int AS n FROM user_badges WHERE user_id = $1", [A.id])).rows[0].n, 1);
    });

    test("an active badge blocks another checkout (409)", async () => {
        const res = await checkout(A);
        assert.equal(res.status, 409);
        assert.equal(errorCode(res), "BADGE_ALREADY_ACTIVE");
    });

    test("late/out-of-order events never regress a paid row", async () => {
        for (const type of ["checkout.session.expired", "checkout.session.async_payment_failed"]) {
            const res = await deliver(sessionEvent(type, aSession));
            assert.equal(res.status, 200);
        }
        await deliver(sessionEvent("checkout.session.async_payment_succeeded", aSession));
        assert.equal((await txRow(aTx)).status, "paid");
    });

    test("a mismatched amount/currency/user is NOT fulfilled", async () => {
        const mine = (await myPayments(B)).json.data.transactions[0];
        const session = fake.sessions.get(mine.stripeCheckoutSessionId);
        const cases = [{ amount_total: 1 }, { currency: "pkr" }, { client_reference_id: String(A.id) }, { metadata: { ...session.metadata, product_code: "other" } }];
        for (const overrides of cases) {
            const res = await deliver(sessionEvent("checkout.session.completed", session, overrides));
            assert.equal(res.status, 200);
        }
        const row = await txRow(mine.id);
        assert.equal(row.status, "pending");
        assert.equal(row.failure_code, "verification_mismatch");
        assert.equal(await badgeRow(B.id), undefined);
    });

    test("an unknown session (e.g. from stripe trigger) grants nothing", async () => {
        const res = await deliver(sessionEvent("checkout.session.completed", {
            id: "cs_test_not_ours", object: "checkout.session", mode: "payment", amount_total: 500, currency: "usd",
            client_reference_id: String(B.id), metadata: {}
        }));
        assert.equal(res.status, 200);
        assert.equal(await badgeRow(B.id), undefined);
    });

    test("decline: payment_intent.payment_failed is recorded; the session stays open", async () => {
        const mine = (await myPayments(B)).json.data.transactions[0];
        const res = await deliver({
            id: evtId(), object: "event", type: "payment_intent.payment_failed", created: Math.floor(Date.now() / 1000),
            data: { object: {
                id: `pi_test_decline_${mine.id}`, object: "payment_intent",
                metadata: { transaction_id: String(mine.id), user_id: String(B.id), product_code: "official_badge" },
                last_payment_error: { code: "card_declined", decline_code: "generic_decline", message: "Your card was declined.",
                    payment_method: { card: { last4: "0002" } } }
            } }
        });
        assert.equal(res.status, 200);
        const row = await txRow(mine.id);
        assert.equal(row.status, "pending");
        assert.equal(row.failure_code, "generic_decline");
        assert.equal(row.failure_message, "Your card was declined.");
        assert.ok(!JSON.stringify(row).includes("0002"), "no card data stored");
        const own = (await myPayments(B)).json.data.transactions[0];
        assert.equal(own.failureMessage, "Your card was declined.");
    });

    test("canceled/expired Checkout: status expired; a new checkout can start", async () => {
        const mine = (await myPayments(B)).json.data.transactions[0];
        const session = fake.sessions.get(mine.stripeCheckoutSessionId);
        session.status = "expired";
        const res = await deliver(sessionEvent("checkout.session.expired", session));
        assert.equal(res.status, 200);
        assert.equal((await txRow(mine.id)).status, "expired");
        assert.equal(await badgeRow(B.id), undefined);
        assert.equal((await checkout(B)).status, 201);
    });

    test("async (delayed) payment failure marks the row failed", async () => {
        const mine = (await myPayments(B)).json.data.transactions[0];
        const session = fake.sessions.get(mine.stripeCheckoutSessionId);
        await deliver(sessionEvent("checkout.session.completed", session, { payment_status: "unpaid" }));
        assert.equal((await txRow(mine.id)).status, "pending");
        await deliver(sessionEvent("checkout.session.async_payment_failed", session));
        const row = await txRow(mine.id);
        assert.equal(row.status, "failed");
        assert.equal(row.failure_code, "async_payment_failed");
        assert.equal(await badgeRow(B.id), undefined);
    });

    test("async (delayed) payment success grants the badge", async () => {
        const res = await checkout(B);
        const session = sessionOf(res);
        await deliver(sessionEvent("checkout.session.completed", session, { payment_status: "unpaid" }));
        assert.equal(await badgeRow(B.id), undefined);
        await deliver(sessionEvent("checkout.session.async_payment_succeeded", session));
        assert.equal((await txRow(res.json.data.transaction.id)).status, "paid");
        assert.equal((await badgeRow(B.id)).revoked_at, null);
    });
});

describe("5. Refunds", () => {
    const refundEvent = (paymentIntent, amountRefunded, currency = "usd") => ({
        id: evtId(), object: "event", type: "charge.refunded", created: Math.floor(Date.now() / 1000),
        data: { object: { id: `ch_test_${paymentIntent}`, object: "charge", payment_intent: paymentIntent,
            amount: 500, amount_refunded: amountRefunded, currency, refunded: amountRefunded >= 500 } }
    });

    test("partial refund: partially_refunded, badge kept; full refund: refunded, badge revoked", async () => {
        const { txId, session } = await buyBadge(C);
        const pi = `pi_test_${session.id}`;

        await deliver(refundEvent(pi, 200));
        let row = await txRow(txId);
        assert.equal(row.status, "partially_refunded");
        assert.equal(Number(row.refunded_minor), 200);
        assert.equal((await badgeRow(C.id)).revoked_at, null);

        const full = refundEvent(pi, 500);
        await deliver(full);
        row = await txRow(txId);
        assert.equal(row.status, "refunded");
        assert.equal(Number(row.refunded_minor), 500);
        assert.ok((await badgeRow(C.id)).revoked_at, "badge revoked");

        // Duplicate and stale (smaller, out-of-order) refund events change nothing.
        assert.equal((await deliver(full)).json.duplicate, true);
        await deliver(refundEvent(pi, 200));
        assert.equal((await txRow(txId)).status, "refunded");

        const profile = await ctx.api("GET", `/api/users/${C.id}`, { cookie: A.cookie });
        assert.equal(profile.json.data.user.officialBadge, false);
    });

    test("after a full refund the user may buy again; the badge is re-activated", async () => {
        const { txId } = await buyBadge(C);
        const badge = await badgeRow(C.id);
        assert.equal(badge.revoked_at, null);
        assert.equal(Number(badge.payment_transaction_id), txId);
    });

    test("a second successful payment while the badge is active is refunded, not double-granted", async () => {
        // Simulate a payment that slipped through (e.g. an old tab): a pending row + session made directly.
        const { rows } = await ctx.db.query(
            `INSERT INTO payment_transactions (user_id, product_code, amount_minor, currency, status, stripe_checkout_session_id)
             VALUES ($1, 'official_badge', 500, 'USD', 'pending', $2) RETURNING id`,
            [A.id, `cs_test_dup_${Date.now()}`]
        );
        const txId = Number(rows[0].id);
        const session = {
            id: `cs_test_dup_${Date.now()}`, object: "checkout.session", mode: "payment", amount_total: 500, currency: "usd",
            client_reference_id: String(A.id), metadata: { transaction_id: String(txId), user_id: String(A.id), product_code: "official_badge" }
        };
        await ctx.db.query("UPDATE payment_transactions SET stripe_checkout_session_id = $2 WHERE id = $1", [txId, session.id]);

        const before = fake.calls.refunds.length;
        await deliver(sessionEvent("checkout.session.completed", session));
        assert.equal((await txRow(txId)).status, "paid");
        assert.equal(fake.calls.refunds.length, before + 1);
        assert.equal(fake.calls.refunds.at(-1).params.payment_intent, `pi_test_${session.id}`);
        assert.equal(fake.calls.refunds.at(-1).options.idempotencyKey, `nivibox-duplicate-refund-tx-${txId}`);
        const badge = await badgeRow(A.id);
        assert.notEqual(Number(badge.payment_transaction_id), txId, "the original badge is kept");

        // Its full refund does NOT revoke the badge the first payment granted.
        await deliver(refundEvent(`pi_test_${session.id}`, 500));
        assert.equal((await txRow(txId)).status, "refunded");
        assert.equal((await badgeRow(A.id)).revoked_at, null);
    });
});

describe("6. Admin payments API", () => {
    test("anonymous -> 401, normal user -> 403 ADMIN_REQUIRED (even when calling it directly)", async () => {
        for (const url of ["/api/admin/payments", "/api/admin/payments?status=paid", "/api/admin/payments/1", "/api/admin/payments/abc"]) {
            assert.equal((await ctx.api("GET", url)).status, 401, url);
            const res = await ctx.api("GET", url, { cookie: A.cookie });
            assert.equal(res.status, 403, url);
            assert.equal(errorCode(res), "ADMIN_REQUIRED");
        }
    });

    test("admin list: who, how much, currency, status, when, Stripe reference, refunds", async () => {
        const res = await ctx.api("GET", `/api/admin/payments?userId=${C.id}`, { cookie: ADMIN.cookie });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(keysOf(res.json.meta), ["filters", "limit", "offset", "summary", "total"]);
        const [latest, refunded] = res.json.data;
        assert.deepEqual(keysOf(latest), [
            "amountMinor", "badgeActive", "createdAt", "currency", "failureCode", "failureMessage", "id", "netMinor",
            "paidAt", "productCode", "refundedAt", "refundedMinor", "status", "stripeCheckoutSessionId",
            "stripePaymentIntentId", "updatedAt", "user"
        ]);
        assert.deepEqual(keysOf(latest.user), ["email", "id", "name"]);
        assert.equal(latest.user.id, C.id);
        assert.equal(latest.status, "paid");
        assert.equal(latest.badgeActive, true);
        assert.equal(refunded.status, "refunded");
        assert.equal(refunded.refundedMinor, 500);
        assert.equal(refunded.netMinor, 0);

        const usd = res.json.meta.summary.byCurrency.find((c) => c.currency === "USD");
        assert.equal(res.json.meta.summary.sandbox, true);
        assert.equal(usd.paidCount, 2);
        assert.equal(usd.grossMinor, 1000);
        assert.equal(usd.refundedMinor, 500);
        assert.equal(usd.netMinor, 500);
    });

    test("filters are validated", async () => {
        for (const query of ["status=bogus", "status=paid&status=failed", "from=2026-02-30", "from=yesterday",
            "from=2026-12-10&to=2026-12-01", "userId=0", "limit=0", "offset=-1"]) {
            const res = await ctx.api("GET", `/api/admin/payments?${query}`, { cookie: ADMIN.cookie });
            assert.equal(res.status, 400, query);
            assert.equal(errorCode(res), "VALIDATION_ERROR");
        }
        const today = new Date().toISOString().slice(0, 10);
        const ok = await ctx.api("GET", `/api/admin/payments?status=refunded&from=2026-01-01&to=2099-12-31&limit=5`, { cookie: ADMIN.cookie });
        assert.equal(ok.status, 200, today);
        assert.ok(ok.json.data.every((p) => p.status === "refunded"));
        assert.equal(ok.json.meta.limit, 5);
    });

    test("admin detail shows the processed Stripe events (no payloads)", async () => {
        const list = await ctx.api("GET", `/api/admin/payments?userId=${C.id}&status=refunded`, { cookie: ADMIN.cookie });
        const id = list.json.data[0].id;
        const res = await ctx.api("GET", `/api/admin/payments/${id}`, { cookie: ADMIN.cookie });
        assert.equal(res.status, 200);
        const { payment } = res.json.data;
        assert.equal(payment.id, id);
        assert.deepEqual(payment.events.map((e) => e.type), [
            "checkout.session.completed", "charge.refunded", "charge.refunded", "charge.refunded"
        ]);
        assert.deepEqual(keysOf(payment.events[0]), ["eventId", "outcome", "processedAt", "type"]);
        assert.equal((await ctx.api("GET", "/api/admin/payments/999999999", { cookie: ADMIN.cookie })).status, 404);
    });
});
