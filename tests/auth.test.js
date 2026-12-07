const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

const { setup, errorCode, keysOf, sha256, PASSWORD } = require("./helpers");

let ctx;
before(async () => { ctx = await setup(); });
after(async () => { await ctx.teardown(); });

describe("Registration", () => {
    test("hashes the password with bcrypt and stores only the hash", async () => {
        const user = await ctx.createUser("reg");
        const { rows } = await ctx.db.query("SELECT password_hash FROM users WHERE id = $1", [user.id]);

        assert.match(rows[0].password_hash, /^\$2[aby]\$12\$.{53}$/);
        assert.notEqual(rows[0].password_hash, PASSWORD);
    });

    test("returns 201 with public user info, sets an HttpOnly SameSite=Lax cookie, no token in JSON", async () => {
        const email = `nivibox.test.shape.${Date.now()}@example.com`;
        const res = await ctx.api("POST", "/api/auth/register", { body: { name: "  Shape Test  ", email: email.toUpperCase(), password: PASSWORD } });
        assert.equal(res.status, 201);

        const { user, expiresAt } = res.json.data;
        assert.deepEqual(keysOf(res.json.data), ["expiresAt", "user"]);
        assert.deepEqual(keysOf(user), ["avatarUrl", "createdAt", "email", "id", "name", "role"]);
        assert.equal(user.name, "Shape Test");
        assert.equal(user.email, email, "email is trimmed and lowercased");
        assert.ok(Date.parse(expiresAt) > Date.now());

        const cookie = res.sessionCookie;
        assert.ok(cookie, "session cookie set");
        assert.match(cookie, /;\s*HttpOnly/i);
        assert.match(cookie, /;\s*SameSite=Lax/i);
        assert.match(cookie, /;\s*Path=\//i);
        assert.doesNotMatch(cookie, /;\s*Secure/i, "Secure must be off for local http development");

        const token = decodeURIComponent(cookie.split(";")[0].split("=")[1]);
        assert.ok(!res.text.includes(token), "raw token never in JSON");

        // cleanup handled by teardown only for createUser; delete this one explicitly
        await ctx.db.query("DELETE FROM users WHERE id = $1 AND email LIKE 'nivibox.test.%'", [user.id]);
    });

    test("duplicate email returns 409 EMAIL_TAKEN, case-insensitively", async () => {
        const user = await ctx.createUser("dup");

        for (const email of [user.email, user.email.toUpperCase()]) {
            const res = await ctx.api("POST", "/api/auth/register", { body: { name: "Dup", email, password: PASSWORD } });
            assert.equal(res.status, 409);
            assert.equal(errorCode(res), "EMAIL_TAKEN");
        }
    });

    test("rejects missing, empty and invalid fields with 400 and field details", async () => {
        const cases = [
            [{}, ["name", "email", "password"]],
            [{ name: "", email: "", password: "" }, ["name", "email", "password"]],
            [{ name: "   ", email: "x@example.com", password: PASSWORD }, ["name"]],
            [{ name: "X", email: "not-an-email", password: PASSWORD }, ["email"]],
            [{ name: "X", email: "x@example.com", password: "1234567" }, ["password"]],
            [{ name: "X", email: "x@example.com", password: "a".repeat(73) }, ["password"]],
            [{ name: "x".repeat(101), email: "x@example.com", password: PASSWORD }, ["name"]],
            [{ name: 42, email: ["x@example.com"], password: true }, ["name", "email", "password"]]
        ];

        for (const [body, fields] of cases) {
            const res = await ctx.api("POST", "/api/auth/register", { body });
            assert.equal(res.status, 400, JSON.stringify(body));
            assert.equal(errorCode(res), "VALIDATION_ERROR");
            assert.deepEqual(res.json.error.details.map((d) => d.field).sort(), [...fields].sort());
        }
    });
});

describe("Login", () => {
    test("correct password logs in (any email case) and issues a new session", async () => {
        const user = await ctx.createUser("login");
        const res = await ctx.api("POST", "/api/auth/login", { body: { email: user.email.toUpperCase(), password: PASSWORD } });

        assert.equal(res.status, 200);
        assert.equal(res.json.data.user.id, user.id);
        assert.ok(res.sessionCookie);
        assert.match(res.sessionCookie, /HttpOnly/i);
    });

    test("wrong password, unknown email and password-less sample accounts get the same 401", async () => {
        const user = await ctx.createUser("wrongpw");
        const wrong = await ctx.api("POST", "/api/auth/login", { body: { email: user.email, password: "Not-The-Password" } });
        const unknown = await ctx.api("POST", "/api/auth/login", { body: { email: `nobody.${Date.now()}@example.com`, password: PASSWORD } });

        for (const res of [wrong, unknown]) {
            assert.equal(res.status, 401);
            assert.equal(errorCode(res), "INVALID_CREDENTIALS");
            assert.equal(res.json.error.message, wrong.json.error.message);
            assert.equal(res.sessionCookie, undefined, "no session on failure");
        }

        const { rows } = await ctx.db.query("SELECT email FROM users WHERE password_hash IS NULL ORDER BY id LIMIT 1");
        if (rows[0]) {
            const sample = await ctx.api("POST", "/api/auth/login", { body: { email: rows[0].email, password: PASSWORD } });
            assert.equal(sample.status, 401);
            assert.equal(sample.json.error.message, wrong.json.error.message);
        }
    });

    test("a password longer than 72 bytes is rejected even if its first 72 bytes match", async () => {
        const base = "P".repeat(72);
        const email = `nivibox.test.long.${Date.now()}@example.com`;
        const reg = await ctx.api("POST", "/api/auth/register", { body: { name: "Long", email, password: base } });
        assert.equal(reg.status, 201);

        try {
            const exact = await ctx.api("POST", "/api/auth/login", { body: { email, password: base } });
            assert.equal(exact.status, 200, "exact 72-byte password works");

            const longer = await ctx.api("POST", "/api/auth/login", { body: { email, password: base + "extra" } });
            assert.equal(longer.status, 401, "bcrypt truncation must not let a longer password log in");
            assert.equal(errorCode(longer), "INVALID_CREDENTIALS");
        } finally {
            await ctx.db.query("DELETE FROM users WHERE id = $1 AND email LIKE 'nivibox.test.%'", [reg.json.data.user.id]);
        }
    });

    test("missing fields return 400", async () => {
        const res = await ctx.api("POST", "/api/auth/login", { body: { email: "" } });
        assert.equal(res.status, 400);
        assert.deepEqual(res.json.error.details.map((d) => d.field).sort(), ["email", "password"]);
    });

    test("logging in again with an existing cookie replaces that session", async () => {
        const user = await ctx.createUser("rotate");
        const res = await ctx.api("POST", "/api/auth/login", { cookie: user.cookie, body: { email: user.email, password: PASSWORD } });
        assert.equal(res.status, 200);

        const old = await ctx.api("GET", "/api/auth/me", { cookie: user.cookie });
        assert.equal(old.status, 401, "previous session no longer valid");

        const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM sessions WHERE user_id = $1", [user.id]);
        assert.equal(rows[0].n, 1);
    });

    test("registering while logged in replaces the previous session", async () => {
        const first = await ctx.createUser("reg-rotate-a");
        const email = `nivibox.test.reg-rotate-b.${Date.now()}@example.com`;
        const res = await ctx.api("POST", "/api/auth/register", { cookie: first.cookie, body: { name: "B", email, password: PASSWORD } });
        assert.equal(res.status, 201);

        try {
            const old = await ctx.api("GET", "/api/auth/me", { cookie: first.cookie });
            assert.equal(old.status, 401, "the browser's previous session is ended when it registers a new account");
        } finally {
            await ctx.db.query("DELETE FROM users WHERE id = $1 AND email LIKE 'nivibox.test.%'", [res.json.data.user.id]);
        }
    });
});

describe("Sessions", () => {
    test("tokens are 256-bit random values and only their SHA-256 is stored", async () => {
        const user = await ctx.createUser("token");
        assert.match(user.token, /^[A-Za-z0-9_-]{43}$/, "32 random bytes, base64url");

        const { rows } = await ctx.db.query("SELECT token_hash FROM sessions WHERE user_id = $1", [user.id]);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].token_hash, sha256(user.token));

        const raw = await ctx.db.query("SELECT count(*)::int AS n FROM sessions WHERE token_hash = $1", [user.token]);
        assert.equal(raw.rows[0].n, 0, "raw token is not stored");
    });

    test("tokens are unique across sessions", async () => {
        const a = await ctx.createUser("uniq-a");
        const b = await ctx.createUser("uniq-b");
        assert.notEqual(a.token, b.token);
    });

    test("GET /api/auth/me returns the current user, 401 without or with a bad cookie", async () => {
        const user = await ctx.createUser("me");

        const ok = await ctx.api("GET", "/api/auth/me", { cookie: user.cookie });
        assert.equal(ok.status, 200);
        assert.deepEqual(ok.json.data.user, { id: user.id, name: user.name, email: user.email, createdAt: ok.json.data.user.createdAt, avatarUrl: null, role: "user" });

        for (const cookie of [undefined, "nivibox_session=forged", `${user.cookie}x`, `nivibox_session=${"a".repeat(500)}`]) {
            const res = await ctx.api("GET", "/api/auth/me", { cookie });
            assert.equal(res.status, 401, String(cookie).slice(0, 40));
            assert.equal(errorCode(res), "UNAUTHENTICATED");
        }
    });

    test("expired sessions are rejected and the cookie is cleared", async () => {
        const user = await ctx.createUser("expired");
        const token = crypto.randomBytes(32).toString("base64url");
        await ctx.db.query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, NOW() - interval '1 second')",
            [user.id, sha256(token)]
        );

        const res = await ctx.api("GET", "/api/auth/me", { cookie: `nivibox_session=${token}` });
        assert.equal(res.status, 401);
        assert.ok(res.setCookie.some((c) => c.startsWith("nivibox_session=;")), "stale cookie cleared");
    });

    test("logout deletes the session row, clears the cookie, and the old cookie stops working everywhere", async () => {
        const user = await ctx.createUser("logout");

        const res = await ctx.api("POST", "/api/auth/logout", { cookie: user.cookie });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.message, "Logged out");
        assert.ok(res.setCookie.some((c) => c.startsWith("nivibox_session=;") && /Expires=Thu, 01 Jan 1970/i.test(c)));

        const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM sessions WHERE token_hash = $1", [sha256(user.token)]);
        assert.equal(rows[0].n, 0);

        for (const [method, url] of [["GET", "/api/auth/me"], ["GET", "/api/users"], ["GET", "/api/posts"], ["GET", "/api/chats"], ["GET", "/api/blocks"], ["POST", "/api/auth/logout"]]) {
            const after = await ctx.api(method, url, { cookie: user.cookie });
            assert.equal(after.status, 401, `${method} ${url}`);
        }
    });

    test("logout only ends the current session, not the user's other sessions", async () => {
        const user = await ctx.createUser("multi");
        const second = await ctx.api("POST", "/api/auth/login", { body: { email: user.email, password: PASSWORD } });
        const secondCookie = second.sessionCookie.split(";")[0];

        await ctx.api("POST", "/api/auth/logout", { cookie: user.cookie });
        const stillIn = await ctx.api("GET", "/api/auth/me", { cookie: secondCookie });
        assert.equal(stillIn.status, 200);
    });
});

describe("No secrets in responses", () => {
    test("no password hash, token or token hash appears in any response from this file", () => {
        const leaks = ctx.findLeaks();
        assert.deepEqual(leaks.map((l) => `${l.method} ${l.url}`), []);
    });
});
