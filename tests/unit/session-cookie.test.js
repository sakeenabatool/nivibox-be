/**
 * Unit tests for utils/sessionCookie.js (no database, no server).
 * A fake Express response records what would be sent to the browser.
 */
const { describe, test, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { SESSION_COOKIE_NAME, setSessionCookie, clearSessionCookie } = require("../../utils/sessionCookie");

function fakeResponse() {
    const calls = [];
    return {
        calls,
        cookie: (name, value, options) => calls.push({ type: "set", name, value, options }),
        clearCookie: (name, options) => calls.push({ type: "clear", name, options })
    };
}

const originalNodeEnv = process.env.NODE_ENV;
afterEach(() => { process.env.NODE_ENV = originalNodeEnv; });

describe("setSessionCookie", () => {
    test("the cookie is HttpOnly and SameSite=Lax, so JavaScript and cross-site posts cannot use it", () => {
        const res = fakeResponse();
        setSessionCookie(res, "token-value", new Date(Date.now() + 60_000));
        const [call] = res.calls;
        assert.equal(call.name, SESSION_COOKIE_NAME);
        assert.equal(call.value, "token-value");
        assert.equal(call.options.httpOnly, true);
        assert.equal(call.options.sameSite, "lax");
        assert.equal(call.options.path, "/");
    });

    test("Secure is set only in production (local development runs on http)", () => {
        process.env.NODE_ENV = "production";
        const prod = fakeResponse();
        setSessionCookie(prod, "t", new Date(Date.now() + 60_000));
        assert.equal(prod.calls[0].options.secure, true);

        process.env.NODE_ENV = "test";
        const local = fakeResponse();
        setSessionCookie(local, "t", new Date(Date.now() + 60_000));
        assert.equal(local.calls[0].options.secure, false);
    });

    test("maxAge follows the session expiry and is never negative for an already expired session", () => {
        const res = fakeResponse();
        setSessionCookie(res, "t", new Date(Date.now() + 3_600_000));
        const maxAge = res.calls[0].options.maxAge;
        assert.ok(maxAge > 3_590_000 && maxAge <= 3_600_000, `maxAge ${maxAge}`);

        const expired = fakeResponse();
        setSessionCookie(expired, "t", new Date(Date.now() - 1000));
        assert.equal(expired.calls[0].options.maxAge, 0);
    });
});

describe("clearSessionCookie", () => {
    test("clears with exactly the attributes used to set it (otherwise browsers keep the cookie)", () => {
        const res = fakeResponse();
        setSessionCookie(res, "t", new Date(Date.now() + 60_000));
        clearSessionCookie(res);
        const [set, clear] = res.calls;
        assert.equal(clear.type, "clear");
        assert.equal(clear.name, set.name);
        const { maxAge, ...setAttributes } = set.options;
        assert.ok(maxAge >= 0);
        assert.deepEqual(clear.options, setAttributes);
    });
});
