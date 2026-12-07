/**
 * Brevo transactional email client (server side only).
 *
 * sendEmail() makes ONE call to Brevo's REST API,
 * POST https://api.brevo.com/v3/smtp/email, with the key in the "api-key"
 * header, and resolves to { messageId }. It uses Node's built-in fetch, so no
 * extra dependency is needed.
 *
 * Every failure becomes an EmailError with a fixed code (never the key, never
 * Brevo's response text, which can quote the request):
 *   EMAIL_NOT_CONFIGURED   no BREVO_API_KEY
 *   EMAIL_TIMEOUT          no answer within TIMEOUT_MS
 *   EMAIL_UNREACHABLE      network error
 *   EMAIL_REJECTED         Brevo answered 4xx/5xx (err.status has the code)
 *
 * Tests inject a fake transport with setEmailTransport(); no network is used.
 */
const { emailConfig, getBrevoKey } = require("../config/email");

const BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email";
const TIMEOUT_MS = 10000;

class EmailError extends Error {
    constructor(code, status) {
        super(status ? `${code} (HTTP ${status})` : code);
        this.name = "EmailError";
        this.code = code;
        this.status = status;
    }
}

let injectedTransport = null;

/** Replaces the transport (tests): fn(payload) -> { messageId }. Pass null for the real Brevo API. */
function setEmailTransport(fn) {
    injectedTransport = fn;
}

/** True when an email can actually be handed to a transport. */
function isEmailEnabled() {
    return Boolean(injectedTransport) || emailConfig.enabled;
}

async function brevoTransport(payload) {
    let res;
    try {
        res = await fetch(BREVO_SEND_URL, {
            method: "POST",
            headers: { "api-key": getBrevoKey(), "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
    } catch (err) {
        if (err && (err.name === "TimeoutError" || err.name === "AbortError")) throw new EmailError("EMAIL_TIMEOUT");
        throw new EmailError("EMAIL_UNREACHABLE");
    }

    if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new EmailError("EMAIL_REJECTED", res.status);
    }

    const data = await res.json().catch(() => ({}));
    return { messageId: typeof data.messageId === "string" ? data.messageId : undefined };
}

/**
 * Sends one transactional email.
 * to: { email, name }; subject; html; text; tags: optional array of strings.
 */
async function sendEmail({ to, subject, html, text, tags }) {
    if (!injectedTransport && !emailConfig.enabled) throw new EmailError("EMAIL_NOT_CONFIGURED");

    const payload = {
        sender: { email: emailConfig.sender.email || "notifications@localhost", name: emailConfig.sender.name },
        to: [to.name ? { email: to.email, name: to.name } : { email: to.email }],
        subject,
        htmlContent: html,
        textContent: text
    };
    if (tags && tags.length > 0) payload.tags = tags;

    return (injectedTransport || brevoTransport)(payload);
}

module.exports = { sendEmail, setEmailTransport, isEmailEnabled, EmailError, BREVO_SEND_URL };
