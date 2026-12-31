/** HTTP client for the local Nivibox API. Never logs a token, code, request or response. */

export const PROVIDERS = ["chatgpt", "claude", "antigravity"];
export const DEFAULT_API_URL = "http://127.0.0.1:5000";
const TIMEOUT_MS = 20_000;

export class NiviboxError extends Error {
    constructor(code, message, status = 0) {
        super(message);
        this.name = "NiviboxError";
        this.code = code;
        this.status = status;
    }
}

/** Only this computer: the credential must never travel to another host. */
export function checkApiUrl(value) {
    let url;
    try { url = new URL(value || DEFAULT_API_URL); } catch { url = null; }
    if (!url || url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password) {
        throw new NiviboxError("BAD_API_URL", "NIVIBOX_API_URL must be an http address on this computer, such as http://127.0.0.1:5000");
    }
    return url.origin;
}

async function send(apiUrl, method, path, { body, headers = {} } = {}) {
    let response;
    try {
        response = await fetch(apiUrl + path, {
            method,
            redirect: "error",
            signal: AbortSignal.timeout(TIMEOUT_MS),
            headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
    } catch {
        throw new NiviboxError("LOCAL_SERVER_OFFLINE", "Local server is offline. Start the Nivibox backend (npm run dev) and try again.");
    }

    const json = await response.json().catch(() => null);
    if (response.ok && json?.success) return json.data;

    const error = json?.error;
    const details = Array.isArray(error?.details) ? error.details.map((d) => d.message).filter(Boolean).join(". ") : "";
    throw new NiviboxError(error?.code || "UNEXPECTED_RESPONSE", details || error?.message || "Nivibox gave an unexpected answer.", response.status);
}

/** Swaps a one-time pairing code for this agent's token. */
export function exchangeCode({ apiUrl, provider, code }) {
    return send(apiUrl, "POST", "/api/integrations/exchange", { body: { code, provider } });
}

/** An API bound to one provider; `getToken({ refresh })` supplies the credential. */
export function createApi({ apiUrl, provider, getToken }) {
    async function attempt(token, method, path, body) {
        if (!token) throw new NiviboxError("LOGIN_REQUIRED", "This agent is not connected. Log in to Nivibox first, then pair it in Profile > Account settings > Connection settings.", 401);
        return send(apiUrl, method, `/api/agent${path}`, {
            body, headers: { Authorization: `Bearer ${token}`, "X-Nivibox-Provider": provider }
        });
    }

    return async function call(method, path, body) {
        const token = await getToken();
        try {
            return await attempt(token, method, path, body);
        } catch (error) {
            if (error.status !== 401) throw error;
            // The user may have paired again while this server was running. A 401
            // changed nothing on the server, so one retry with a NEW token is safe.
            const fresh = await getToken({ refresh: true });
            if (!fresh || fresh === token) throw error;
            return attempt(fresh, method, path, body);
        }
    };
}
