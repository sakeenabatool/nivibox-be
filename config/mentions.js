/**
 * GPT mention settings (Assignment 6), read from the environment ONCE and
 * validated like config/ai.js. The OpenAI key and model come from
 * config/ai.js (OPENAI_API_KEY, OPENAI_MODEL).
 *
 *   GPT_MENTION_HOURLY_LIMIT    default 20, 1..1000. GPT answers one user may
 *                               request per hour (counted from created jobs).
 *   GPT_MENTION_MAX_ATTEMPTS    default 3, 1..10. OpenAI attempts per job
 *                               before it is marked failed.
 *   GPT_MENTION_RETRY_SECONDS   default 15, 1..3600. First retry delay; it
 *                               doubles on every further attempt.
 *   GPT_MENTION_MAX_OUTPUT_TOKENS  default 400, 16..4000.
 *   GPT_MENTION_WORKER          "inline" (default): the API server also runs
 *                               the worker. "off": run it separately with
 *                               npm run worker.
 *   GPT_MENTION_POLL_MS         default 2000, 200..60000. Worker poll interval.
 */
const DEFAULTS = Object.freeze({
    hourlyLimit: 20, maxAttempts: 3, retrySeconds: 15, maxOutputTokens: 400, worker: "inline", pollMs: 2000
});

class MentionConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = "MentionConfigError";
    }
}

function readInt(env, name, min, max, fallback, errors) {
    const raw = env[name] === undefined ? "" : String(env[name]).trim();
    if (raw === "") return fallback;
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max) {
        errors.push(`${name} must be an integer between ${min} and ${max}`);
        return fallback;
    }
    return Number(raw);
}

function loadMentionConfig(env = process.env) {
    const errors = [];
    const worker = (env.GPT_MENTION_WORKER === undefined ? "" : String(env.GPT_MENTION_WORKER).trim().toLowerCase()) || DEFAULTS.worker;
    if (!["inline", "off"].includes(worker)) errors.push("GPT_MENTION_WORKER must be inline or off");

    const config = {
        hourlyLimit: readInt(env, "GPT_MENTION_HOURLY_LIMIT", 1, 1000, DEFAULTS.hourlyLimit, errors),
        maxAttempts: readInt(env, "GPT_MENTION_MAX_ATTEMPTS", 1, 10, DEFAULTS.maxAttempts, errors),
        retrySeconds: readInt(env, "GPT_MENTION_RETRY_SECONDS", 1, 3600, DEFAULTS.retrySeconds, errors),
        maxOutputTokens: readInt(env, "GPT_MENTION_MAX_OUTPUT_TOKENS", 16, 4000, DEFAULTS.maxOutputTokens, errors),
        pollMs: readInt(env, "GPT_MENTION_POLL_MS", 200, 60000, DEFAULTS.pollMs, errors),
        worker
    };

    if (errors.length > 0) {
        throw new MentionConfigError(`Invalid GPT mention configuration in backend/.env:\n  - ${errors.join("\n  - ")}`);
    }
    return Object.freeze(config);
}

const mentionConfig = loadMentionConfig();

module.exports = { mentionConfig, loadMentionConfig, MentionConfigError, DEFAULTS };
