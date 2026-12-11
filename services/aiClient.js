/**
 * The OpenAI text-model client shared by the AI features (category
 * suggestions, summary suggestions). Server side only.
 *
 * callStructured() makes ONE Responses API call with Structured Outputs
 * (text.format json_schema, strict) and returns the parsed JSON, or null when
 * the model refused. Every failure becomes an ApiError with a fixed, safe
 * message: never the key, never the provider's own text (it can quote request
 * details). The log line has only the error code and HTTP status.
 *
 *   503 AI_NOT_CONFIGURED   no OPENAI_API_KEY
 *   504 AI_TIMEOUT          no answer within OVERALL_TIMEOUT_MS
 *   503 AI_UNAVAILABLE      unreachable, overloaded (429) or any provider error
 *   502 AI_BAD_RESPONSE     incomplete or unreadable output
 *
 * store: false asks OpenAI not to keep the response.
 * Tests inject a fake client with setAiClient(); no network is used.
 */
const { OpenAI, APIError, APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } = require("openai");

const { aiConfig, getOpenAIKey } = require("../config/ai");
const ApiError = require("../utils/ApiError");

// Each attempt may take ATTEMPT_TIMEOUT_MS; the SDK retries once (429, 5xx,
// connection errors); the whole call is cut at OVERALL_TIMEOUT_MS, below the
// frontend's 15 s request timeout.
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_RETRIES = 1;
const OVERALL_TIMEOUT_MS = 12000;

let injectedClient = null;
let defaultClient = null;

/** Replaces the OpenAI client (tests). Pass null to go back to the real one. */
function setAiClient(client) {
    injectedClient = client;
}

function getClient() {
    if (injectedClient) return injectedClient;

    if (!aiConfig.enabled) {
        throw new ApiError(503, "AI_NOT_CONFIGURED", "AI features are not available on this server.");
    }
    if (!defaultClient) {
        defaultClient = new OpenAI({ apiKey: getOpenAIKey(), timeout: ATTEMPT_TIMEOUT_MS, maxRetries: MAX_RETRIES });
    }
    return defaultClient;
}

const unavailable = (message) => new ApiError(503, "AI_UNAVAILABLE", message);
const badResponse = () => new ApiError(502, "AI_BAD_RESPONSE", "The AI service returned an unexpected answer. Please try again.");

/** Maps anything the SDK (or the timeout) throws to an ApiError with a fixed message. */
function toApiError(err) {
    if (err instanceof ApiError) return err;

    if (err instanceof APIConnectionTimeoutError || err instanceof APIUserAbortError ||
        (err && (err.name === "TimeoutError" || err.name === "AbortError"))) {
        return new ApiError(504, "AI_TIMEOUT", "The AI service did not answer in time. Please try again.");
    }
    if (err instanceof APIConnectionError) {
        return unavailable("The AI service could not be reached. Please try again.");
    }
    if (err instanceof APIError && err.status === 429) {
        return unavailable("The AI service is busy. Please try again in a moment.");
    }
    return unavailable("The AI service failed. Please try again.");
}

/**
 * The model's JSON from a Responses API result, or null for a refusal.
 * Throws AI_BAD_RESPONSE for an incomplete or unreadable result.
 */
function readOutput(response) {
    if (!response || typeof response !== "object" || response.status !== "completed" || !Array.isArray(response.output)) {
        throw badResponse();
    }

    let text = "";
    for (const item of response.output) {
        if (!item || item.type !== "message" || !Array.isArray(item.content)) continue;
        for (const part of item.content) {
            if (part && part.type === "refusal") return null;
            if (part && part.type === "output_text" && typeof part.text === "string") text += part.text;
        }
    }

    try {
        return JSON.parse(text);
    } catch {
        throw badResponse();
    }
}

/**
 * One structured call. `label` names the feature in the log line only.
 * Resolves to the parsed JSON object, or null if the model refused.
 */
async function callStructured({ label, instructions, input, schemaName, schema, maxOutputTokens }) {
    let response;
    try {
        response = await getClient().responses.create(
            {
                model: aiConfig.model,
                instructions,
                input,
                text: { format: { type: "json_schema", name: schemaName, strict: true, schema } },
                max_output_tokens: maxOutputTokens,
                store: false
            },
            { timeout: ATTEMPT_TIMEOUT_MS, maxRetries: MAX_RETRIES, signal: AbortSignal.timeout(OVERALL_TIMEOUT_MS) }
        );
        return readOutput(response);
    } catch (err) {
        const apiError = toApiError(err);
        const status = err instanceof APIError && Number.isInteger(err.status) ? ` (HTTP ${err.status})` : "";
        console.warn(`[ai] ${label} failed: ${apiError.code}${status}`);
        throw apiError;
    }
}

/**
 * One plain-text Responses API call (GPT mention answers). Resolves to the
 * answer text (response.output_text), "" when there is none, or null when the
 * model refused. Errors are mapped exactly like callStructured. A reply cut
 * at max_output_tokens is still returned (status "incomplete").
 */
async function callText({ label, instructions, input, maxOutputTokens }) {
    let response;
    try {
        response = await getClient().responses.create(
            { model: aiConfig.model, instructions, input, max_output_tokens: maxOutputTokens, store: false },
            { timeout: ATTEMPT_TIMEOUT_MS, maxRetries: MAX_RETRIES, signal: AbortSignal.timeout(OVERALL_TIMEOUT_MS) }
        );
    } catch (err) {
        const apiError = toApiError(err);
        const status = err instanceof APIError && Number.isInteger(err.status) ? ` (HTTP ${err.status})` : "";
        console.warn(`[ai] ${label} failed: ${apiError.code}${status}`);
        throw apiError;
    }

    if (!response || typeof response !== "object" || !Array.isArray(response.output) ||
        !["completed", "incomplete"].includes(response.status)) {
        throw badResponse();
    }

    let text = "";
    for (const item of response.output) {
        if (!item || item.type !== "message" || !Array.isArray(item.content)) continue;
        for (const part of item.content) {
            if (part && part.type === "refusal") return null;
            if (part && part.type === "output_text" && typeof part.text === "string") text += part.text;
        }
    }
    // The SDK also offers response.output_text (the same concatenation).
    if (!text && typeof response.output_text === "string") text = response.output_text;
    return text.trim();
}

/** True when an OpenAI client is available (a key is configured, or tests injected a fake). */
function isAiAvailable() {
    return Boolean(injectedClient) || aiConfig.enabled;
}

/** Collapses whitespace to single spaces and cuts to `max` characters (with "…"). "" if not a string. */
function cleanLine(value, max) {
    if (typeof value !== "string") return "";
    const oneLine = value.replace(/\s+/g, " ").trim();
    const chars = Array.from(oneLine);
    return chars.length <= max ? oneLine : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

module.exports = { callStructured, callText, isAiAvailable, setAiClient, cleanLine, OVERALL_TIMEOUT_MS };
