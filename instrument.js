/**
 * Preloaded before anything else:  node --import ./instrument.js server.js
 *
 * Sentry must be initialised before Express, pg and Redis are required, so it
 * can instrument them for tracing (Assignment 7). With no SENTRY_DSN this file
 * does nothing and the app runs exactly as before.
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });

const { initSentry } = require("./config/sentry");

try {
    const config = initSentry();
    if (config.enabled) {
        console.log(`Sentry enabled: environment=${config.environment} release=${config.release} tracesSampleRate=${config.tracesSampleRate}`);
    } else {
        console.log("Sentry disabled: SENTRY_DSN is not set.");
    }
} catch (error) {
    // An invalid SENTRY_* value stops startup, like other config errors.
    console.error(`Invalid Sentry configuration: ${error.message}`);
    process.exit(1);
}
