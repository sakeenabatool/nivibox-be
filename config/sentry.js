/**
 * Sentry error monitoring and tracing for the API (Assignment 7).
 *
 * Loaded by instrument.js, which Node preloads (node --import ./instrument.js)
 * so Sentry can instrument Express, pg and Redis before they are required.
 *
 *   SENTRY_DSN                 Node project DSN. Empty = Sentry is off (no-op).
 *   SENTRY_ENVIRONMENT         default NODE_ENV, else "development"
 *   SENTRY_RELEASE             default "nivibox@development"; set the SAME value
 *                              as the frontend's VITE_SENTRY_RELEASE when deploying
 *   SENTRY_TRACES_SAMPLE_RATE  0..1; default 1.0 in development, 0.1 in production
 *   SENTRY_DEBUG_ROUTES        "true" mounts POST /api/debug/sentry-error (a
 *                              controlled 500). Never mounted when NODE_ENV=production.
 *
 * Privacy: dataCollection turns off every category of personal data the SDK
 * would collect by default (request bodies, headers, cookies, query strings,
 * user info, local variables, DB parameters, AI prompts/answers), console
 * breadcrumbs are disabled, and utils/telemetryScrub.js cleans every event,
 * breadcrumb and span once more before it is sent.
 */
const Sentry = require("@sentry/node");

const { scrubEvent, scrubBreadcrumb, scrubSpan } = require("../utils/telemetryScrub");

const DSN_PATTERN = /^https:\/\/[0-9a-f]+@[\w.-]+\/\d+$/i;

class SentryConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = "SentryConfigError";
    }
}

/** Reads and validates the SENTRY_* settings. Throws SentryConfigError. */
function loadSentryConfig(env = process.env) {
    const dsn = String(env.SENTRY_DSN || "").trim();
    const environment = String(env.SENTRY_ENVIRONMENT || env.NODE_ENV || "development").trim();
    const release = String(env.SENTRY_RELEASE || "nivibox@development").trim();
    const production = environment === "production";

    if (dsn && !DSN_PATTERN.test(dsn)) {
        throw new SentryConfigError("SENTRY_DSN must look like https://<key>@<host>/<project id> (copy it from Sentry > Project settings > Client Keys)");
    }

    const rawRate = String(env.SENTRY_TRACES_SAMPLE_RATE ?? "").trim();
    const tracesSampleRate = rawRate === "" ? (production ? 0.1 : 1.0) : Number(rawRate);
    if (!Number.isFinite(tracesSampleRate) || tracesSampleRate < 0 || tracesSampleRate > 1) {
        throw new SentryConfigError("SENTRY_TRACES_SAMPLE_RATE must be a number between 0 and 1");
    }

    const debugRoutes = env.SENTRY_DEBUG_ROUTES === "true" && env.NODE_ENV !== "production";

    return Object.freeze({ enabled: dsn !== "", dsn, environment, release, tracesSampleRate, debugRoutes });
}

// Nothing personal is collected by the SDK itself (all categories off).
const DATA_COLLECTION = Object.freeze({
    userInfo: false,
    cookies: false,
    httpHeaders: false,
    httpBodies: [],
    urlQueryParams: false,
    graphQL: { document: false, variables: false },
    genAI: { inputs: false, outputs: false },
    mcp: { inputs: false, outputs: false },
    databaseQueryData: false,
    queues: false,
    stackFrameVariables: false
});

/**
 * Initialises Sentry once. `overrides` is for tests (e.g. a fake transport).
 * Returns the config; with no DSN nothing is initialised and every Sentry.*
 * call in the app is a no-op.
 */
function initSentry(overrides = {}, env = process.env) {
    const config = loadSentryConfig({ ...env, ...(overrides.dsn ? { SENTRY_DSN: overrides.dsn } : {}) });
    if (!config.enabled) return config;
    if (Sentry.isInitialized()) return config;

    Sentry.init({
        dsn: config.dsn,
        environment: config.environment,
        release: config.release,
        tracesSampleRate: config.tracesSampleRate,
        includeServerName: false,        // the machine name can be personal
        dataCollection: DATA_COLLECTION,
        maxBreadcrumbs: 50,
        integrations: (defaults) => [
            // Console breadcrumbs could echo anything that was logged.
            // Dedupe drops an event identical to the previous one; on a server
            // the same bug hit by two requests is two events (each request is
            // still reported once: errorHandler is the only capture point).
            ...defaults.filter((i) => !["Console", "Express", "Dedupe"].includes(i.name)),
            // Errors are captured ONCE, by middleware/errorHandler.js, which
            // knows which ones are expected (4xx). The integration only traces.
            Sentry.expressIntegration({ shouldHandleError: false })
        ],
        beforeSend: (event) => scrubEvent(event),
        beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
        beforeSendSpan: (span) => scrubSpan(span),
        ...overrides
    });

    return config;
}

/** Waits (bounded) until queued events are sent; for use before process.exit. */
async function flushSentry(timeoutMs = 2000) {
    if (!Sentry.isInitialized()) return;
    try {
        await Sentry.flush(timeoutMs);
    } catch {
        // Never block shutdown on monitoring.
    }
}

module.exports = { loadSentryConfig, initSentry, flushSentry, SentryConfigError, DATA_COLLECTION };
