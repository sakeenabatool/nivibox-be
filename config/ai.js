/**
 * AI configuration (Assignment 5): OpenAI credentials, model names and input
 * limits, read from the environment ONCE and validated.
 *
 *   OPENAI_API_KEY           optional. Without it, AI features are disabled
 *                            (aiConfig.enabled === false): category suggestions
 *                            and summaries are unavailable, and automated
 *                            moderation cannot run, so new content stays in
 *                            'pending_review' for an admin (fail closed).
 *   OPENAI_MODEL             default "gpt-6-luna": OpenAI's lowest-cost current
 *                            general text model for high-volume tasks
 *                            (developers.openai.com/api/docs/models, Dec 2026).
 *   OPENAI_MODERATION_MODEL  default "omni-moderation-latest"
 *                            (developers.openai.com/api/docs/guides/moderation).
 *   AI_MAX_INPUT_CHARS       default 12000, 500..100000. Upper bound on the text
 *                            sent to the text model (summaries, category
 *                            suggestions). A post is at most 255 + 10000
 *                            characters, so the default never truncates one.
 *   AI_RATE_LIMIT_MAX        default 10, 1..1000. Requests one user may make to
 *                            the AI endpoints (/api/ai/*) per window.
 *   AI_RATE_LIMIT_WINDOW_SECONDS  default 60, 1..86400. Length of that window.
 *
 * An invalid value throws at startup with the variable NAME only, never its
 * value. The API key is stored as a NON-ENUMERABLE property, so it is left out
 * of console.log(aiConfig), JSON.stringify(aiConfig), spreads and
 * Object.keys(); read it only through getOpenAIKey() when building the client.
 */

const DEFAULTS = Object.freeze({
    model: "gpt-6-luna",
    moderationModel: "omni-moderation-latest",
    maxInputChars: 12000,
    rateLimitMax: 10,
    rateLimitWindowSeconds: 60
});

const MAX_INPUT_CHARS_RANGE = Object.freeze({ min: 500, max: 100000 });
const RATE_LIMIT_MAX_RANGE = Object.freeze({ min: 1, max: 1000 });
const RATE_LIMIT_WINDOW_RANGE = Object.freeze({ min: 1, max: 86400 });

/** Reads an optional integer in [min, max]; pushes an error naming the variable (never its value). */
function readInt(env, name, { min, max }, fallback, errors) {
    const raw = readOptional(env, name);
    if (raw === undefined) return fallback;
    if (!/^\d{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max) {
        errors.push(`${name} must be an integer between ${min} and ${max}`);
        return fallback;
    }
    return Number(raw);
}

// Model ids such as "gpt-6-luna", "omni-moderation-latest", "ft:gpt-6-luna:org:x:id".
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

// OpenAI keys are "sk-" followed by URL-safe characters ("sk-proj-...", "sk-svcacct-...").
const KEY_PATTERN = /^sk-[A-Za-z0-9_-]{20,}$/;

class ConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = "ConfigError";
    }
}

/** Empty or whitespace-only counts as unset. */
function readOptional(env, name) {
    const raw = env[name];
    if (raw === undefined) return undefined;
    const value = String(raw).trim();
    return value === "" ? undefined : value;
}

/**
 * Builds a validated config object from `env` (process.env by default; tests
 * pass their own object). Throws ConfigError listing every invalid variable.
 */
function loadAiConfig(env = process.env) {
    const errors = [];

    const apiKey = readOptional(env, "OPENAI_API_KEY");
    if (apiKey !== undefined && !KEY_PATTERN.test(apiKey)) {
        // Never echo the value: it may be a real (mistyped) key.
        errors.push("OPENAI_API_KEY must look like an OpenAI secret key (sk-...), with no spaces or quotes");
    }

    const model = readOptional(env, "OPENAI_MODEL") ?? DEFAULTS.model;
    if (!MODEL_PATTERN.test(model)) {
        errors.push("OPENAI_MODEL must be a model id such as gpt-6-luna");
    }

    const moderationModel = readOptional(env, "OPENAI_MODERATION_MODEL") ?? DEFAULTS.moderationModel;
    if (!MODEL_PATTERN.test(moderationModel)) {
        errors.push("OPENAI_MODERATION_MODEL must be a model id such as omni-moderation-latest");
    }

    const maxInputChars = readInt(env, "AI_MAX_INPUT_CHARS", MAX_INPUT_CHARS_RANGE, DEFAULTS.maxInputChars, errors);
    const rateLimitMax = readInt(env, "AI_RATE_LIMIT_MAX", RATE_LIMIT_MAX_RANGE, DEFAULTS.rateLimitMax, errors);
    const rateLimitWindowSeconds = readInt(
        env, "AI_RATE_LIMIT_WINDOW_SECONDS", RATE_LIMIT_WINDOW_RANGE, DEFAULTS.rateLimitWindowSeconds, errors);

    if (errors.length > 0) {
        throw new ConfigError(`Invalid AI configuration in backend/.env:\n  - ${errors.join("\n  - ")}`);
    }

    const config = {
        enabled: apiKey !== undefined,
        model,
        moderationModel,
        maxInputChars,
        rateLimitMax,
        rateLimitWindowSeconds
    };

    // Hidden from enumeration, serialisation and inspection; read-only.
    Object.defineProperty(config, "apiKey", { value: apiKey, enumerable: false, writable: false, configurable: false });

    return Object.freeze(config);
}

const aiConfig = loadAiConfig();

/** The OpenAI API key, or undefined when AI is disabled. Only for constructing the API client. */
function getOpenAIKey() {
    return aiConfig.apiKey;
}

module.exports = {
    aiConfig, getOpenAIKey, loadAiConfig, ConfigError, DEFAULTS,
    MAX_INPUT_CHARS_RANGE, RATE_LIMIT_MAX_RANGE, RATE_LIMIT_WINDOW_RANGE
};
