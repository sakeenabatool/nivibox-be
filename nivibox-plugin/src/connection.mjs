/** The connection of ONE agent: pairs with a one-time code, then supplies its saved token. */
import { createHash } from "node:crypto";

import { exchangeCode, NiviboxError } from "./api.mjs";

/** "abcd efgh-jkmn" -> "ABCDEFGHJKMN"; null when the value is not a code (e.g. an unfilled setting). */
export function readCode(value) {
    const code = String(value ?? "").replace(/[\s-]/g, "").toUpperCase();
    return /^[2-9A-Z]{12}$/.test(code) ? code : null;
}

const fingerprint = (code) => createHash("sha256").update(`nivibox:${code}`).digest("hex");

export function createConnection({ apiUrl, provider, store, code = null }) {
    let token;            // undefined = not read yet, null = none saved
    let starting = null;  // the pairing attempt made with the code from the agent's settings
    let startError = null;

    async function load() {
        try { return JSON.parse(await store.read(provider)); } catch { return null; }
    }

    async function pair(rawCode) {
        const clean = readCode(rawCode);
        if (!clean) throw new NiviboxError("PAIRING_CODE_INVALID", "That is not a pairing code. It looks like ABCD-EFGH-JKMN.");
        const result = await exchangeCode({ apiUrl, provider, code: clean });
        await store.write(provider, JSON.stringify({ token: result.token, usedCode: fingerprint(clean) }));
        token = result.token;
        startError = null;
        return { provider, expiresAt: result.expiresAt };
    }

    /** Claude Desktop hands over the code as a setting on EVERY start, so a code already used is skipped. */
    async function pairOnce() {
        const clean = readCode(code);
        if (!clean) return;
        const saved = await load();
        if (saved?.usedCode === fingerprint(clean)) return;
        try { await pair(clean); } catch (error) { startError = error; }
    }

    async function getToken({ refresh = false } = {}) {
        starting ??= pairOnce();
        await starting;
        if (token === undefined || token === null || refresh) token = (await load())?.token ?? null;
        if (startError && (!token || refresh)) throw startError;
        return token;
    }

    async function forget() {
        await store.remove(provider);
        token = null;
    }

    return { pair, getToken, forget };
}
