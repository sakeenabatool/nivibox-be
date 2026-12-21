/**
 * Stripe SANDBOX payments for the official profile badge (Assignment 8).
 *
 * Who decides what:
 *   - The PRICE and CURRENCY come only from config/stripe.js. The browser
 *     sends no amount, no user id and no product: the checkout endpoint takes
 *     an empty body, and the user is req.user.
 *   - A transaction becomes PAID, and a badge is GRANTED, only here, inside
 *     handleWebhookEvent, for a Stripe event whose signature was verified
 *     against the raw body. The success page never grants anything.
 *
 * Duplicate protection:
 *   - One open (pending) checkout per user: a per-user advisory lock
 *     serialises clicks and a partial unique index backs it up. Repeat clicks
 *     get the SAME Checkout Session back.
 *   - Stripe idempotency key "nivibox-checkout-tx-<local row id>".
 *   - stripe_webhook_events (PK = Stripe event id) makes every event apply
 *     once; the transaction row is locked (FOR UPDATE) while it changes, and
 *     a paid row never moves back to pending/failed/expired.
 *   - user_badges allows one row per (user, badge). If a second payment ever
 *     succeeds while a badge is already active, it is recorded as paid and
 *     refunded automatically instead of granting a second badge.
 *
 * Refund policy: a FULL refund sets status "refunded" and revokes the badge
 * granted by that payment. A PARTIAL refund sets "partially_refunded" and the
 * badge stays active (treated as a goodwill discount).
 */
const pool = require("../config/db");
const { stripeConfig } = require("../config/stripe");
const ApiError = require("../utils/ApiError");
const { withTransaction } = require("../utils/transaction");
const { getStripe, paymentsEnabled } = require("./stripeClient");

const PRODUCT = stripeConfig.products.official_badge;

const STATUSES = Object.freeze(["pending", "paid", "failed", "expired", "partially_refunded", "refunded"]);
// Rows whose money was received at some point (counted as "paid" in reports).
const PAID_STATUSES = Object.freeze(["paid", "partially_refunded", "refunded"]);

// pg_advisory_lock(int4, int4): this class id + the user id.
const CHECKOUT_LOCK_CLASS = 80081;
// A pending session closer than this to its expiry is not handed out again.
const REUSE_MARGIN_SECONDS = 120;

const ACTIVE_BADGE_SQL =
    "SELECT payment_transaction_id, granted_at FROM user_badges WHERE user_id = $1 AND badge_type = $2 AND revoked_at IS NULL";

/** SQL boolean: user <alias>.id holds an active official badge (for profiles). */
const HAS_OFFICIAL_BADGE_SQL = (userIdSql) =>
    `EXISTS (SELECT 1 FROM user_badges ub WHERE ub.user_id = ${userIdSql} AND ub.badge_type = 'official_badge' AND ub.revoked_at IS NULL)`;

const TX_COLUMNS = `t.id, t.user_id, t.product_code, t.amount_minor, t.currency, t.status,
    t.stripe_checkout_session_id, t.stripe_payment_intent_id, t.checkout_expires_at,
    t.failure_code, t.failure_message, t.refunded_minor,
    t.created_at, t.updated_at, t.paid_at, t.refunded_at`;

// bigint columns arrive from pg as strings; every value here is far below 2^53.
const num = (value) => (value === null || value === undefined ? null : Number(value));

/** The user's own view of one transaction. */
function toOwnTransaction(row) {
    return {
        id: num(row.id),
        productCode: row.product_code,
        amountMinor: num(row.amount_minor),
        currency: row.currency.trim(),
        status: row.status,
        refundedMinor: num(row.refunded_minor),
        createdAt: row.created_at,
        paidAt: row.paid_at,
        refundedAt: row.refunded_at,
        failureCode: row.failure_code,
        failureMessage: row.failure_message,
        stripeCheckoutSessionId: row.stripe_checkout_session_id
    };
}

/** The admin view: who paid, how much, in which currency, when, and Stripe references. */
function toAdminTransaction(row) {
    return {
        id: num(row.id),
        user: { id: row.user_id, name: row.user_name, email: row.user_email },
        productCode: row.product_code,
        amountMinor: num(row.amount_minor),
        currency: row.currency.trim(),
        status: row.status,
        refundedMinor: num(row.refunded_minor),
        netMinor: PAID_STATUSES.includes(row.status) ? num(row.amount_minor) - num(row.refunded_minor) : 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        paidAt: row.paid_at,
        refundedAt: row.refunded_at,
        failureCode: row.failure_code,
        failureMessage: row.failure_message,
        stripeCheckoutSessionId: row.stripe_checkout_session_id,
        stripePaymentIntentId: row.stripe_payment_intent_id,
        badgeActive: row.badge_active === true
    };
}

function getOffer() {
    return {
        productCode: PRODUCT.code,
        name: PRODUCT.name,
        description: PRODUCT.description,
        amountMinor: PRODUCT.amountMinor,
        currency: PRODUCT.currency,
        sandbox: true,
        enabled: paymentsEnabled()
    };
}

function providerError(message = "Could not start the sandbox checkout. Please try again.") {
    return new ApiError(502, "PAYMENT_PROVIDER_ERROR", message);
}

/** Logs a Stripe SDK error without its message (which can echo request data). */
function logStripeError(where, err) {
    console.error(`Stripe ${where} failed: type=${err && err.type} code=${err && err.code} status=${err && err.statusCode}`);
}

async function markCheckoutFailed(db, txId, code, message) {
    await db.query(
        `UPDATE payment_transactions
         SET status = 'failed', failure_code = $2, failure_message = $3, updated_at = now()
         WHERE id = $1 AND status = 'pending'`,
        [txId, code, message]
    );
}

async function markExpired(db, txId) {
    await db.query(
        "UPDATE payment_transactions SET status = 'expired', updated_at = now() WHERE id = $1 AND status = 'pending'",
        [txId]
    );
}

/** Creates the Stripe Checkout Session for a new pending row and stores its id. */
async function openSession(db, stripe, row, userId) {
    const txId = String(row.id);
    const metadata = { transaction_id: txId, user_id: String(userId), product_code: PRODUCT.code };
    // Stripe requires at least 30 minutes; a small buffer keeps it valid.
    const expiresAt = Math.floor(Date.now() / 1000) + stripeConfig.checkoutTtlMinutes * 60 + 60;
    const base = stripeConfig.appBaseUrl;

    let session;
    try {
        session = await stripe.checkout.sessions.create({
            mode: "payment",
            line_items: [{
                quantity: 1,
                price_data: {
                    currency: PRODUCT.currency.toLowerCase(),
                    unit_amount: PRODUCT.amountMinor,
                    product_data: { name: PRODUCT.name, description: PRODUCT.description }
                }
            }],
            // The currency is fixed by the server: Stripe's Adaptive Pricing
            // would otherwise offer a converted local price (e.g. PKR), and
            // the webhook would then (correctly) refuse the currency mismatch.
            adaptive_pricing: { enabled: false },
            client_reference_id: String(userId),
            metadata,
            payment_intent_data: { metadata },
            expires_at: expiresAt,
            // The result page only SHOWS state; it never grants the badge.
            success_url: `${base}/payments/result?session_id={CHECKOUT_SESSION_ID}`,
            cancel_url: `${base}/payments/result?canceled=1&tx=${txId}`
        }, { idempotencyKey: `nivibox-checkout-tx-${txId}` });
    } catch (err) {
        logStripeError("checkout.sessions.create", err);
        await markCheckoutFailed(db, row.id, "checkout_create_failed", "Stripe did not create the checkout session.");
        throw providerError();
    }

    const sessionMatches = session && typeof session.id === "string" && typeof session.url === "string" &&
        session.amount_total === PRODUCT.amountMinor &&
        String(session.currency).toUpperCase() === PRODUCT.currency;
    if (!sessionMatches) {
        await markCheckoutFailed(db, row.id, "checkout_mismatch", "The checkout session did not match the server price.");
        throw providerError();
    }

    const { rows } = await db.query(
        `UPDATE payment_transactions t
         SET stripe_checkout_session_id = $2, checkout_expires_at = to_timestamp($3), updated_at = now()
         WHERE t.id = $1
         RETURNING ${TX_COLUMNS}`,
        [row.id, session.id, session.expires_at || expiresAt]
    );

    return { transaction: toOwnTransaction(rows[0]), checkoutUrl: session.url, reused: false };
}

/**
 * The user already has a pending checkout. Returns it again if it is still
 * payable, otherwise closes it (expire at Stripe + locally) and returns null
 * so a new one is created.
 */
async function resumePending(db, stripe, row) {
    if (!row.stripe_checkout_session_id) {
        // The server stopped between creating the row and saving the session.
        await markCheckoutFailed(db, row.id, "checkout_create_interrupted", "The checkout was interrupted before it opened.");
        return null;
    }

    const sessionId = row.stripe_checkout_session_id;
    const fresh = row.checkout_expires_at &&
        new Date(row.checkout_expires_at).getTime() > Date.now() + REUSE_MARGIN_SECONDS * 1000;

    let session;
    try {
        session = fresh
            ? await stripe.checkout.sessions.retrieve(sessionId)
            : await stripe.checkout.sessions.expire(sessionId);
    } catch (err) {
        // expire() fails when the session is no longer open: find out why.
        try {
            session = await stripe.checkout.sessions.retrieve(sessionId);
        } catch (retrieveErr) {
            logStripeError("checkout.sessions.retrieve", retrieveErr);
            throw providerError();
        }
        if (fresh) logStripeError("checkout.sessions.retrieve", err);
    }

    if (session.status === "open" && fresh && session.url) {
        return { transaction: toOwnTransaction(row), checkoutUrl: session.url, reused: true };
    }

    if (session.status === "complete") {
        // Paid (or a delayed payment is processing): wait for the webhook.
        throw new ApiError(409, "PAYMENT_PROCESSING",
            "Your previous sandbox payment is still being confirmed. Refresh in a moment.");
    }

    // Expired (here or at Stripe): it can no longer be paid.
    await markExpired(db, row.id);
    return null;
}

/**
 * POST /api/payments/badge/checkout for the SESSION user. Returns
 * { transaction, checkoutUrl, reused }.
 */
async function createBadgeCheckout(userId) {
    const stripe = getStripe();   // 503 PAYMENTS_NOT_CONFIGURED before any row is written
    const db = await pool.connect();
    let locked = false;

    try {
        // Serialises this user's checkout clicks (all browser tabs, all API processes).
        await db.query("SELECT pg_advisory_lock($1, $2)", [CHECKOUT_LOCK_CLASS, userId]);
        locked = true;

        const badge = await db.query(ACTIVE_BADGE_SQL, [userId, PRODUCT.badgeType]);
        if (badge.rowCount > 0) {
            throw ApiError.conflict("BADGE_ALREADY_ACTIVE", "You already have the official badge.");
        }

        const pending = await db.query(
            `SELECT ${TX_COLUMNS} FROM payment_transactions t
             WHERE t.user_id = $1 AND t.product_code = $2 AND t.status = 'pending'`,
            [userId, PRODUCT.code]
        );
        if (pending.rows[0]) {
            const resumed = await resumePending(db, stripe, pending.rows[0]);
            if (resumed) return resumed;
        }

        const { rows } = await db.query(
            `INSERT INTO payment_transactions (user_id, product_code, amount_minor, currency, status)
             VALUES ($1, $2, $3, $4, 'pending')
             RETURNING id`,
            [userId, PRODUCT.code, PRODUCT.amountMinor, PRODUCT.currency]
        );

        return await openSession(db, stripe, rows[0], userId);
    } finally {
        if (locked) await db.query("SELECT pg_advisory_unlock($1, $2)", [CHECKOUT_LOCK_CLASS, userId]).catch(() => {});
        db.release();
    }
}

/** GET /api/payments/me: offer, badge state and the user's own transactions (newest first). */
async function getMyPayments(userId, { limit, offset }) {
    const [badge, count, list] = await Promise.all([
        pool.query(
            `SELECT payment_transaction_id, granted_at, revoked_at FROM user_badges
             WHERE user_id = $1 AND badge_type = $2`,
            [userId, PRODUCT.badgeType]
        ),
        pool.query("SELECT count(*)::int AS total FROM payment_transactions WHERE user_id = $1", [userId]),
        pool.query(
            `SELECT ${TX_COLUMNS} FROM payment_transactions t
             WHERE t.user_id = $1
             ORDER BY t.created_at DESC, t.id DESC
             LIMIT $2 OFFSET $3`,
            [userId, limit, offset]
        )
    ]);

    const b = badge.rows[0];
    return {
        offer: getOffer(),
        badge: {
            type: PRODUCT.badgeType,
            active: Boolean(b && !b.revoked_at),
            grantedAt: b ? b.granted_at : null,
            revokedAt: b ? b.revoked_at : null,
            transactionId: b ? num(b.payment_transaction_id) : null
        },
        transactions: list.rows.map(toOwnTransaction),
        total: count.rows[0].total
    };
}

// ------------------------------------------------------------------ webhook

const idOf = (value) => (value && typeof value === "object" ? value.id : value) || null;
const shortText = (value, max) => (typeof value === "string" && value ? value.slice(0, max) : null);

/** The local row for a Checkout Session, locked for this transaction. */
async function lockTxForSession(db, session) {
    const bySession = await db.query(
        `SELECT ${TX_COLUMNS} FROM payment_transactions t WHERE t.stripe_checkout_session_id = $1 FOR UPDATE`,
        [session.id]
    );
    if (bySession.rows[0]) return bySession.rows[0];

    // The server stopped before saving the session id: link it by our own
    // transaction id, which only this server puts in the metadata.
    const txId = session.metadata && session.metadata.transaction_id;
    if (typeof txId !== "string" || !/^\d{1,15}$/.test(txId)) return null;

    const byId = await db.query(
        `SELECT ${TX_COLUMNS} FROM payment_transactions t
         WHERE t.id = $1 AND t.stripe_checkout_session_id IS NULL FOR UPDATE`,
        [txId]
    );
    const row = byId.rows[0];
    if (!row || String(row.user_id) !== String(session.client_reference_id)) return null;

    await db.query("UPDATE payment_transactions SET stripe_checkout_session_id = $2 WHERE id = $1", [row.id, session.id]);
    return { ...row, stripe_checkout_session_id: session.id };
}

/** Everything that must match before a session can mark a row paid. */
function sessionMismatches(row, session) {
    const problems = [];
    const meta = session.metadata || {};
    if (session.id !== row.stripe_checkout_session_id) problems.push("session_id");
    if (session.mode !== "payment") problems.push("mode");
    if (meta.transaction_id !== String(row.id)) problems.push("transaction_id");
    if (meta.product_code !== row.product_code) problems.push("product");
    if (String(session.client_reference_id) !== String(row.user_id)) problems.push("user");
    if (session.amount_total !== num(row.amount_minor)) problems.push("amount");
    if (String(session.currency || "").toUpperCase() !== row.currency.trim()) problems.push("currency");
    return problems;
}

/** checkout.session.completed / async_payment_succeeded. */
async function fulfillSession(db, session, eventTime) {
    const row = await lockTxForSession(db, session);
    if (!row) return { outcome: "unmatched_session", txId: null };

    const mismatches = sessionMismatches(row, session);
    if (mismatches.length > 0) {
        console.warn(`Stripe webhook: session does not match transaction ${row.id} (${mismatches.join(", ")}); not fulfilled.`);
        if (!PAID_STATUSES.includes(row.status)) {
            await db.query(
                `UPDATE payment_transactions SET failure_code = 'verification_mismatch',
                     failure_message = $2, updated_at = now() WHERE id = $1`,
                [row.id, `Stripe data did not match: ${mismatches.join(", ")}`]
            );
        }
        return { outcome: "rejected_mismatch", txId: row.id };
    }

    const paymentIntentId = idOf(session.payment_intent);

    if (session.payment_status !== "paid") {
        // e.g. a delayed (async) method: stays pending until async_payment_succeeded/failed.
        if (paymentIntentId && !row.stripe_payment_intent_id) {
            await db.query(
                "UPDATE payment_transactions SET stripe_payment_intent_id = $2, updated_at = now() WHERE id = $1",
                [row.id, paymentIntentId]
            );
        }
        return { outcome: "awaiting_payment", txId: row.id };
    }

    if (PAID_STATUSES.includes(row.status)) {
        // Out-of-order or repeated success (e.g. completed AND async_payment_succeeded): nothing to do.
        return { outcome: "already_paid", txId: row.id };
    }

    // pending / failed / expired -> paid. Money was received, so it is honoured.
    await db.query(
        `UPDATE payment_transactions
         SET status = 'paid', paid_at = to_timestamp($2),
             stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, $3),
             failure_code = NULL, failure_message = NULL, updated_at = now()
         WHERE id = $1`,
        [row.id, eventTime, paymentIntentId]
    );

    // Grant, or re-activate a badge that an earlier full refund revoked. If
    // the badge is ALREADY active (a second payment), nothing is granted.
    const granted = await db.query(
        `INSERT INTO user_badges (user_id, badge_type, payment_transaction_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id, badge_type) DO UPDATE
             SET payment_transaction_id = EXCLUDED.payment_transaction_id, granted_at = now(), revoked_at = NULL
             WHERE user_badges.revoked_at IS NOT NULL
         RETURNING user_id`,
        [row.user_id, PRODUCT.badgeType, row.id]
    );

    if (granted.rowCount === 0) {
        return { outcome: "duplicate_payment_refunding", txId: row.id, refundPaymentIntent: paymentIntentId };
    }
    return { outcome: "paid_badge_granted", txId: row.id };
}

/** checkout.session.expired / async_payment_failed: only a PENDING row changes. */
async function closeSession(db, session, status) {
    const row = await lockTxForSession(db, session);
    if (!row) return { outcome: "unmatched_session", txId: null };
    if (row.status !== "pending") {
        return { outcome: "no_change", txId: row.id };
    }

    if (status === "expired") {
        await markExpired(db, row.id);
        return { outcome: "expired", txId: row.id };
    }

    await db.query(
        `UPDATE payment_transactions
         SET status = 'failed', failure_code = 'async_payment_failed',
             failure_message = 'The delayed payment failed.',
             stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, $2), updated_at = now()
         WHERE id = $1`,
        [row.id, idOf(session.payment_intent)]
    );
    return { outcome: "failed", txId: row.id };
}

/** payment_intent.payment_failed: a declined attempt. The Checkout page stays open for another try. */
async function recordPaymentFailure(db, intent) {
    let { rows } = await db.query(
        `SELECT ${TX_COLUMNS} FROM payment_transactions t WHERE t.stripe_payment_intent_id = $1 FOR UPDATE`,
        [intent.id]
    );
    if (!rows[0]) {
        const meta = intent.metadata || {};
        if (typeof meta.transaction_id === "string" && /^\d{1,15}$/.test(meta.transaction_id)) {
            ({ rows } = await db.query(
                `SELECT ${TX_COLUMNS} FROM payment_transactions t
                 WHERE t.id = $1 AND t.stripe_payment_intent_id IS NULL FOR UPDATE`,
                [meta.transaction_id]
            ));
            if (rows[0] && String(rows[0].user_id) !== String(meta.user_id)) rows = [];
        }
    }
    const row = rows[0];
    if (!row) return { outcome: "unmatched_payment_intent", txId: null };
    if (row.status !== "pending") return { outcome: "no_change", txId: row.id };

    // Only a short code and Stripe's customer-facing message: never card data.
    const error = intent.last_payment_error || {};
    await db.query(
        `UPDATE payment_transactions
         SET failure_code = $2, failure_message = $3,
             stripe_payment_intent_id = COALESCE(stripe_payment_intent_id, $4), updated_at = now()
         WHERE id = $1`,
        [row.id, shortText(error.decline_code || error.code, 64) || "payment_failed",
            shortText(error.message, 300) || "The payment was declined.", intent.id]
    );
    return { outcome: "payment_attempt_failed", txId: row.id };
}

/** charge.refunded: amount_refunded is CUMULATIVE, so retries and reordering are safe. */
async function applyRefund(db, charge) {
    const paymentIntentId = idOf(charge.payment_intent);
    if (!paymentIntentId) return { outcome: "unmatched_charge", txId: null };

    const { rows } = await db.query(
        `SELECT ${TX_COLUMNS} FROM payment_transactions t WHERE t.stripe_payment_intent_id = $1 FOR UPDATE`,
        [paymentIntentId]
    );
    const row = rows[0];
    if (!row) return { outcome: "unmatched_charge", txId: null };
    if (!PAID_STATUSES.includes(row.status)) return { outcome: "refund_for_unpaid_ignored", txId: row.id };
    if (String(charge.currency || "").toUpperCase() !== row.currency.trim()) {
        return { outcome: "rejected_mismatch", txId: row.id };
    }

    const amount = num(row.amount_minor);
    const refunded = Math.min(amount, Math.max(num(row.refunded_minor), Number(charge.amount_refunded) || 0));
    if (refunded === num(row.refunded_minor)) return { outcome: "no_change", txId: row.id };

    if (refunded === amount) {
        await db.query(
            `UPDATE payment_transactions
             SET status = 'refunded', refunded_minor = $2, refunded_at = now(), updated_at = now()
             WHERE id = $1`,
            [row.id, refunded]
        );
        // Only the badge THIS payment granted is revoked.
        const revoked = await db.query(
            `UPDATE user_badges SET revoked_at = now()
             WHERE payment_transaction_id = $1 AND revoked_at IS NULL`,
            [row.id]
        );
        return { outcome: revoked.rowCount > 0 ? "refunded_badge_revoked" : "refunded", txId: row.id };
    }

    await db.query(
        `UPDATE payment_transactions
         SET status = 'partially_refunded', refunded_minor = $2, refunded_at = now(), updated_at = now()
         WHERE id = $1`,
        [row.id, refunded]
    );
    return { outcome: "partially_refunded_badge_kept", txId: row.id };
}

const SESSION_EVENTS = new Set([
    "checkout.session.completed",
    "checkout.session.async_payment_succeeded",
    "checkout.session.async_payment_failed",
    "checkout.session.expired"
]);

/**
 * Applies one VERIFIED Stripe event exactly once. Returns
 * { duplicate, outcome, transactionId }. Throws (-> 500, Stripe retries) only
 * when the database work fails; then nothing of it is kept.
 */
async function handleWebhookEvent(event) {
    const result = await withTransaction(async (db) => {
        const inserted = await db.query(
            `INSERT INTO stripe_webhook_events (stripe_event_id, event_type)
             VALUES ($1, $2) ON CONFLICT (stripe_event_id) DO NOTHING
             RETURNING stripe_event_id`,
            [event.id, String(event.type).slice(0, 100)]
        );
        if (inserted.rowCount === 0) return { duplicate: true, outcome: "duplicate", txId: null };

        const object = event.data && event.data.object ? event.data.object : {};
        let applied = { outcome: "ignored_event_type", txId: null };

        if (SESSION_EVENTS.has(event.type) && object.object === "checkout.session") {
            if (event.type === "checkout.session.expired") applied = await closeSession(db, object, "expired");
            else if (event.type === "checkout.session.async_payment_failed") applied = await closeSession(db, object, "failed");
            else applied = await fulfillSession(db, object, event.created || Math.floor(Date.now() / 1000));
        } else if (event.type === "payment_intent.payment_failed" && object.object === "payment_intent") {
            applied = await recordPaymentFailure(db, object);
        } else if (event.type === "charge.refunded" && object.object === "charge") {
            applied = await applyRefund(db, object);
        }

        await db.query(
            "UPDATE stripe_webhook_events SET outcome = $2, payment_transaction_id = $3 WHERE stripe_event_id = $1",
            [event.id, applied.outcome, applied.txId]
        );
        return { duplicate: false, ...applied };
    });

    if (result.refundPaymentIntent) {
        // After COMMIT: a second successful payment for an already-active
        // badge is returned automatically (sandbox money, but same rule).
        try {
            await getStripe().refunds.create(
                { payment_intent: result.refundPaymentIntent, metadata: { reason: "duplicate_badge_purchase", transaction_id: String(result.txId) } },
                { idempotencyKey: `nivibox-duplicate-refund-tx-${result.txId}` }
            );
        } catch (err) {
            logStripeError("refunds.create (duplicate purchase)", err);
        }
    }

    return { duplicate: result.duplicate, outcome: result.outcome, transactionId: num(result.txId) };
}

// ------------------------------------------------------------------ admin

function adminWhere({ status, from, to, userId }) {
    const params = [];
    const clauses = [];
    if (status) { params.push(status); clauses.push(`t.status = $${params.length}`); }
    // Calendar days in the database server's time zone; "to" is inclusive.
    if (from) { params.push(from); clauses.push(`t.created_at >= $${params.length}::date`); }
    if (to) { params.push(to); clauses.push(`t.created_at < $${params.length}::date + 1`); }
    if (userId) { params.push(userId); clauses.push(`t.user_id = $${params.length}`); }
    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    return { params, where };
}

const ADMIN_SELECT = `SELECT ${TX_COLUMNS}, u.name AS user_name, u.email AS user_email,
        EXISTS (SELECT 1 FROM user_badges ub
                WHERE ub.payment_transaction_id = t.id AND ub.revoked_at IS NULL) AS badge_active
     FROM payment_transactions t
     JOIN users u ON u.id = t.user_id`;

/**
 * GET /api/admin/payments. Newest first. summary is computed over ALL rows
 * matching the filters (not just this page): paid = rows whose payment
 * succeeded (paid, partially_refunded, refunded); net = paid - refunded.
 */
async function listPayments(filters, { limit, offset }) {
    const { params, where } = adminWhere(filters);

    const [count, list, summary] = await Promise.all([
        pool.query(`SELECT count(*)::int AS total FROM payment_transactions t ${where}`, params),
        pool.query(
            `${ADMIN_SELECT} ${where}
             ORDER BY t.created_at DESC, t.id DESC
             LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset]
        ),
        pool.query(
            `SELECT t.currency,
                    count(*) FILTER (WHERE t.status = ANY($${params.length + 1}::text[]))::int AS paid_count,
                    COALESCE(sum(t.amount_minor) FILTER (WHERE t.status = ANY($${params.length + 1}::text[])), 0)::bigint AS gross_minor,
                    COALESCE(sum(t.refunded_minor), 0)::bigint AS refunded_minor,
                    count(*) FILTER (WHERE t.status = 'pending')::int AS pending_count,
                    count(*) FILTER (WHERE t.status = 'failed')::int AS failed_count,
                    count(*) FILTER (WHERE t.status = 'expired')::int AS expired_count,
                    count(*) FILTER (WHERE t.status = 'refunded')::int AS refunded_count,
                    count(*) FILTER (WHERE t.status = 'partially_refunded')::int AS partially_refunded_count
             FROM payment_transactions t ${where}
             GROUP BY t.currency
             ORDER BY t.currency`,
            [...params, PAID_STATUSES]
        )
    ]);

    const byCurrency = summary.rows.map((r) => ({
        currency: r.currency.trim(),
        paidCount: r.paid_count,
        grossMinor: num(r.gross_minor),
        refundedMinor: num(r.refunded_minor),
        netMinor: num(r.gross_minor) - num(r.refunded_minor),
        pendingCount: r.pending_count,
        failedCount: r.failed_count,
        expiredCount: r.expired_count,
        refundedCount: r.refunded_count,
        partiallyRefundedCount: r.partially_refunded_count
    }));

    return {
        items: list.rows.map(toAdminTransaction),
        total: count.rows[0].total,
        summary: {
            sandbox: true,
            paidCount: byCurrency.reduce((sum, c) => sum + c.paidCount, 0),
            byCurrency
        }
    };
}

/** GET /api/admin/payments/:id: one transaction plus its processed Stripe events. */
async function getPayment(id) {
    const { rows } = await pool.query(`${ADMIN_SELECT} WHERE t.id = $1`, [id]);
    if (!rows[0]) throw ApiError.notFound("PAYMENT_NOT_FOUND", "Payment not found");

    const events = await pool.query(
        `SELECT stripe_event_id, event_type, outcome, processed_at
         FROM stripe_webhook_events WHERE payment_transaction_id = $1
         ORDER BY processed_at, stripe_event_id`,
        [id]
    );

    return {
        ...toAdminTransaction(rows[0]),
        checkoutExpiresAt: rows[0].checkout_expires_at,
        events: events.rows.map((e) => ({
            eventId: e.stripe_event_id, type: e.event_type, outcome: e.outcome, processedAt: e.processed_at
        }))
    };
}

module.exports = {
    STATUSES, PAID_STATUSES, HAS_OFFICIAL_BADGE_SQL,
    getOffer, createBadgeCheckout, getMyPayments, handleWebhookEvent, listPayments, getPayment
};
