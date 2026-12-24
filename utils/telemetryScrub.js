/**
 * Privacy filter for everything sent to Sentry (Assignment 7).
 *
 * The SDK is already configured to collect no request bodies, headers,
 * cookies, query strings, local variables, database parameters or AI
 * prompts/answers (config/sentry.js, dataCollection). These functions are the
 * second line of defence, run on every error event, breadcrumb and span just
 * before it leaves the process:
 *
 * - URLs keep only their path: no query string, no fragment, and avatar file
 *   names (private profile photos) are replaced.
 * - Free text (exception messages, breadcrumb messages) has e-mail addresses,
 *   API keys (OpenAI sk-, Brevo xkeysib-/xsmtpsib-, Sentry sntrys_/sntryu_),
 *   bearer tokens and key=value secrets masked.
 * - The user is reduced to the internal numeric id.
 * - request data, cookies, headers, extra data and unknown contexts are dropped.
 *
 * Pure functions (no Sentry import), so they are unit-tested directly.
 */

const FILTERED = "[Filtered]";

const SECRET_PATTERNS = [
    [/\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}/g, FILTERED],         // OpenAI keys
    [/\bx(?:keysib|smtpsib)-[A-Za-z0-9-]{8,}/g, FILTERED],                // Brevo keys
    [/\bsntr[a-z]{1,2}_[A-Za-z0-9_=+/-]{8,}/g, FILTERED],                 // Sentry auth tokens
    [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, `Bearer ${FILTERED}`],
    [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]"],
    // key=value / key: value pairs whose key names a secret
    [/\b(password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|session|dsn)(["']?\s*[:=]\s*)(["']?)[^\s"'&;,]+/gi,
        (_m, key, sep, quote) => `${key}${sep}${quote}${FILTERED}`]
];

/** Masks secrets and e-mail addresses in free text. Non-strings pass through. */
function scrubText(value) {
    if (typeof value !== "string") return value;
    let out = value;
    for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
    return out;
}

/**
 * A URL (absolute or relative) without query string or fragment, with avatar
 * file names masked. "https://api.x/api/posts?q=a#b" -> "https://api.x/api/posts".
 */
function stripUrl(value) {
    if (typeof value !== "string") return value;
    let out = value.split(/[?#]/, 1)[0];
    out = out.replace(/(\/uploads\/avatars\/)[^/\s]+/g, "$1[file]");
    return scrubText(out);
}

// Contexts the SDK adds that hold only technical data; anything else is dropped.
const SAFE_CONTEXTS = new Set(["trace", "runtime", "os", "app", "device", "culture", "cloud_resource", "browser", "react", "nivibox"]);

/** A user object reduced to { id } (or undefined). */
function safeUser(user) {
    if (!user || user.id === undefined || user.id === null || user.id === "") return undefined;
    return { id: String(user.id) };
}

function scrubException(exception) {
    if (!exception || !Array.isArray(exception.values)) return;
    for (const ex of exception.values) {
        ex.value = scrubText(ex.value);
        const frames = ex.stacktrace && ex.stacktrace.frames;
        if (Array.isArray(frames)) for (const frame of frames) delete frame.vars;
    }
}

/**
 * Breadcrumbs: console output is dropped (it can echo anything); HTTP
 * breadcrumbs keep method, status and the path only; navigation keeps paths;
 * everything else keeps a scrubbed message and no data.
 */
function scrubBreadcrumb(crumb) {
    if (!crumb) return null;
    const category = crumb.category || "";
    if (category === "console") return null;

    if (category === "xhr" || category === "fetch" || category === "http" || crumb.type === "http") {
        const data = crumb.data || {};
        return {
            ...crumb,
            message: undefined,
            data: {
                method: data.method,
                status_code: data.status_code,
                url: stripUrl(data.url)
            }
        };
    }

    if (category === "navigation") {
        const data = crumb.data || {};
        return { ...crumb, message: undefined, data: { from: stripUrl(data.from), to: stripUrl(data.to) } };
    }

    // ui.click / ui.input messages are CSS selectors; drop attribute values (titles, aria-labels).
    const message = category.startsWith("ui.") && typeof crumb.message === "string"
        ? crumb.message.replace(/\[([\w-]+)=("[^"]*"|'[^']*'|[^\]]*)\]/g, "[$1]")
        : scrubText(crumb.message);

    return { ...crumb, message, data: undefined };
}

/** Error and message events (beforeSend). Returns the cleaned event. */
function scrubEvent(event) {
    if (!event) return event;

    if (event.request) {
        event.request = {
            method: event.request.method,
            url: stripUrl(event.request.url)
        };
    }

    const user = safeUser(event.user);
    if (user) event.user = user;
    else delete event.user;

    delete event.extra;

    if (event.contexts) {
        for (const key of Object.keys(event.contexts)) {
            if (!SAFE_CONTEXTS.has(key)) delete event.contexts[key];
        }
    }

    if (event.tags) {
        for (const [key, value] of Object.entries(event.tags)) {
            event.tags[key] = /url|path/i.test(key) ? stripUrl(value) : scrubText(value);
        }
    }

    if (typeof event.transaction === "string") event.transaction = stripUrl(event.transaction);
    if (typeof event.message === "string") event.message = scrubText(event.message);
    if (event.logentry && typeof event.logentry.message === "string") {
        event.logentry = { message: scrubText(event.logentry.message) };
    }

    scrubException(event.exception);

    if (Array.isArray(event.breadcrumbs)) {
        event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb).filter(Boolean);
    }

    return event;
}

// Span attributes that may carry personal data or content: always dropped.
const DROP_ATTRIBUTE = /header|cookie|body|query|user_agent|useragent|client\.address|client_ip|peer\.ip|net\.sock|user\.(email|name|username|ip|full_name)|enduser|db\.query\.parameter|db\.operation\.parameter|db\.response|gen_ai\.(input|output|prompt|request\.messages|response\.text|system_instructions|tool\.(input|output|call\.arguments|call\.result))|messaging\.message\.body/i;

// Span attributes holding a URL or path: kept without the query string.
const URL_ATTRIBUTE = /(^|\.)(url|target|path|route|full)(\.|$)|^http\.url|^url\./i;

function attributeValue(attr) {
    // Streamed spans may wrap values as { value, type }.
    return attr && typeof attr === "object" && "value" in attr ? attr.value : attr;
}

function setAttributeValue(attributes, key, value) {
    const attr = attributes[key];
    if (attr && typeof attr === "object" && "value" in attr) attributes[key] = { ...attr, value };
    else attributes[key] = value;
}

/** Redis statements keep the command and key only ("SETEX dashboard:12:7 ..."). */
function shortRedisStatement(statement) {
    if (typeof statement !== "string") return statement;
    return statement.trim().split(/\s+/).slice(0, 2).join(" ");
}

/** Streamed spans (beforeSendSpan). Returns the cleaned span. */
function scrubSpan(span) {
    if (!span) return span;
    if (typeof span.name === "string") span.name = stripUrl(span.name);

    const attributes = span.attributes || {};
    const isRedis = ["redis", "ioredis"].includes(String(attributeValue(attributes["db.system"]) || attributeValue(attributes["db.system.name"]) || "").toLowerCase());

    for (const key of Object.keys(attributes)) {
        if (DROP_ATTRIBUTE.test(key)) {
            delete attributes[key];
            continue;
        }
        const value = attributeValue(attributes[key]);
        if (typeof value !== "string") continue;

        if (isRedis && (key === "db.statement" || key === "db.query.text")) {
            setAttributeValue(attributes, key, shortRedisStatement(value));
        } else if (URL_ATTRIBUTE.test(key)) {
            setAttributeValue(attributes, key, stripUrl(value));
        } else {
            setAttributeValue(attributes, key, scrubText(value));
        }
    }
    return span;
}

module.exports = { scrubText, stripUrl, scrubEvent, scrubBreadcrumb, scrubSpan, safeUser, FILTERED };
