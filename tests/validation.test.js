const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode } = require("./helpers");
const { errorHandler } = require("../middleware/errorHandler");

let ctx, A, B, post, comment, chat;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("val-a");
    B = await ctx.createUser("val-b");
    post = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "t", body: "b" } })).json.data.post;
    comment = (await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: A.cookie, body: { body: "c" } })).json.data.comment;
    chat = (await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: B.id } })).json.data.chat;
});
after(async () => { await ctx.teardown(); });

const MISSING = 2147483647; // valid INTEGER that does not exist

describe("Required fields and empty strings", () => {
    const cases = () => [
        ["POST", "/api/posts", {}, ["title", "body"]],
        ["POST", "/api/posts", { title: "", body: "" }, ["title", "body"]],
        ["POST", "/api/posts", { title: "   ", body: "ok" }, ["title"]],
        ["POST", "/api/posts", { title: "x".repeat(256), body: "ok" }, ["title"]],
        ["POST", "/api/posts", { title: "ok", body: "x".repeat(10001) }, ["body"]],
        ["PUT", `/api/posts/${post.id}`, { title: "ok" }, ["body"]],
        ["POST", `/api/posts/${post.id}/comments`, {}, ["body"]],
        ["POST", `/api/posts/${post.id}/comments`, { body: "\n\t " }, ["body"]],
        ["POST", `/api/posts/${post.id}/comments`, { body: "x".repeat(2001) }, ["body"]],
        ["POST", `/api/comments/${comment.id}/replies`, { body: "" }, ["body"]],
        ["POST", `/api/comments/${comment.id}/replies`, { body: "ok", postId: "1" }, ["postId"]],
        ["PUT", `/api/comments/${comment.id}`, { body: " " }, ["body"]],
        ["POST", "/api/chats", {}, ["userId"]],
        ["POST", "/api/chats", { userId: 0 }, ["userId"]],
        ["POST", "/api/chats", { userId: 1.5 }, ["userId"]],
        ["POST", "/api/chats", { userId: "2" }, ["userId"]],
        ["POST", `/api/chats/${chat.id}/messages`, { body: "" }, ["body"]],
        ["POST", `/api/chats/${chat.id}/messages`, {}, ["body"]]
    ];

    test("are rejected with 400 VALIDATION_ERROR and per-field details", async () => {
        for (const [method, url, body, fields] of cases()) {
            const res = await ctx.api(method, url, { cookie: A.cookie, body });
            assert.equal(res.status, 400, `${method} ${url} ${JSON.stringify(body).slice(0, 60)}`);
            assert.equal(errorCode(res), "VALIDATION_ERROR");
            assert.deepEqual(res.json.error.details.map((d) => d.field).sort(), [...fields].sort(), `${method} ${url}`);
        }
    });

    test("a JSON array or a non-JSON content type is treated as an empty body (400, not 500)", async () => {
        const arr = await ctx.api("POST", "/api/posts", { cookie: A.cookie, rawBody: "[1,2]" });
        assert.equal(arr.status, 400);
        const form = await ctx.api("POST", "/api/posts", { cookie: A.cookie, rawBody: "title=t&body=b", contentType: "application/x-www-form-urlencoded" });
        assert.equal(form.status, 400);
    });
});

describe("Invalid ids", () => {
    const badIds = ["abc", "0", "-1", "1.5", "1e3", "01", "99999999999", "2147483648", "%20"];

    test("every :id route rejects malformed ids with 400 before touching the database", async () => {
        const routes = [
            ["GET", (id) => `/api/users/${id}`], ["GET", (id) => `/api/users/${id}/posts`],
            ["GET", (id) => `/api/posts/${id}`], ["PUT", (id) => `/api/posts/${id}`], ["DELETE", (id) => `/api/posts/${id}`],
            ["GET", (id) => `/api/posts/${id}/comments`], ["POST", (id) => `/api/posts/${id}/comments`],
            ["GET", (id) => `/api/comments/${id}/replies`], ["POST", (id) => `/api/comments/${id}/replies`],
            ["PUT", (id) => `/api/comments/${id}`], ["DELETE", (id) => `/api/comments/${id}`],
            ["GET", (id) => `/api/chats/${id}/messages`], ["POST", (id) => `/api/chats/${id}/messages`],
            ["POST", (id) => `/api/blocks/${id}`], ["DELETE", (id) => `/api/blocks/${id}`]
        ];

        for (const [method, url] of routes) {
            for (const id of badIds) {
                const body = ["POST", "PUT"].includes(method) ? { title: "t", body: "b" } : undefined;
                const res = await ctx.api(method, url(id), { cookie: A.cookie, body });
                assert.equal(res.status, 400, `${method} ${url(id)} -> ${res.status}`);
                assert.equal(errorCode(res), "VALIDATION_ERROR");
            }
        }
    });

    test("a malformed percent-encoding in the URL returns 400, not 500", async () => {
        const res = await ctx.api("GET", "/api/posts/%E0%A4%A", { cookie: A.cookie });
        assert.equal(res.status, 400, res.text);
        assert.equal(errorCode(res), "BAD_REQUEST");
        assert.doesNotMatch(res.text, /URIError|decode/i, "original error text is not exposed");
    });

    test("invalid pagination returns 400", async () => {
        for (const qs of ["limit=0", "limit=101", "limit=abc", "offset=-1", "limit=1&limit=2"]) {
            const res = await ctx.api("GET", `/api/posts?${qs}`, { cookie: A.cookie });
            assert.equal(res.status, 400, qs);
        }
    });
});

describe("Nonexistent records return 404", () => {
    test("each resource type", async () => {
        const cases = [
            ["GET", `/api/users/${MISSING}`, undefined, "USER_NOT_FOUND"],
            ["GET", `/api/users/${MISSING}/posts`, undefined, "USER_NOT_FOUND"],
            ["GET", `/api/posts/${MISSING}`, undefined, "POST_NOT_FOUND"],
            ["PUT", `/api/posts/${MISSING}`, { title: "t", body: "b" }, "POST_NOT_FOUND"],
            ["DELETE", `/api/posts/${MISSING}`, undefined, "POST_NOT_FOUND"],
            ["GET", `/api/posts/${MISSING}/comments`, undefined, "POST_NOT_FOUND"],
            ["POST", `/api/posts/${MISSING}/comments`, { body: "x" }, "POST_NOT_FOUND"],
            ["GET", `/api/comments/${MISSING}/replies`, undefined, "COMMENT_NOT_FOUND"],
            ["POST", `/api/comments/${MISSING}/replies`, { body: "x" }, "COMMENT_NOT_FOUND"],
            ["PUT", `/api/comments/${MISSING}`, { body: "x" }, "COMMENT_NOT_FOUND"],
            ["DELETE", `/api/comments/${MISSING}`, undefined, "COMMENT_NOT_FOUND"],
            ["POST", "/api/chats", { userId: MISSING }, "USER_NOT_FOUND"],
            ["GET", `/api/chats/${MISSING}/messages`, undefined, "CHAT_NOT_FOUND"],
            ["POST", `/api/chats/${MISSING}/messages`, { body: "x" }, "CHAT_NOT_FOUND"],
            ["POST", `/api/blocks/${MISSING}`, undefined, "USER_NOT_FOUND"],
            ["DELETE", `/api/blocks/${B.id}`, undefined, "BLOCK_NOT_FOUND"],
            ["GET", "/api/does-not-exist", undefined, "ROUTE_NOT_FOUND"]
        ];

        for (const [method, url, body, code] of cases) {
            const res = await ctx.api(method, url, { cookie: A.cookie, body });
            assert.equal(res.status, 404, `${method} ${url}`);
            assert.equal(errorCode(res), code, `${method} ${url}`);
        }
    });
});

describe("Forbidden and conflict", () => {
    test("forbidden operations return 403", async () => {
        assert.equal((await ctx.api("PUT", `/api/posts/${post.id}`, { cookie: B.cookie, body: { title: "x", body: "x" } })).status, 403);
        assert.equal((await ctx.api("DELETE", `/api/comments/${comment.id}`, { cookie: B.cookie })).status, 403);
        const C = await ctx.createUser("val-c");
        assert.equal((await ctx.api("GET", `/api/chats/${chat.id}/messages`, { cookie: C.cookie })).status, 403);
    });

    test("duplicate email returns 409", async () => {
        const res = await ctx.api("POST", "/api/auth/register", { body: { name: "Dup", email: A.email, password: A.password } });
        assert.equal(res.status, 409);
        assert.equal(errorCode(res), "EMAIL_TAKEN");
    });
});

describe("Malformed requests never cause a 500", () => {
    test("malformed JSON -> 400 INVALID_JSON", async () => {
        const res = await ctx.api("POST", "/api/posts", { cookie: A.cookie, rawBody: '{"title": "t",' });
        assert.equal(res.status, 400);
        assert.equal(errorCode(res), "INVALID_JSON");
        assert.doesNotMatch(res.text, /SyntaxError|at JSON\.parse|node_modules/);
    });

    test("unsupported charset -> 415 (only utf-* charsets are accepted for JSON)", async () => {
        const res = await ctx.api("POST", "/api/posts", { cookie: A.cookie, rawBody: '{"title":"t","body":"b"}', contentType: "application/json; charset=latin1" });
        assert.equal(res.status, 415, res.text);
        assert.equal(errorCode(res), "UNSUPPORTED_MEDIA_TYPE");
    });

    test("body over 100 kB -> 413", async () => {
        const res = await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "t", body: "x".repeat(110 * 1024) } });
        assert.equal(res.status, 413);
        assert.equal(errorCode(res), "PAYLOAD_TOO_LARGE");
    });
});

describe("Unexpected errors do not leak internals", () => {
    function fakeResponse() {
        return {
            headersSent: false,
            statusCode: 200,
            body: undefined,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; }
        };
    }

    function runHandler(err) {
        const res = fakeResponse();
        const originalError = console.error;
        console.error = () => {}; // keep test output clean; the server still logs in real use
        try {
            errorHandler(err, { method: "GET", originalUrl: "/x" }, res, () => {});
        } finally {
            console.error = originalError;
        }
        return res;
    }

    test("a raw database error becomes a generic 500 with no SQL, stack or credentials", () => {
        const err = new Error(`password authentication failed for user "${process.env.DB_USER}" at ${process.env.DB_HOST}: SELECT password_hash FROM users WHERE id = $1`);
        err.code = "28P01";
        err.stack = `${err.message}\n    at Client._handleErrorMessage (node_modules/pg/lib/client.js:1:1)`;

        const res = runHandler(err);
        const text = JSON.stringify(res.body);

        assert.equal(res.statusCode, 500);
        assert.deepEqual(res.body, { success: false, error: { code: "INTERNAL_ERROR", message: "Something went wrong. Please try again later." } });
        // (The exact-body assertion above already proves nothing else is present;
        // substring checks are skipped for very short values to avoid false positives.)
        for (const secret of [process.env.DB_PASSWORD, process.env.DB_USER, "SELECT", "password_hash", "node_modules", "28P01"]) {
            if (secret && secret.length >= 4) assert.ok(!text.includes(secret), "response must not contain internal details");
        }
    });

    test("a plain programming error (TypeError) becomes a generic 500", () => {
        const res = runHandler(new TypeError("Cannot read properties of undefined (reading 'id')"));
        assert.equal(res.statusCode, 500);
        assert.equal(res.body.error.code, "INTERNAL_ERROR");
        assert.doesNotMatch(JSON.stringify(res.body), /Cannot read|TypeError/);
    });

    test("constraint violations map to client errors without exposing constraint details", () => {
        const unique = runHandler(Object.assign(new Error('duplicate key value violates unique constraint "users_email_key" DETAIL: Key (email)=(a@b.c)'), { code: "23505" }));
        assert.equal(unique.statusCode, 409);
        assert.doesNotMatch(JSON.stringify(unique.body), /users_email_key|a@b\.c/);

        const check = runHandler(Object.assign(new Error('violates check constraint "chk_cannot_block_self"'), { code: "23514" }));
        assert.equal(check.statusCode, 400);
        assert.doesNotMatch(JSON.stringify(check.body), /chk_/);
    });

    test("over HTTP, error responses never include a stack trace", async () => {
        const res = await ctx.api("POST", "/api/posts", { cookie: A.cookie, rawBody: "{bad" });
        assert.doesNotMatch(res.text, /\n\s+at\s|\.js:\d+/);
    });
});

describe("Response format", () => {
    test("success and error envelopes are consistent", async () => {
        const ok = await ctx.api("GET", "/api/posts", { cookie: A.cookie });
        assert.equal(ok.json.success, true);
        assert.ok("data" in ok.json && "meta" in ok.json);

        const bad = await ctx.api("GET", "/api/posts/abc", { cookie: A.cookie });
        assert.equal(bad.json.success, false);
        assert.ok(bad.json.error.code && bad.json.error.message);

        const health = await ctx.api("GET", "/api/health");
        assert.equal(health.status, 200);
        assert.equal(health.json.data.database, "connected");
    });
});

describe("No secrets in responses", () => {
    test("no password hash, token or token hash appears in any response from this file", () => {
        assert.deepEqual(ctx.findLeaks().map((l) => `${l.method} ${l.url}`), []);
    });
});
