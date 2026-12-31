const crypto = require("crypto");

// Crockford-style alphabet: no 0/O, 1/I/L or U, so a code is easy to retype.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LENGTH = 12;   // log2(30^12) = 58.9 bits, single use, minutes to live, rate limited

/** A random one-time pairing code, shown as "ABCD-EFGH-JKMN". */
function generatePairingCode() {
    const chars = Array.from({ length: CODE_LENGTH }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join("");
    return chars.match(/.{4}/g).join("-");
}

/** The typed code without spaces, dashes or case; null when it cannot be a code. */
function normalizePairingCode(value) {
    if (typeof value !== "string" || value.length > 64) return null;
    const code = value.replace(/[\s-]/g, "").toUpperCase();
    return code.length === CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

const TOKEN_PATTERN = /^nvb_[A-Za-z0-9_-]{43}$/;

/** The long-lived agent credential: 256 random bits, with a prefix so leaks are easy to spot. */
function generateIntegrationToken() {
    return `nvb_${crypto.randomBytes(32).toString("base64url")}`;
}

module.exports = { generatePairingCode, normalizePairingCode, generateIntegrationToken, TOKEN_PATTERN, ALPHABET, CODE_LENGTH };
