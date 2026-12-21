/**
 * The one place the Stripe SDK is created (Assignment 8).
 *
 * The tests replace the client with a fake (setStripeClient) so they never
 * call Stripe; webhook signatures are still checked with the real SDK code.
 */
const Stripe = require("stripe");

const { stripeConfig } = require("../config/stripe");
const ApiError = require("../utils/ApiError");

let client = null;
let override = null;   // { client, webhookSecret } in tests

function notConfigured() {
    return new ApiError(503, "PAYMENTS_NOT_CONFIGURED", "Sandbox payments are not configured on this server");
}

/** Stripe API client. Throws 503 PAYMENTS_NOT_CONFIGURED when there is no key. */
function getStripe() {
    if (override && override.client) return override.client;
    if (!stripeConfig.enabled) throw notConfigured();
    if (!client) {
        client = new Stripe(stripeConfig.secretKey, {
            maxNetworkRetries: 2,
            timeout: 20000,
            appInfo: { name: "nivibox-sandbox-badge" }
        });
    }
    return client;
}

function paymentsEnabled() {
    return Boolean((override && override.client) || stripeConfig.enabled);
}

/**
 * Verifies the Stripe-Signature header against the RAW request body and
 * returns the parsed event. Throws Stripe's StripeSignatureVerificationError
 * for a missing/forged/stale signature.
 */
function constructWebhookEvent(rawBody, signature) {
    const secret = override && override.webhookSecret !== undefined ? override.webhookSecret : stripeConfig.webhookSecret;
    if (!secret) throw notConfigured();
    // Default tolerance: 300 seconds, so an old captured delivery cannot be replayed.
    return Stripe.webhooks.constructEvent(rawBody, signature, secret);
}

/** Tests only: replace the Stripe client and webhook secret (null restores). */
function setStripeClient(fakeClient, webhookSecret) {
    override = fakeClient ? { client: fakeClient, webhookSecret } : null;
}

module.exports = { getStripe, paymentsEnabled, constructWebhookEvent, setStripeClient };
