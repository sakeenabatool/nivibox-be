/**
 * Stripe SANDBOX settings (Assignment 8), read from the environment ONCE and
 * validated at startup like config/ai.js. Live keys are refused: this app
 * only ever talks to a Stripe sandbox / test mode, with test cards.
 *
 *   STRIPE_SECRET_KEY      sandbox secret key: sk_test_... (or a restricted
 *                          rk_test_... key). EMPTY = payments are off (the
 *                          checkout answers 503 PAYMENTS_NOT_CONFIGURED).
 *   STRIPE_WEBHOOK_SECRET  whsec_... signing secret of the webhook endpoint.
 *                          Locally this is the one printed by
 *                            stripe listen --forward-to localhost:5000/api/payments/stripe/webhook
 *   BADGE_PRICE_MINOR      price of the official badge in MINOR units
 *                          (cents), default 500 = 5.00. 50..99999.
 *   BADGE_CURRENCY         ISO 4217 code, default USD. One of USD, EUR, GBP
 *                          (two-decimal currencies that every sandbox supports).
 *   CHECKOUT_TTL_MINUTES   how long a Checkout Session stays payable,
 *                          default 30 (Stripe allows 30..1440).
 *   APP_BASE_URL           frontend URL used for the success/cancel pages
 *                          (default CLIENT_ORIGIN).
 *
 * Neither secret is ever logged, returned by the API or given to the
 * frontend (no VITE_ variable).
 */
const SUPPORTED_CURRENCIES = Object.freeze(["USD", "EUR", "GBP"]);

const DEFAULTS = Object.freeze({ priceMinor: 500, currency: "USD", checkoutTtlMinutes: 30 });

class StripeConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = "StripeConfigError";
    }
}

const trimmed = (env, name) => (env[name] === undefined ? "" : String(env[name]).trim());

function readInt(env, name, min, max, fallback, errors) {
    const raw = trimmed(env, name);
    if (raw === "") return fallback;
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max) {
        errors.push(`${name} must be an integer between ${min} and ${max}`);
        return fallback;
    }
    return Number(raw);
}

/** Reads and validates the STRIPE_* / BADGE_* settings. Throws StripeConfigError. */
function loadStripeConfig(env = process.env) {
    const errors = [];
    const secretKey = trimmed(env, "STRIPE_SECRET_KEY");
    const webhookSecret = trimmed(env, "STRIPE_WEBHOOK_SECRET");

    // rkcs_test_ = the restricted key the Stripe CLI issues for an anonymous
    // sandbox (`stripe sandbox create`); it may create Checkout Sessions.
    if (/^(sk|rk|rkcs)_live_/.test(secretKey)) {
        errors.push("STRIPE_SECRET_KEY is a LIVE key. This app is sandbox-only: use a sk_test_ key from your Stripe sandbox");
    } else if (secretKey && !/^(sk|rk|rkcs)_test_[A-Za-z0-9_]{10,}$/.test(secretKey)) {
        errors.push("STRIPE_SECRET_KEY must be a sandbox/test key (sk_test_..., rk_test_... or rkcs_test_...)");
    }

    if (webhookSecret && !/^whsec_[A-Za-z0-9_+/=]{10,}$/.test(webhookSecret)) {
        errors.push("STRIPE_WEBHOOK_SECRET must look like whsec_... (printed by stripe listen)");
    }

    const currency = (trimmed(env, "BADGE_CURRENCY") || DEFAULTS.currency).toUpperCase();
    if (!SUPPORTED_CURRENCIES.includes(currency)) {
        errors.push(`BADGE_CURRENCY must be one of ${SUPPORTED_CURRENCIES.join(", ")}`);
    }

    // 50 minor units is Stripe's minimum charge for USD/EUR (GBP: 30).
    const priceMinor = readInt(env, "BADGE_PRICE_MINOR", 50, 99999, DEFAULTS.priceMinor, errors);
    const checkoutTtlMinutes = readInt(env, "CHECKOUT_TTL_MINUTES", 30, 1440, DEFAULTS.checkoutTtlMinutes, errors);

    const appBaseUrl = (trimmed(env, "APP_BASE_URL") || trimmed(env, "CLIENT_ORIGIN") || "http://localhost:5173").replace(/\/+$/, "");
    if (!/^https?:\/\/\S+$/.test(appBaseUrl)) {
        errors.push("APP_BASE_URL must be an http(s) URL");
    }

    if (errors.length > 0) {
        throw new StripeConfigError(`Invalid Stripe configuration in backend/.env:\n  - ${errors.join("\n  - ")}`);
    }

    return Object.freeze({
        enabled: secretKey !== "",
        webhookEnabled: webhookSecret !== "",
        secretKey,
        webhookSecret,
        checkoutTtlMinutes,
        appBaseUrl,
        // The ONLY place a price is defined. The frontend never sends one.
        products: Object.freeze({
            official_badge: Object.freeze({
                code: "official_badge",
                badgeType: "official_badge",
                name: "NiviBox official profile badge (sandbox)",
                description: "A purchased NiviBox app badge shown on your profile. It is not identity verification.",
                amountMinor: priceMinor,
                currency
            })
        })
    });
}

const stripeConfig = loadStripeConfig();

module.exports = { stripeConfig, loadStripeConfig, StripeConfigError, SUPPORTED_CURRENCIES };
