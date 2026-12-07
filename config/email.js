/**
 * Email notification configuration (Brevo transactional email), read from
 * the environment ONCE and validated, like config/ai.js.
 *
 *   BREVO_API_KEY        optional. Your Brevo v3 API key (xkeysib-...). Without
 *                        it, email notifications are disabled
 *                        (emailConfig.enabled === false) and nothing is sent.
 *                        An SMTP key (xsmtpsib-...) does NOT work with the API.
 *   BREVO_SENDER_EMAIL   required when BREVO_API_KEY is set. Must be a sender
 *                        or domain verified in Brevo (Senders, Domains).
 *   BREVO_SENDER_NAME    default "Nivibox". Display name of the sender.
 *   APP_BASE_URL         default CLIENT_ORIGIN, else http://localhost:5173.
 *                        Links in emails point here (e.g. <APP_BASE_URL>/posts/7).
 *
 * An invalid value throws at startup with the variable NAME only, never its
 * value. The API key is a NON-ENUMERABLE property: it is left out of
 * console.log, JSON.stringify and spreads. Read it only via getBrevoKey().
 */

const DEFAULTS = Object.freeze({ senderName: "Nivibox", appBaseUrl: "http://localhost:5173" });

// Brevo v3 API keys: "xkeysib-" followed by hex and a suffix.
const KEY_PATTERN = /^xkeysib-[A-Za-z0-9-]{20,}$/;
const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

class EmailConfigError extends Error {
    constructor(message) {
        super(message);
        this.name = "EmailConfigError";
    }
}

function readOptional(env, name) {
    const raw = env[name];
    if (raw === undefined) return undefined;
    const value = String(raw).trim();
    return value === "" ? undefined : value;
}

/** Builds a validated config from `env` (process.env by default; tests pass their own). */
function loadEmailConfig(env = process.env) {
    const errors = [];

    const apiKey = readOptional(env, "BREVO_API_KEY");
    if (apiKey !== undefined && !KEY_PATTERN.test(apiKey)) {
        // Never echo the value: it may be a real (mistyped) key.
        errors.push(apiKey.startsWith("xsmtpsib-")
            ? "BREVO_API_KEY is an SMTP key; create an API key (xkeysib-...) under Brevo > SMTP & API > API Keys"
            : "BREVO_API_KEY must look like a Brevo API key (xkeysib-...), with no spaces or quotes");
    }

    const senderEmail = readOptional(env, "BREVO_SENDER_EMAIL");
    if (senderEmail !== undefined && (!EMAIL_PATTERN.test(senderEmail) || senderEmail.length > 255)) {
        errors.push("BREVO_SENDER_EMAIL must be an email address");
    }
    if (apiKey !== undefined && senderEmail === undefined) {
        errors.push("BREVO_SENDER_EMAIL is required when BREVO_API_KEY is set (use a sender verified in Brevo)");
    }

    const senderName = readOptional(env, "BREVO_SENDER_NAME") ?? DEFAULTS.senderName;
    if (senderName.length > 70 || /[\r\n<>"]/.test(senderName)) {
        errors.push("BREVO_SENDER_NAME must be at most 70 characters, without quotes or angle brackets");
    }

    let appBaseUrl = readOptional(env, "APP_BASE_URL") ?? readOptional(env, "CLIENT_ORIGIN") ?? DEFAULTS.appBaseUrl;
    try {
        const url = new URL(appBaseUrl);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
        appBaseUrl = appBaseUrl.replace(/\/+$/, "");
    } catch {
        errors.push("APP_BASE_URL must be an http(s) URL such as https://nivibox.example.com");
    }

    if (errors.length > 0) {
        throw new EmailConfigError(`Invalid email configuration in backend/.env:\n  - ${errors.join("\n  - ")}`);
    }

    const config = {
        enabled: apiKey !== undefined,
        sender: { email: senderEmail, name: senderName },
        appBaseUrl
    };
    Object.defineProperty(config, "apiKey", { value: apiKey, enumerable: false, writable: false, configurable: false });

    return Object.freeze(config);
}

const emailConfig = loadEmailConfig();

/** The Brevo API key, or undefined when email is disabled. Only for the HTTP request header. */
function getBrevoKey() {
    return emailConfig.apiKey;
}

module.exports = { emailConfig, getBrevoKey, loadEmailConfig, EmailConfigError, DEFAULTS };
