// Entry point: starts the HTTP server. The Express app itself lives in app.js
// so the automated tests can run it in-process on a random port.
const Sentry = require("@sentry/node");

const app = require("./app");
const { flushSentry } = require("./config/sentry");
const pool = require("./config/db");
const { getRedis } = require("./config/redis");
const { aiConfig } = require("./config/ai");
const { mentionConfig } = require("./config/mentions");
const { stripeConfig } = require("./config/stripe");
const gptWorker = require("./services/gptMentionWorker");

const PORT = process.env.PORT || 5000;

/**
 * Startup failures happen outside any request, so they are reported here
 * explicitly (Assignment 7) and sent before the process exits. `details` must
 * be bounded, non-personal values (table names, error codes).
 */
async function failStartup(message, error, details = {}) {
    console.error(message);
    Sentry.withScope((scope) => {
        scope.setTag("component", "startup");
        scope.setContext("nivibox", details);
        if (error) Sentry.captureException(error);
        else Sentry.captureMessage(message, "fatal");
    });
    await flushSentry();
    process.exit(1);
}

// Tables added by later migrations. Starting without them would make most
// requests fail with a 500, so refuse to start and say exactly what to run.
const REQUIRED_TABLES = {
    user_profile_photos: "003_profile_photos_and_name_changes.sql",
    user_name_changes: "003_profile_photos_and_name_changes.sql",
    post_categories: "004_post_categories.sql",
    post_likes: "005_post_likes_and_shares.sql",
    post_shares: "005_post_likes_and_shares.sql",
    audit_logs: "006_audit_logs.sql",
    moderation_results: "007_ai_moderation_and_roles.sql",
    moderation_decisions: "007_ai_moderation_and_roles.sql",
    post_mentions: "010_gpt_mentions.sql",
    comment_mentions: "010_gpt_mentions.sql",
    ai_mention_jobs: "010_gpt_mentions.sql",
    payment_transactions: "011_stripe_badge_payments.sql",
    stripe_webhook_events: "011_stripe_badge_payments.sql",
    user_badges: "011_stripe_badge_payments.sql",
    integration_pairing_codes: "012_agent_integrations.sql",
    integration_connections: "012_agent_integrations.sql",
    integration_delete_approvals: "012_agent_integrations.sql"
};

// Columns added to EXISTING tables by later migrations ("table.column").
const REQUIRED_COLUMNS = {
    "users.role": "007_ai_moderation_and_roles.sql",
    "posts.moderation_status": "007_ai_moderation_and_roles.sql",
    "posts.summary_status": "007_ai_moderation_and_roles.sql",
    "comments.moderation_status": "007_ai_moderation_and_roles.sql",
    "posts.visibility": "008_post_visibility.sql",
    "users.email_notifications": "009_email_notifications.sql",
    "users.account_type": "010_gpt_mentions.sql",
    "posts.content_version": "010_gpt_mentions.sql"
};

async function checkSchema() {
    const { rows } = await pool.query(
        "SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass('public.' || name) IS NULL",
        [Object.keys(REQUIRED_TABLES)]
    );

    const { rows: missingColumns } = await pool.query(
        `SELECT req.name
         FROM unnest($1::text[]) AS req(name)
         WHERE NOT EXISTS (
             SELECT 1 FROM information_schema.columns c
             WHERE c.table_schema = 'public'
               AND c.table_name = split_part(req.name, '.', 1)
               AND c.column_name = split_part(req.name, '.', 2))`,
        [Object.keys(REQUIRED_COLUMNS)]
    );

    if (rows.length > 0 || missingColumns.length > 0) {
        const scripts = [...new Set([
            ...rows.map((r) => REQUIRED_TABLES[r.name]),
            ...missingColumns.map((r) => REQUIRED_COLUMNS[r.name])
        ])];
        const missing = [...rows.map((r) => r.name), ...missingColumns.map((r) => r.name)];
        console.error(`Database "${process.env.DB_NAME}" is missing: ${missing.join(", ")}.`);
        await failStartup(
            `Run migrations/${scripts.join(", ")} on it first (see README.md).`,
            null,
            { check: "schema", missing: missing.slice(0, 20), migrations: scripts }
        );
    }
}

checkSchema()
    .then(() => {
        // Express 5 passes startup errors (e.g. EADDRINUSE) to this callback.
        app.listen(PORT, (error) => {
            if (error) {
                failStartup(`Failed to start server on port ${PORT}: ${error.message}`, error, { check: "listen", code: error.code || "unknown" });
                return;
            }

            console.log(`Server running on http://localhost:${PORT}`);
            console.log(`Accepting requests from ${app.locals.clientOrigin}`);

            // Model names only; the API key is never logged.
            if (aiConfig.enabled) {
                console.log(`AI enabled: model=${aiConfig.model} moderation=${aiConfig.moderationModel} maxInputChars=${aiConfig.maxInputChars}`);
            } else {
                console.warn("AI disabled: OPENAI_API_KEY is not set. New posts and comments stay in pending_review until an admin reviews them.");
            }

            // Never logs a key or secret, only whether they are set.
            if (stripeConfig.enabled) {
                const product = stripeConfig.products.official_badge;
                console.log(`Stripe SANDBOX payments enabled: official badge = ${product.amountMinor} minor units ${product.currency}.` +
                    (stripeConfig.webhookEnabled ? "" : " STRIPE_WEBHOOK_SECRET is not set: payments cannot be confirmed."));
            } else {
                console.warn("Stripe payments disabled: STRIPE_SECRET_KEY is not set.");
            }

            // Connect the optional dashboard cache in the background. If Redis
            // is down the server still starts; it keeps retrying on its own.
            getRedis();

            // GPT mention jobs (Assignment 6): in this process unless
            // GPT_MENTION_WORKER=off (then run npm run worker separately).
            if (mentionConfig.worker === "inline") gptWorker.start();
            else console.log("GPT mention worker not started here (GPT_MENTION_WORKER=off): run npm run worker.");
        });
    })
    .catch((error) => failStartup(
        `Could not check the database schema: ${error.message}`,
        error,
        { check: "schema", code: error.code || "unknown" }
    ));
