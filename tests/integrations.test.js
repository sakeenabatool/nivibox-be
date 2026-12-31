/**
 * Assignment 10: local ChatGPT / Claude / Antigravity connections.
 * Pairing, token authentication, the agent routes, delete approvals, and what
 * happens to a connected agent after logout, expiry and disconnect.
 */
process.env.INTEGRATION_CODE_LIMIT = "60";
process.env.INTEGRATION_AGENT_LIMIT = "1000";

const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, sha256 } = require("./helpers");
const { fake: fakeAi } = require("./fakeAi");
const { fake: fakeModeration } = require("./fakeModeration");
const agentService = require("../services/agentService");
const integrationService = require("../services/integrationService");

const FLAGGED = "You're worthless. Everyone should mock you.";
let ctx, A, B, GPT;
const secrets = [];   // every code and token issued: checked against responses, database and logs
const logs = [];
const realConsole = {};

before(async () => {
    for (const level of ["log", "warn", "error"]) {
        realConsole[level] = console[level];
        console[level] = (...args) => { logs.push(args.map(String).join(" ")); };
    }
    ctx = await setup();
    A = await ctx.createUser("agent-a");
    B = await ctx.createUser("agent-b");
    GPT = (await ctx.db.query("SELECT id FROM users WHERE account_type = 'ai'")).rows[0];
});
after(async () => { Object.assign(console, realConsole); await ctx.teardown(); });
beforeEach(() => fakeModeration.reset());

const browser = (user, method, url, body) => ctx.api(method, url, { cookie: user.cookie, body });
const newCode = async (user, provider = "claude") => {
    const res = await browser(user, "POST", "/api/integrations/pairing-codes", { provider });
    assert.equal(res.status, 201, res.text);
    secrets.push(res.json.data.code);
    return res.json.data.code;
};
const exchange = (code, provider = "claude") => ctx.api("POST", "/api/integrations/exchange", { origin: null, body: { code, provider } });

/** Pairs an agent and returns { id, call(method, url, body) }. */
async function pair(user, provider = "claude") {
    const res = await exchange(await newCode(user, provider), provider);
    assert.equal(res.status, 201, res.text);
    const { token, connectionId } = res.json.data;
    secrets.push(token);
    const call = (method, url, body, headers = {}) => ctx.api(method, `/api/agent${url}`, {
        origin: null, body, headers: { Authorization: `Bearer ${token}`, "X-Nivibox-Provider": provider, ...headers }
    });
    return { id: connectionId, token, provider, call };
}

/** A second login of the same account, so a test can end it without affecting the others. */
async function loginAgain(user) {
    const res = await ctx.api("POST", "/api/auth/login", { body: { email: user.email, password: user.password } });
    return { ...user, cookie: res.sessionCookie.split(";")[0] };
}
const statusOf = async (user, provider) =>
    (await browser(user, "GET", "/api/integrations")).json.data.connections.find((c) => c.provider === provider);
const newPost = async (user, extra = {}) =>
    (await browser(user, "POST", "/api/posts", { title: "Garden plan", body: "Plant tomatoes", ...extra })).json.data.post;
const postRow = async (id) => (await ctx.db.query("SELECT * FROM posts WHERE id = $1", [id])).rows[0];
const revisionOf = async (agent, id) => (await agent.call("GET", `/my-posts/${id}`)).json.data.post.revision;

describe("1. Pairing", () => {
    test("needs a login, and only the three providers exist", async () => {
        const anonymous = await ctx.api("POST", "/api/integrations/pairing-codes", { body: { provider: "claude" } });
        assert.equal(anonymous.status, 401);
        assert.equal((await ctx.api("GET", "/api/integrations")).status, 401);
        assert.equal((await browser(A, "POST", "/api/integrations/pairing-codes", { provider: "gemini" })).status, 400);
    });

    test("a code connects once; the database holds only hashes", async () => {
        assert.equal((await statusOf(A, "claude")).status, "setup_needed");
        const code = await newCode(A);
        const first = await exchange(code);
        assert.equal(first.status, 201);
        assert.equal(first.headers.get("cache-control"), "no-store");
        const { token } = first.json.data;
        secrets.push(token);

        const { rows: [row] } = await ctx.db.query(
            "SELECT row_to_json(c)::text AS all, c.token_hash FROM integration_connections c WHERE c.user_id = $1", [A.id]);
        assert.equal(row.token_hash, sha256(token));
        assert.ok(!row.all.includes(token));
        const codes = await ctx.db.query("SELECT code_hash FROM integration_pairing_codes WHERE user_id = $1", [A.id]);
        assert.ok(codes.rows.every((r) => /^[0-9a-f]{64}$/.test(r.code_hash)));

        const again = await exchange(code);
        assert.equal(again.status, 400);
        assert.equal(errorCode(again), "PAIRING_CODE_INVALID");
        const status = await statusOf(A, "claude");
        assert.equal(status.status, "connected");
        assert.deepEqual(Object.keys(status).sort(), ["connectedAt", "connectionId", "expiresAt", "lastUsedAt", "provider", "scopes", "status"]);
    });

    test("two simultaneous exchanges of one code give exactly one token", async () => {
        const code = await newCode(A);
        const results = await Promise.all([exchange(code), exchange(code), exchange(code)]);
        results.filter((r) => r.status === 201).forEach((r) => secrets.push(r.json.data.token));
        assert.deepEqual(results.map((r) => r.status).sort(), [201, 400, 400]);
    });

    test("a code works only for its provider, and a wrong provider does not use it up", async () => {
        const code = await newCode(A, "antigravity");
        assert.equal(errorCode(await exchange(code, "claude")), "PAIRING_CODE_INVALID");
        const ok = await exchange(code, "antigravity");
        assert.equal(ok.status, 201);
        secrets.push(ok.json.data.token);
    });

    test("an expired code says so and connects nothing", async () => {
        const code = await newCode(A, "chatgpt");
        await ctx.db.query("UPDATE integration_pairing_codes SET expires_at = now() - interval '1 second' WHERE user_id = $1 AND provider = 'chatgpt'", [A.id]);
        assert.equal(errorCode(await exchange(code, "chatgpt")), "PAIRING_CODE_EXPIRED");
        assert.equal((await statusOf(A, "chatgpt")).status, "setup_needed");
    });

    test("a newer code replaces the unused one, and logout cancels a code", async () => {
        const session = await loginAgain(A);
        const old = await newCode(session, "chatgpt");
        const fresh = await newCode(session, "chatgpt");
        assert.equal(errorCode(await exchange(old, "chatgpt")), "PAIRING_CODE_INVALID");
        await browser(session, "POST", "/api/auth/logout");
        assert.equal(errorCode(await exchange(fresh, "chatgpt")), "PAIRING_CODE_INVALID");
    });

    test("a web page cannot exchange a code", async () => {
        const res = await ctx.api("POST", "/api/integrations/exchange", { body: { code: await newCode(A), provider: "claude" } });
        assert.equal(res.status, 403);
    });
});

describe("2. Connections belong to one user", () => {
    test("another user cannot see or disconnect it", async () => {
        const agent = await pair(A);
        assert.equal((await statusOf(B, "claude")).status, "setup_needed");
        assert.equal((await browser(B, "DELETE", `/api/integrations/${agent.id}`)).status, 404);
        assert.equal((await agent.call("GET", "/me")).status, 200);
    });

    test("pairing again replaces the old token", async () => {
        const old = await pair(A);
        const fresh = await pair(A);
        assert.equal(errorCode(await old.call("GET", "/me")), "CONNECTION_REVOKED");
        assert.equal((await fresh.call("GET", "/me")).status, 200);
    });

    test("the cookie does not open agent routes, and the agent token does not open cookie routes", async () => {
        const agent = await pair(A);
        const cookieOnly = await ctx.api("GET", "/api/agent/me", { cookie: A.cookie });
        assert.equal(errorCode(cookieOnly), "LOGIN_REQUIRED");
        for (const [method, url] of [["GET", "/api/posts"], ["GET", "/api/auth/me"], ["GET", "/api/integrations"]]) {
            assert.equal((await ctx.api(method, url, { headers: { Authorization: `Bearer ${agent.token}` } })).status, 401, url);
        }
    });

    test("malformed, unknown and wrong-provider tokens are LOGIN_REQUIRED", async () => {
        const agent = await pair(A);
        const send = (headers) => ctx.api("GET", "/api/agent/me", { origin: null, headers });
        for (const headers of [
            {}, { Authorization: "Bearer x" }, { Authorization: `Bearer nvb_${"a".repeat(43)}`, "X-Nivibox-Provider": "claude" },
            { Authorization: `Bearer ${agent.token}` }, { Authorization: `Bearer ${agent.token}`, "X-Nivibox-Provider": "chatgpt" }
        ]) {
            const res = await send(headers);
            assert.equal(res.status, 401);
            assert.equal(errorCode(res), "LOGIN_REQUIRED");
        }
    });

    test("a missing scope is refused", async () => {
        const agent = await pair(A);
        await ctx.db.query("UPDATE integration_connections SET scopes = ARRAY['post:read'] WHERE id = $1", [agent.id]);
        assert.equal((await agent.call("GET", "/my-posts")).status, 200);
        assert.equal(errorCode(await agent.call("POST", "/posts", { title: "t", body: "b" })), "SCOPE_REQUIRED");
    });
});

describe("3. The four actions", () => {
    let agent;
    before(async () => { agent = await pair(A); });

    test("create: private by default, always as the paired user", async () => {
        const res = await agent.call("POST", "/posts", { title: "My project update", body: "It works", userId: B.id, user_id: B.id });
        assert.equal(res.status, 201);
        const { post } = res.json.data;
        const row = await postRow(post.id);
        assert.equal(row.user_id, A.id);
        assert.equal(row.visibility, "private");
        assert.equal(post.url, `http://localhost:5173/posts/${post.id}`);
        assert.ok(!("body" in post), "small response");
        assert.equal((await agent.call("POST", "/posts", { title: "Hi", body: "All", visibility: "public" })).json.data.post.visibility, "public");
    });

    test("create: flagged text waits for review and the agent is told", async () => {
        const res = await agent.call("POST", "/posts", { title: "Note", body: FLAGGED, visibility: "public" });
        assert.equal(res.json.data.post.moderationStatus, "pending_review");
        assert.match(res.json.data.message, /waiting for review/);
        const checks = await ctx.db.query("SELECT 1 FROM moderation_results WHERE content_type = 'post' AND content_id = $1", [res.json.data.post.id]);
        assert.equal(checks.rowCount, 1);
    });

    test("lists: at most 10, newest first; other users' private and pending posts are left out", async () => {
        for (let i = 0; i < 11; i += 1) await newPost(A, { title: `n${i}` });
        const mine = (await agent.call("GET", "/my-posts?limit=10")).json.data;
        assert.equal(mine.posts.length, 10);
        assert.equal(mine.posts[0].title, "n10");
        for (const bad of ["0", "11", "abc", "-1"]) assert.equal((await agent.call("GET", `/my-posts?limit=${bad}`)).status, 400, bad);

        const open = await newPost(B, { title: "open" });
        await newPost(B, { title: "secret", visibility: "private" });
        await newPost(B, { title: "flagged", body: FLAGGED });
        const theirs = (await agent.call("GET", `/user-posts?userId=${B.id}`)).json.data;
        assert.deepEqual(theirs.posts.map((p) => p.id), [open.id]);
        assert.ok(!("moderationStatus" in theirs.posts[0]));

        const found = (await agent.call("GET", `/users?search=${encodeURIComponent(B.name)}`)).json.data;
        assert.deepEqual(found.users, [{ id: B.id, name: B.name }]);
        assert.equal((await agent.call("GET", "/users")).status, 400);
    });

    test("comment: on a visible post of another user; private, unpublished, blocked and missing ones are refused", async () => {
        const post = await newPost(B);
        const res = await agent.call("POST", `/posts/${post.id}/comments`, { body: "Great work on this!", userId: B.id });
        assert.equal(res.status, 201);
        assert.deepEqual(res.json.data.post.author, { id: B.id, name: B.name });
        const { rows: [row] } = await ctx.db.query("SELECT user_id, body FROM comments WHERE id = $1", [res.json.data.comment.id]);
        assert.deepEqual(row, { user_id: A.id, body: "Great work on this!" });

        const hidden = [await newPost(B, { visibility: "private" }), await newPost(B, { body: FLAGGED })];
        for (const p of hidden) assert.equal((await agent.call("POST", `/posts/${p.id}/comments`, { body: "x" })).status, 404);
        const ownPending = await newPost(A, { body: FLAGGED });
        assert.equal(errorCode(await agent.call("POST", `/posts/${ownPending.id}/comments`, { body: "x" })), "POST_NOT_PUBLISHED");
        assert.equal((await agent.call("POST", "/posts/2147483647/comments", { body: "x" })).status, 404);

        await browser(B, "POST", `/api/blocks/${A.id}`);
        assert.equal((await agent.call("POST", `/posts/${post.id}/comments`, { body: "x" })).status, 404);
        assert.equal((await agent.call("GET", `/user-posts?userId=${B.id}`)).json.data.posts.length, 0);
        await browser(B, "DELETE", `/api/blocks/${A.id}`);
    });

    test("invalid ids and oversized or empty text are rejected", async () => {
        const post = await newPost(A);
        const revision = await revisionOf(agent, post.id);
        const cases = [
            ["POST", "/posts", { title: "x".repeat(256), body: "b" }], ["POST", "/posts", { title: "t", body: "x".repeat(10001) }],
            ["POST", "/posts", { title: " ", body: "b" }], ["POST", "/posts", { title: "t", body: "b", category: "No such" }],
            ["POST", `/posts/${post.id}/comments`, { body: "x".repeat(2001) }], ["POST", "/posts/abc/comments", { body: "x" }],
            ["PUT", `/posts/${post.id}`, { revision, body: "x".repeat(10001) }], ["PUT", `/posts/${post.id}`, { revision, title: "  " }],
            ["PUT", `/posts/${post.id}`, { revision }], ["PUT", `/posts/${post.id}`, { title: "no revision" }],
            ["PUT", "/posts/0", { revision, title: "t" }], ["DELETE", `/posts/${post.id}`, {}], ["DELETE", `/posts/${post.id}`, { approvalId: "1 OR 1=1" }]
        ];
        for (const [method, url, body] of cases) {
            assert.equal((await agent.call(method, url, body)).status, 400, `${method} ${url} ${JSON.stringify(body).slice(0, 60)}`);
        }
        assert.equal((await postRow(post.id)).title, "Garden plan");
    });

    test("edit: one field changes, everything else stays; audited and moderated", async () => {
        const post = await newPost(A, { visibility: "private", category: "Music" });
        const res = await agent.call("PUT", `/posts/${post.id}`, { title: "New title", revision: await revisionOf(agent, post.id) });
        assert.equal(res.status, 200, res.text);
        assert.deepEqual(res.json.data.changed, ["title"]);
        const row = await postRow(post.id);
        assert.deepEqual([row.title, row.body, row.category, row.visibility], ["New title", "Plant tomatoes", "Music", "private"]);
        const audit = await ctx.db.query("SELECT changed_by FROM audit_logs WHERE table_name = 'posts' AND record_id = $1", [String(post.id)]);
        assert.deepEqual(audit.rows.map((r) => r.changed_by), [A.id]);

        const flagged = await agent.call("PUT", `/posts/${post.id}`, { body: FLAGGED, revision: await revisionOf(agent, post.id) });
        assert.equal(flagged.json.data.post.moderationStatus, "pending_review");
    });

    test("edit: a selected @GPT mention and the consent survive a title edit; a typed @GPT never becomes a mention", async () => {
        fakeAi.reset();
        const mention = [{ userId: GPT.id }];
        const post = await newPost(A, { body: "Ideas? @GPT", visibility: "private", mentions: mention, gptConsent: true });
        const mentionRows = async (id) => (await ctx.db.query("SELECT mentioned_user_id AS id FROM post_mentions WHERE post_id = $1", [id])).rows;
        const jobs = async (id) => (await ctx.db.query("SELECT 1 FROM ai_mention_jobs WHERE post_id = $1", [id])).rowCount;

        assert.equal((await agent.call("PUT", `/posts/${post.id}`, { title: "Renamed", revision: await revisionOf(agent, post.id) })).status, 200);
        assert.deepEqual(await mentionRows(post.id), [{ id: GPT.id }]);
        assert.equal((await postRow(post.id)).gpt_consent, true);
        assert.equal(await jobs(post.id), 1, "no second GPT job");

        const typed = (await agent.call("POST", "/posts", { title: "t", body: "Hello @GPT", visibility: "public", mentions: mention })).json.data.post;
        assert.deepEqual(await mentionRows(typed.id), []);
        await agent.call("PUT", `/posts/${typed.id}`, { body: "Again @GPT", revision: await revisionOf(agent, typed.id) });
        assert.deepEqual(await mentionRows(typed.id), []);
        assert.equal(await jobs(typed.id), 0);
    });

    test("edit: a stale revision is refused and the newer text is kept", async () => {
        const post = await newPost(A);
        const revision = await revisionOf(agent, post.id);
        await browser(A, "PUT", `/api/posts/${post.id}`, { title: "Edited on the website", body: "Plant tomatoes" });
        assert.equal(errorCode(await agent.call("PUT", `/posts/${post.id}`, { title: "Agent", revision })), "STALE_POST");
        assert.equal((await postRow(post.id)).title, "Edited on the website");
    });

    test("another user's post cannot be read for editing, edited or deleted", async () => {
        const post = await newPost(B);
        const revision = "0".repeat(32);
        assert.equal((await agent.call("GET", `/my-posts/${post.id}`)).status, 403);
        assert.equal((await agent.call("PUT", `/posts/${post.id}`, { title: "x", revision })).status, 403);
        assert.equal((await agent.call("POST", `/posts/${post.id}/delete-intents`)).status, 403);
        assert.equal((await agent.call("DELETE", `/posts/${post.id}`, { approvalId: 1 })).status, 403);
        assert.equal((await postRow(post.id)).title, "Garden plan");
    });
});

describe("4. Deleting needs approval in the browser", () => {
    let agent;
    before(async () => { agent = await pair(A); });
    const intent = async (id) => (await agent.call("POST", `/posts/${id}/delete-intents`)).json.data;
    const approvalUrl = (id, suffix = "") => `/api/integrations/delete-approvals/${id}${suffix}`;

    test("pending -> approved -> deleted; the page shows the exact post and what goes with it", async () => {
        const post = await newPost(A);
        await browser(B, "POST", `/api/posts/${post.id}/comments`, { body: "nice" });
        await browser(B, "PUT", `/api/posts/${post.id}/like`);
        const { approvalId, confirmUrl } = await intent(post.id);
        assert.equal(confirmUrl, `http://localhost:5173/integrations/delete-approvals/${approvalId}`);

        assert.equal(errorCode(await agent.call("DELETE", `/posts/${post.id}`, { approvalId })), "APPROVAL_PENDING");
        assert.ok(await postRow(post.id));

        const { approval } = (await browser(A, "GET", approvalUrl(approvalId))).json.data;
        assert.equal(approval.status, "pending");
        assert.equal(approval.post.title, "Garden plan");
        assert.deepEqual(approval.impact, { comments: 1, likes: 1, shares: 0 });

        assert.equal((await browser(A, "POST", approvalUrl(approvalId, "/approve"))).json.data.approval.status, "approved");
        const gone = await agent.call("DELETE", `/posts/${post.id}`, { approvalId });
        assert.deepEqual(gone.json.data, { id: post.id, deleted: true });
        assert.equal(await postRow(post.id), undefined);
    });

    test("an approval fits one post only and works once", async () => {
        const [one, two] = [await newPost(A), await newPost(A)];
        const { approvalId } = await intent(one.id);
        await browser(A, "POST", approvalUrl(approvalId, "/approve"));
        assert.equal(errorCode(await agent.call("DELETE", `/posts/${two.id}`, { approvalId })), "APPROVAL_INVALID");
        const results = await Promise.all([1, 2].map(() => agent.call("DELETE", `/posts/${one.id}`, { approvalId })));
        assert.deepEqual(results.map((r) => r.status).sort(), [200, 404]);
        assert.equal(errorCode(await agent.call("DELETE", `/posts/${two.id}`, { approvalId })), "APPROVAL_INVALID");
        assert.ok(await postRow(two.id));
    });

    test("an expired approval deletes nothing, and a declined one cannot be used", async () => {
        const post = await newPost(A);
        const first = await intent(post.id);
        await browser(A, "POST", approvalUrl(first.approvalId, "/approve"));
        await ctx.db.query("UPDATE integration_delete_approvals SET expires_at = now() - interval '1 second' WHERE id = $1", [first.approvalId]);
        assert.equal(errorCode(await agent.call("DELETE", `/posts/${post.id}`, { approvalId: first.approvalId })), "APPROVAL_EXPIRED");
        assert.equal((await browser(A, "POST", approvalUrl(first.approvalId, "/approve"))).status, 409);

        const second = await intent(post.id);
        assert.equal((await browser(A, "DELETE", approvalUrl(second.approvalId))).status, 200);
        assert.equal(errorCode(await agent.call("DELETE", `/posts/${post.id}`, { approvalId: second.approvalId })), "APPROVAL_INVALID");
        assert.ok(await postRow(post.id));
    });

    test("only the same browser session can see or approve it; the agent token cannot", async () => {
        const post = await newPost(A);
        const { approvalId } = await intent(post.id);
        for (const other of [B, await loginAgain(A)]) {
            assert.equal((await browser(other, "GET", approvalUrl(approvalId))).status, 404);
            assert.equal((await browser(other, "POST", approvalUrl(approvalId, "/approve"))).status, 404);
        }
        const byAgent = await ctx.api("POST", approvalUrl(approvalId, "/approve"), { origin: null, headers: { Authorization: `Bearer ${agent.token}` } });
        assert.equal(byAgent.status, 401);
        assert.equal(errorCode(await agent.call("DELETE", `/posts/${post.id}`, { approvalId })), "APPROVAL_PENDING");
    });

    test("another connection cannot use the approval", async () => {
        const post = await newPost(A);
        const { approvalId } = await intent(post.id);
        await browser(A, "POST", approvalUrl(approvalId, "/approve"));
        const other = await pair(A, "antigravity");
        assert.equal(errorCode(await other.call("DELETE", `/posts/${post.id}`, { approvalId })), "APPROVAL_INVALID");
        assert.ok(await postRow(post.id));
    });
});

describe("5. Logout, expiry and disconnect stop the agent at once", () => {
    /** Runs every write and checks the answer and that nothing changed. */
    async function assertLockedOut(agent, code, post, revision, approvalId) {
        const count = async () => (await ctx.db.query(
            "SELECT (SELECT count(*) FROM posts WHERE user_id = $1)::int AS posts, (SELECT count(*) FROM comments WHERE user_id = $1)::int AS comments", [A.id])).rows[0];
        const before = await count();
        const attempts = [
            ["GET", "/me"], ["GET", "/my-posts"], ["POST", "/posts", { title: "late", body: "late" }],
            ["POST", `/posts/${post.id}/comments`, { body: "late" }], ["PUT", `/posts/${post.id}`, { title: "late", revision }],
            ["POST", `/posts/${post.id}/delete-intents`], ["DELETE", `/posts/${post.id}`, { approvalId }]
        ];
        for (const [method, url, body] of attempts) {
            const res = await agent.call(method, url, body);
            assert.equal(res.status, 401, `${method} ${url}`);
            assert.equal(errorCode(res), code, `${method} ${url}`);
        }
        assert.deepEqual(await count(), before);
        assert.equal((await postRow(post.id)).title, "Garden plan");
    }

    async function ready() {
        const session = await loginAgain(A);
        const agent = await pair(session);
        const post = await newPost(A);
        const revision = await revisionOf(agent, post.id);
        const { approvalId } = (await agent.call("POST", `/posts/${post.id}/delete-intents`)).json.data;
        await browser(session, "POST", `/api/integrations/delete-approvals/${approvalId}/approve`);
        return { session, agent, post, revision, approvalId };
    }

    test("logout: LOGIN_REQUIRED, even with an approved deletion waiting", async () => {
        const s = await ready();
        await browser(s.session, "POST", "/api/auth/logout");
        await assertLockedOut(s.agent, "LOGIN_REQUIRED", s.post, s.revision, s.approvalId);
        assert.equal((await ctx.db.query("SELECT 1 FROM integration_connections WHERE id = $1", [s.agent.id])).rowCount, 0);
    });

    test("session expiry: LOGIN_REQUIRED, and the page says Expired", async () => {
        const s = await ready();
        await ctx.db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = (SELECT session_id FROM integration_connections WHERE id = $1)", [s.agent.id]);
        await assertLockedOut(s.agent, "LOGIN_REQUIRED", s.post, s.revision, s.approvalId);
        assert.equal((await statusOf(A, "claude")).status, "expired");
    });

    test("disconnect: CONNECTION_REVOKED, and the page says Disconnected", async () => {
        const s = await ready();
        assert.equal((await browser(s.session, "DELETE", `/api/integrations/${s.agent.id}`)).status, 200);
        await assertLockedOut(s.agent, "CONNECTION_REVOKED", s.post, s.revision, s.approvalId);
        assert.equal((await statusOf(A, "claude")).status, "disconnected");
    });

    test("status was fine, then the connection ends while a write is running: nothing is written", async () => {
        const cases = [
            ["CONNECTION_REVOKED", (s) => browser(s.session, "DELETE", `/api/integrations/${s.agent.id}`)],
            ["LOGIN_REQUIRED", (s) => browser(s.session, "POST", "/api/auth/logout")]
        ];
        for (const [code, end] of cases) {
            const s = await ready();
            // The request has passed authentication; the connection ends before each service call writes.
            const { user, connection } = await integrationService.authenticateToken(s.agent.token, "claude");
            await end(s);
            const origin = "http://localhost:5173";
            const writes = [
                () => agentService.createPost(user, connection, { title: "raced", body: "raced" }, origin),
                () => agentService.commentOnPost(user, connection, s.post.id, "raced", origin),
                () => agentService.editPost(user, connection, s.post.id, { title: "raced", revision: s.revision }, origin),
                () => agentService.requestDelete(user, connection, s.post.id, origin),
                () => agentService.deletePost(user, connection, s.post.id, { approvalId: s.approvalId })
            ];
            for (const write of writes) await assert.rejects(write, (err) => err.code === code && err.status === 401);
            const { rows } = await ctx.db.query(
                "SELECT 1 FROM posts WHERE user_id = $1 AND title = 'raced' UNION ALL SELECT 1 FROM comments WHERE user_id = $1 AND body = 'raced'", [A.id]);
            assert.equal(rows.length, 0);
            assert.equal((await postRow(s.post.id)).title, "Garden plan");
        }
    });
});

describe("6. Secrets and guessing", () => {
    test("no code or token is stored or logged, and only its own creation response contains it", async () => {
        assert.ok(secrets.length > 20);
        const tables = await ctx.db.query(`SELECT (SELECT json_agg(c)::text FROM integration_connections c) AS a, (SELECT json_agg(p)::text FROM integration_pairing_codes p) AS b`);
        const stored = Object.values(tables.rows[0]).join(" ");
        const logged = logs.join("\n");
        for (const secret of secrets) {
            assert.ok(!stored.includes(secret) && !stored.includes(secret.replace(/-/g, "")), "not in the database");
            assert.ok(!logged.includes(secret), "not in the logs");
        }
        const list = await browser(A, "GET", "/api/integrations");
        assert.ok(secrets.every((secret) => !list.text.includes(secret)));
        assert.doesNotMatch(list.text, /token|hash/i);
        assert.deepEqual(ctx.findLeaks(), []);
    });

    test("guessing codes is rate limited, even for a correct code afterwards", async () => {
        const good = await newCode(A);
        let res;
        for (let i = 0; i < 12; i += 1) res = await exchange("ABCD-EFGH-JKMN");
        assert.equal(res.status, 429);
        assert.ok(Number(res.headers.get("retry-after")) > 0);
        assert.equal((await exchange(good)).status, 429);
    });
});
