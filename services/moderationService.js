/**
 * Automated moderation of posts and comments with the OpenAI Moderation API
 * (official `openai` package, server side only).
 *
 * Two layers:
 *   moderateText(text)          one API call. Returns { flagged, categories,
 *                               scores, model } or throws ModerationError.
 *   checkText(text)             never throws: { outcome: 'clean' | 'flagged' |
 *                               'error', result?, error? }. Used by the post
 *                               and comment services before they write.
 * plus the helpers those services share: resolveStatus (outcome -> stored
 * status and reason), recordCheck (moderation_results row), adminReviewRequired
 * and describeCheck (the `moderation` object returned to the author).
 *
 * Fail closed: an error, a timeout, a malformed response or a missing API key
 * never publishes anything; the content stays 'pending_review'.
 *
 * Nothing secret leaves this module: errors carry fixed messages written here
 * (never the provider's text, which can quote part of the key), logs contain
 * only an error code and HTTP status, and moderation_results stores only the
 * classifier output, the model name and that same code.
 *
 * Tests inject a fake client with setModerationClient(); no network is used.
 */
const { OpenAI, APIError, APIConnectionError, APIConnectionTimeoutError, APIUserAbortError } = require("openai");

const { aiConfig, getOpenAIKey } = require("../config/ai");

// One attempt may take ATTEMPT_TIMEOUT_MS; the SDK retries once (429, 5xx,
// connection errors) with backoff; the whole call is cut at OVERALL_TIMEOUT_MS
// so a request never waits longer than that (the frontend gives up at 15 s).
const ATTEMPT_TIMEOUT_MS = 5000;
const MAX_RETRIES = 1;
const OVERALL_TIMEOUT_MS = 9000;

const CATEGORY_KEY = /^[a-z][a-z/_-]{0,63}$/;
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;

/**
 * Failure of one moderation call. `code` is stable and safe to store and
 * return; `message` is a fixed sentence; `providerStatus` is the HTTP status
 * from OpenAI when there was one. Every code is retryable from the user's
 * point of view (the content is kept, and the check can be repeated later).
 */
class ModerationError extends Error {
    constructor(code, message, providerStatus) {
        super(message);
        this.name = "ModerationError";
        this.code = code;
        this.retryable = true;
        this.providerStatus = Number.isInteger(providerStatus) ? providerStatus : undefined;
    }
}

let injectedClient = null;
let defaultClient = null;

/** Replaces the OpenAI client (tests). Pass null to go back to the real one. */
function setModerationClient(client) {
    injectedClient = client;
}

function getClient() {
    if (injectedClient) return injectedClient;

    if (!aiConfig.enabled) {
        throw new ModerationError("MODERATION_DISABLED", "Automated moderation is not configured (OPENAI_API_KEY is not set)");
    }

    if (!defaultClient) {
        defaultClient = new OpenAI({ apiKey: getOpenAIKey(), timeout: ATTEMPT_TIMEOUT_MS, maxRetries: MAX_RETRIES });
    }
    return defaultClient;
}

/** Maps anything the SDK (or the timeout) throws to a ModerationError with a fixed message. */
function toModerationError(err) {
    if (err instanceof ModerationError) return err;

    if (err instanceof APIConnectionTimeoutError || err instanceof APIUserAbortError ||
        (err && (err.name === "TimeoutError" || err.name === "AbortError"))) {
        return new ModerationError("MODERATION_TIMEOUT", "The moderation service did not answer in time");
    }
    if (err instanceof APIConnectionError) {
        return new ModerationError("MODERATION_CONNECTION_ERROR", "The moderation service could not be reached");
    }
    if (err instanceof APIError) {
        const status = err.status;
        if (status === 429) return new ModerationError("MODERATION_RATE_LIMITED", "The moderation service is busy", status);
        if (status === 401 || status === 403) {
            return new ModerationError("MODERATION_AUTH_ERROR", "The moderation service rejected the server's credentials", status);
        }
        return new ModerationError("MODERATION_PROVIDER_ERROR", "The moderation service returned an error", status);
    }
    return new ModerationError("MODERATION_PROVIDER_ERROR", "The moderation service failed unexpectedly");
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Keeps only well-formed category keys with values of the expected type. */
function pick(obj, type) {
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
        if (CATEGORY_KEY.test(key) && typeof value === type && (type !== "number" || Number.isFinite(value))) {
            out[key] = value;
        }
    }
    return out;
}

/**
 * Moderates one text with OpenAI. Resolves to
 *   { flagged: boolean, categories: {name: boolean}, scores: {name: number}, model: string }
 * or throws ModerationError.
 */
async function moderateText(text) {
    if (typeof text !== "string" || text.trim() === "") {
        throw new TypeError("moderateText: text must be a non-empty string");
    }

    let response;
    try {
        response = await getClient().moderations.create(
            { model: aiConfig.moderationModel, input: text },
            { timeout: ATTEMPT_TIMEOUT_MS, maxRetries: MAX_RETRIES, signal: AbortSignal.timeout(OVERALL_TIMEOUT_MS) }
        );
    } catch (err) {
        const error = toModerationError(err);
        // Code and status only: never the text, the provider message or headers.
        console.warn(`[moderation] ${error.code}${error.providerStatus ? ` status=${error.providerStatus}` : ""}`);
        throw error;
    }

    const result = response && Array.isArray(response.results) && response.results.length === 1 ? response.results[0] : null;

    if (!result || typeof result.flagged !== "boolean" || !isPlainObject(result.categories) || !isPlainObject(result.category_scores)) {
        console.warn("[moderation] MODERATION_INVALID_RESPONSE");
        throw new ModerationError("MODERATION_INVALID_RESPONSE", "The moderation service returned an unexpected response");
    }

    return {
        flagged: result.flagged,
        categories: pick(result.categories, "boolean"),
        scores: pick(result.category_scores, "number"),
        model: typeof response.model === "string" && MODEL_ID.test(response.model) ? response.model : aiConfig.moderationModel
    };
}

/** Like moderateText, but never throws: { outcome, result } or { outcome: 'error', error }. */
async function checkText(text) {
    try {
        const result = await moderateText(text);
        return { outcome: result.flagged ? "flagged" : "clean", result };
    } catch (err) {
        if (!(err instanceof ModerationError)) {
            console.error("[moderation] unexpected failure:", err);
        }
        return { outcome: "error", error: toModerationError(err) };
    }
}

// ---------------------------------------------------------------------------
// Shared by postService and commentService
// ---------------------------------------------------------------------------

/** What is moderated for a post: title and body together, as one text. */
function postText(title, body) {
    return `${title}\n\n${body}`;
}

/** Whitespace-insensitive form used to decide whether an edit is meaningful. */
function normalizeText(text) {
    return String(text).replace(/\s+/g, " ").trim();
}

/** Category names the classifier flagged, e.g. ["harassment", "violence"]. */
function flaggedCategories(result) {
    return Object.keys(result.categories).filter((k) => result.categories[k] === true).sort();
}

const REASON_ERROR = "Automated moderation is temporarily unavailable. Hidden from other users until the check succeeds.";
const REASON_AFTER_REJECTION = "Edited after an admin rejected it. Hidden from other users until an admin reviews it again.";

/**
 * Stored status and reason for a check outcome.
 *   clean   -> published (or pending_review when an admin's rejection stands)
 *   flagged -> pending_review, reason names the flagged categories
 *   error   -> pending_review, never published unchecked
 */
function resolveStatus(check, adminReviewNeeded) {
    if (check.outcome === "error") {
        return { status: "pending_review", reason: REASON_ERROR };
    }
    if (check.outcome === "flagged") {
        const categories = flaggedCategories(check.result);
        const list = categories.length > 0 ? ` (${categories.join(", ")})` : "";
        return {
            status: "pending_review",
            reason: `Flagged by automated moderation${list}. Hidden from other users until an admin reviews it.`.slice(0, 1000)
        };
    }
    if (adminReviewNeeded) {
        return { status: "pending_review", reason: REASON_AFTER_REJECTION };
    }
    return { status: "published", reason: null };
}

/**
 * True when automated moderation alone must not publish this item: it is
 * currently rejected, or the most recent admin decision on it was a
 * rejection. Otherwise an author could get rejected content published again
 * by editing it into something the classifier does not flag.
 */
async function adminReviewRequired(client, contentType, contentId, currentStatus) {
    if (currentStatus === "rejected") return true;

    const { rows } = await client.query(
        `SELECT decision FROM moderation_decisions
         WHERE content_type = $1 AND content_id = $2
         ORDER BY reviewed_at DESC, id DESC
         LIMIT 1`,
        [contentType, contentId]
    );
    return rows.length > 0 && rows[0].decision === "rejected";
}

/** Stores one check in moderation_results (classifier output or an error code; never text or secrets). */
async function recordCheck(client, contentType, contentId, check) {
    if (check.outcome === "error") {
        const { code, providerStatus } = check.error;
        await client.query(
            "INSERT INTO moderation_results (content_type, content_id, model, error) VALUES ($1, $2, $3, $4)",
            [contentType, contentId, aiConfig.moderationModel, providerStatus ? `${code} (HTTP ${providerStatus})` : code]
        );
        return;
    }

    const { flagged, categories, scores, model } = check.result;
    await client.query(
        `INSERT INTO moderation_results (content_type, content_id, flagged, categories, scores, model)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [contentType, contentId, flagged, JSON.stringify(categories), JSON.stringify(scores), model]
    );
}

/** The moderation status of the newest check of an item: { checked, error } or null if never checked. */
async function latestCheck(db, contentType, contentId) {
    const { rows } = await db.query(
        `SELECT error IS NOT NULL AS failed FROM moderation_results
         WHERE content_type = $1 AND content_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [contentType, contentId]
    );
    return rows.length === 0 ? null : { failed: rows[0].failed };
}

/**
 * The `moderation` object returned to the AUTHOR after a create, edit or
 * re-check. `noun` is "post" or "comment"; `recheckPath` is where to retry.
 *   checked    false when the edit changed no text (no new check was needed)
 *   outcome    'published' | 'flagged' | 'awaiting_admin' | 'error' | 'unchanged'
 *   retryable  true only after an error: POST recheckPath to try again
 */
function describeCheck(check, status, noun, recheckPath) {
    if (!check) {
        return { checked: false, status, outcome: "unchanged", retryable: false, message: null };
    }
    if (check.outcome === "error") {
        return {
            checked: false,
            status,
            outcome: "error",
            retryable: true,
            recheckPath,
            message: `Your ${noun} was saved, but automated moderation is unavailable right now, so it is hidden from ` +
                "other users. Please try the check again in a minute."
        };
    }
    if (check.outcome === "flagged") {
        return {
            checked: true,
            status,
            outcome: "flagged",
            retryable: false,
            message: `Your ${noun} was flagged by automated moderation and is hidden from other users until an admin reviews it.`
        };
    }
    if (status !== "published") {
        return {
            checked: true,
            status,
            outcome: "awaiting_admin",
            retryable: false,
            message: `Your ${noun} passed automated moderation but must be reviewed by an admin again because it was rejected before.`
        };
    }
    return { checked: true, status, outcome: "published", retryable: false, message: null };
}

module.exports = {
    moderateText,
    checkText,
    setModerationClient,
    ModerationError,
    postText,
    normalizeText,
    resolveStatus,
    adminReviewRequired,
    recordCheck,
    latestCheck,
    describeCheck,
    ATTEMPT_TIMEOUT_MS,
    OVERALL_TIMEOUT_MS
};
