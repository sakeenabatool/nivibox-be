/**
 * Unit tests for config/stripe.js (no database, no Stripe, no network).
 * The badge price and currency come only from server configuration; these
 * cases make sure a bad or dangerous configuration stops the server instead
 * of charging a wrong amount or talking to a live Stripe account.
 */
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

const { loadStripeConfig, StripeConfigError } = require("../../config/stripe");

const SANDBOX_KEY = "sk_test_" + "a".repeat(24);
const WEBHOOK = "whsec_" + "b".repeat(24);
const badge = (env) => loadStripeConfig(env).products.official_badge;

describe("Stripe configuration", () => {
    test("empty configuration: payments off, server defaults 500 USD, 30 minute checkout", () => {
        const config = loadStripeConfig({});
        assert.equal(config.enabled, false);
        assert.equal(config.webhookEnabled, false);
        assert.equal(config.checkoutTtlMinutes, 30);
        assert.equal(badge({}).amountMinor, 500);
        assert.equal(badge({}).currency, "USD");
    });

    test("a sandbox key and webhook secret turn payments on", () => {
        const config = loadStripeConfig({ STRIPE_SECRET_KEY: SANDBOX_KEY, STRIPE_WEBHOOK_SECRET: WEBHOOK });
        assert.equal(config.enabled, true);
        assert.equal(config.webhookEnabled, true);
    });

    for (const key of ["sk_live_" + "x".repeat(24), "rk_live_" + "x".repeat(24), "rkcs_live_" + "x".repeat(24)]) {
        test(`a LIVE key (${key.slice(0, key.indexOf("_live_") + 6)}…) is refused`, () => {
            assert.throws(() => loadStripeConfig({ STRIPE_SECRET_KEY: key }), StripeConfigError);
        });
    }

    test("a key that is not a Stripe test key, and a malformed webhook secret, are refused", () => {
        assert.throws(() => loadStripeConfig({ STRIPE_SECRET_KEY: "not-a-key" }), StripeConfigError);
        assert.throws(() => loadStripeConfig({ STRIPE_WEBHOOK_SECRET: "secret" }), StripeConfigError);
    });

    test("price bounds: 50 and 99999 minor units are accepted; 49, 100000 and decimals are refused", () => {
        assert.equal(badge({ BADGE_PRICE_MINOR: "50" }).amountMinor, 50);
        assert.equal(badge({ BADGE_PRICE_MINOR: "99999" }).amountMinor, 99999);
        for (const bad of ["49", "100000", "4.99", "-500", "five"]) {
            assert.throws(() => loadStripeConfig({ BADGE_PRICE_MINOR: bad }), StripeConfigError, bad);
        }
    });

    test("currency is normalised to upper case and limited to USD, EUR and GBP", () => {
        assert.equal(badge({ BADGE_CURRENCY: "eur" }).currency, "EUR");
        assert.equal(badge({ BADGE_CURRENCY: " gbp " }).currency, "GBP");
        assert.throws(() => loadStripeConfig({ BADGE_CURRENCY: "JPY" }), StripeConfigError);
    });

    test("the error message never contains the secret key", () => {
        const secret = "sk_live_" + "s3cr3t".repeat(5);
        assert.throws(() => loadStripeConfig({ STRIPE_SECRET_KEY: secret }), (error) => !error.message.includes(secret));
    });

    test("the success/cancel base URL defaults to CLIENT_ORIGIN, without a trailing slash", () => {
        assert.equal(loadStripeConfig({ CLIENT_ORIGIN: "http://localhost:5173/" }).appBaseUrl, "http://localhost:5173");
        assert.throws(() => loadStripeConfig({ APP_BASE_URL: "javascript:alert(1)" }), StripeConfigError);
    });

    test("the configuration object cannot be changed at runtime", () => {
        const config = loadStripeConfig({});
        assert.ok(Object.isFrozen(config) && Object.isFrozen(config.products.official_badge));
    });
});
