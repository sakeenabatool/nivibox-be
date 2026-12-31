const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

const { generatePairingCode, normalizePairingCode, generateIntegrationToken, TOKEN_PATTERN } = require("../../utils/pairingCode");
const { postRevision } = require("../../utils/postRevision");
const { loadIntegrationConfig, DEFAULTS } = require("../../config/integrations");

describe("Pairing codes and agent tokens", () => {
    test("codes are random, grouped for reading, and normalise back however they are typed", () => {
        const codes = new Set(Array.from({ length: 500 }, generatePairingCode));
        assert.equal(codes.size, 500);
        for (const code of codes) assert.match(code, /^[2-9A-HJKMNP-TV-Z]{4}(-[2-9A-HJKMNP-TV-Z]{4}){2}$/);
        const [code] = codes;
        assert.equal(normalizePairingCode(` ${code.toLowerCase().replace(/-/g, " ")} `), code.replace(/-/g, ""));
    });

    test("anything that cannot be a code is rejected before the database is asked", () => {
        for (const bad of [undefined, null, 5, {}, "", "ABCD", "ABCD-EFGH-JKM0", "ABCD-EFGH-JKMN-PQRS", "x".repeat(100)]) {
            assert.equal(normalizePairingCode(bad), null, String(bad));
        }
    });

    test("tokens carry 256 random bits and a recognisable prefix", () => {
        const a = generateIntegrationToken();
        assert.match(a, TOKEN_PATTERN);
        assert.notEqual(a, generateIntegrationToken());
    });
});

describe("Post revision", () => {
    const post = { id: 1, title: "T", body: "B", category: "General", visibility: "private", gptConsent: false, mentions: [], likeCount: 1 };

    test("changes with every field an edit can overwrite, and with nothing else", () => {
        const base = postRevision(post);
        for (const change of [{ title: "t" }, { body: "B " }, { category: "Music" }, { visibility: "public" }, { gptConsent: true }, { mentions: [{ userId: 3 }] }]) {
            assert.notEqual(postRevision({ ...post, ...change }), base, JSON.stringify(change));
        }
        assert.equal(postRevision({ ...post, likeCount: 99 }), base);
    });
});

describe("Integration settings", () => {
    test("defaults apply, valid values are read, invalid ones stop startup", () => {
        assert.deepEqual({ ...loadIntegrationConfig({}) }, { ...DEFAULTS });
        assert.equal(loadIntegrationConfig({ INTEGRATION_CODE_TTL_SECONDS: "60" }).codeTtlSeconds, 60);
        assert.throws(() => loadIntegrationConfig({ INTEGRATION_CODE_TTL_SECONDS: "86400" }), /between 30 and 900/);
        assert.throws(() => loadIntegrationConfig({ INTEGRATION_AGENT_LIMIT: "none" }), /INTEGRATION_AGENT_LIMIT/);
    });
});
