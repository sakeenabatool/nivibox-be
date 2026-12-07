/**
 * Assignment 5 foundation (migration 007): roles, requireAdmin, the seed
 * script, moderation columns and tables, summary stale tracking, audit
 * coverage and secret redaction, and AI config validation.
 *
 * Runs against the real database and the real Express app, like the other
 * suites. Rows this file writes outside the test users' cascade
 * (moderation_results, moderation_decisions) are removed in after().
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { execFile } = require("child_process");

const { setup, errorCode } = require("./helpers");
const { withUser } = require("../utils/transaction");
const { loadAiConfig, ConfigError, aiConfig, DEFAULTS } = require("../config/ai");
const { readEmail } = require("../scripts/seedAdmin");

const SEED_SCRIPT = path.join(__dirname, "..", "scripts", "seedAdmin.js");
// Looks like a key to the redaction patterns; not a real credential.
const FAKE_KEY = "sk-proj-TESTONLYabcdefghijklmnop0123456789";

let ctx, U, A, postId, commentId;
const moderationIds = { results: [], decisions: [] };

const role = async (id) => (await ctx.db.query("SELECT role FROM users WHERE id = $1", [id])).rows[0].role;
const lastAudit = async (table, recordId) => (await ctx.db.query(
    `SELECT old_value, new_value, changed_by FROM audit_logs
     WHERE table_name = $1 AND record_id = $2 ORDER BY id DESC LIMIT 1`,
    [table, String(recordId)]
)).rows[0];

/** Runs the seed script as a real CLI process: { code, stdout, stderr }. */
function runSeed(args, env = {}) {
    return new Promise((resolve) => {
        execFile(process.execPath, [SEED_SCRIPT, ...args], { env: { ...process.env, ADMIN_EMAIL: "", ...env } },
            (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    });
}

before(async () => {
    ctx = await setup();
    U = await ctx.createUser("ai-user");
    A = await ctx.createUser("ai-admin");

    const post = await ctx.api("POST", "/api/posts", { cookie: U.cookie, body: { title: "Foundation title", body: "Foundation body" } });
    postId = post.json.data.post.id;
    const comment = await ctx.api("POST", `/api/posts/${postId}/comments`, { cookie: U.cookie, body: { body: "Foundation comment" } });
    commentId = comment.json.data.comment.id;
});

after(async () => {
    if (moderationIds.results.length) {
        await ctx.db.query("DELETE FROM moderation_results WHERE id = ANY($1::bigint[])", [moderationIds.results]);
    }
    if (moderationIds.decisions.length) {
        await ctx.db.query("DELETE FROM moderation_decisions WHERE id = ANY($1::bigint[])", [moderationIds.decisions]);
    }
    await ctx.teardown();
});

describe("1. Roles: registration is always 'user'", () => {
    test("a role in the registration body is ignored", async () => {
        const email = `nivibox.test.role-attempt.${Date.now()}@example.com`;
        const res = await ctx.api("POST", "/api/auth/register", {
            body: { name: "Role attempt", email, password: "Correct-Horse-9", role: "admin" }
        });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.user.role, "user");
        assert.equal(await role(res.json.data.user.id), "user");
        await ctx.db.query("DELETE FROM users WHERE id = $1 AND email LIKE 'nivibox.test.%'", [res.json.data.user.id]);
    });

    test("own role is visible in /auth/me and login; public user objects never show it", async () => {
        const me = await ctx.api("GET", "/api/auth/me", { cookie: U.cookie });
        assert.equal(me.json.data.user.role, "user");

        const login = await ctx.api("POST", "/api/auth/login", { body: { email: U.email, password: U.password } });
        assert.equal(login.json.data.user.role, "user");
        U.cookie = login.sessionCookie.split(";")[0];   // login replaced the old session

        const other = await ctx.api("GET", `/api/users/${A.id}`, { cookie: U.cookie });
        assert.equal("role" in other.json.data.user, false);
    });

    test("the database rejects any role other than user/admin", async () => {
        await assert.rejects(
            ctx.db.query("UPDATE users SET role = 'superadmin' WHERE id = $1", [U.id]),
            (err) => err.code === "23514" && err.constraint === "chk_users_role"
        );
    });
});

describe("2. requireAdmin reads the role from the database on every request", () => {
    test("anonymous -> 401, ordinary user -> 403 ADMIN_REQUIRED", async () => {
        const anon = await ctx.api("GET", "/api/admin/anything");
        assert.equal(anon.status, 401);

        const user = await ctx.api("GET", "/api/admin/anything", { cookie: U.cookie });
        assert.equal(user.status, 403);
        assert.equal(errorCode(user), "ADMIN_REQUIRED");
    });

    test("promotion and demotion take effect on the very next request, same session", async () => {
        const beforePromotion = await ctx.api("GET", "/api/admin/anything", { cookie: A.cookie });
        assert.equal(beforePromotion.status, 403);

        await ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [A.id]);
        const asAdmin = await ctx.api("GET", "/api/admin/anything", { cookie: A.cookie });
        // Passed the guard; the route itself does not exist yet.
        assert.equal(asAdmin.status, 404);
        assert.equal(errorCode(asAdmin), "ROUTE_NOT_FOUND");

        await ctx.db.query("UPDATE users SET role = 'user' WHERE id = $1", [A.id]);
        const demoted = await ctx.api("GET", "/api/admin/anything", { cookie: A.cookie });
        assert.equal(demoted.status, 403);
    });

    test("no request can make a user admin: role is ignored by PATCH /users/me", async () => {
        const res = await ctx.api("PATCH", "/api/users/me", { cookie: U.cookie, body: { name: "Still a user", role: "admin" } });
        assert.equal(res.status, 200);
        assert.equal("role" in res.json.data.user, false);
        assert.equal(await role(U.id), "user");
    });
});

describe("3. seed:admin CLI", () => {
    test("email parsing: argument wins over ADMIN_EMAIL, lowercased, invalid rejected", () => {
        assert.equal(readEmail(["Some@Example.COM"], { ADMIN_EMAIL: "other@example.com" }), "some@example.com");
        assert.equal(readEmail([], { ADMIN_EMAIL: " env@example.com " }), "env@example.com");
        assert.equal(readEmail([], {}), null);
        assert.equal(readEmail(["not-an-email"], {}), null);
    });

    test("promotes an existing user, is idempotent, and fails for unknown emails", async () => {
        const unknown = await runSeed(["nobody.nivibox.test@example.invalid"]);
        assert.equal(unknown.code, 1);

        const usage = await runSeed([]);
        assert.equal(usage.code, 1);

        const promoted = await runSeed([], { ADMIN_EMAIL: A.email.toUpperCase() });
        assert.equal(promoted.code, 0, promoted.stderr);
        assert.match(promoted.stdout, new RegExp(`User ${A.id} is now an admin`));
        assert.equal(await role(A.id), "admin");

        const again = await runSeed([A.email]);
        assert.equal(again.code, 0);
        assert.match(again.stdout, /already an admin/);

        // Audited as a system change (no signed-in actor).
        const entry = await lastAudit("users", A.id);
        assert.deepEqual(entry.new_value, { role: "admin" });
        assert.equal(entry.changed_by, null);

        // Output never contains the email or database credentials.
        for (const out of [promoted.stdout, promoted.stderr, again.stdout]) {
            assert.equal(out.includes(A.email), false);
            if (process.env.DB_PASSWORD) assert.equal(out.includes(process.env.DB_PASSWORD), false);
        }
    });
});

describe("4. Moderation columns", () => {
    test("rows written without a status default to pending_review (existing rows were backfilled to published)", async () => {
        // The API always sets the status from moderation (see moderation.test.js);
        // a raw INSERT that forgets it must still not publish anything.
        const client = await ctx.db.connect();
        try {
            await client.query("BEGIN");
            const { rows: [p] } = await client.query(
                "INSERT INTO posts (user_id, title, body) VALUES ($1, 'raw', 'raw') RETURNING id, moderation_status, reviewed_by", [U.id]);
            const { rows: [c] } = await client.query(
                "INSERT INTO comments (post_id, user_id, body) VALUES ($1, $2, 'raw') RETURNING moderation_status", [p.id, U.id]);
            assert.deepEqual({ moderation_status: p.moderation_status, reviewed_by: p.reviewed_by },
                { moderation_status: "pending_review", reviewed_by: null });
            assert.equal(c.moderation_status, "pending_review");
        } finally {
            await client.query("ROLLBACK");
            client.release();
        }

        const defaults = (await ctx.db.query(
            `SELECT table_name, column_default FROM information_schema.columns
             WHERE column_name = 'moderation_status' AND table_name IN ('posts', 'comments') ORDER BY 1`
        )).rows;
        assert.deepEqual(defaults.map((d) => d.column_default), ["'pending_review'::text", "'pending_review'::text"]);
    });

    test("an admin decision on a post and a comment is audited with the admin as actor", async () => {
        // Make A an admin for this test (the seed test already did; be explicit).
        await ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [A.id]);

        await withUser(A.id, async (client) => {
            await client.query(
                `UPDATE posts SET moderation_status = 'rejected', moderation_reason = 'Spam',
                                  reviewed_by = $1, reviewed_at = now() WHERE id = $2`,
                [A.id, postId]
            );
            await client.query(
                `UPDATE comments SET moderation_status = 'rejected', moderation_reason = 'Off-topic',
                                     reviewed_by = $1, reviewed_at = now() WHERE id = $2`,
                [A.id, commentId]
            );
        });

        const postEntry = await lastAudit("posts", postId);
        assert.equal(postEntry.changed_by, A.id);
        assert.deepEqual(Object.keys(postEntry.new_value).sort(), ["moderation_reason", "moderation_status", "reviewed_at", "reviewed_by"]);
        assert.equal(postEntry.old_value.moderation_status, "published");   // the fake moderation client passed it
        assert.equal(postEntry.new_value.moderation_status, "rejected");
        assert.equal(postEntry.new_value.moderation_reason, "Spam");
        assert.equal(postEntry.new_value.reviewed_by, A.id);

        const commentEntry = await lastAudit("comments", commentId);
        assert.equal(commentEntry.changed_by, A.id);
        assert.equal(commentEntry.old_value.moderation_status, "published");
        assert.equal(commentEntry.new_value.moderation_status, "rejected");
        assert.equal(commentEntry.new_value.reviewed_by, A.id);
    });

    test("invalid status, over-long reason and reviewed_by without reviewed_at are rejected", async () => {
        await assert.rejects(ctx.db.query("UPDATE posts SET moderation_status = 'approved' WHERE id = $1", [postId]),
            (e) => e.constraint === "chk_posts_moderation_status");
        await assert.rejects(ctx.db.query("UPDATE comments SET moderation_reason = repeat('x', 1001) WHERE id = $1", [commentId]),
            (e) => e.constraint === "chk_comments_moderation_reason_length");
        await assert.rejects(ctx.db.query("UPDATE posts SET reviewed_by = $1, reviewed_at = NULL WHERE id = $2", [A.id, postId]),
            (e) => e.constraint === "chk_posts_reviewed_pair");
    });
});

describe("5. moderation_results and moderation_decisions", () => {
    test("a result row or an error row is accepted; a mix, or an error echoing a key, is not", async () => {
        const ok = await ctx.db.query(
            `INSERT INTO moderation_results (content_type, content_id, flagged, categories, scores, model)
             VALUES ('post', $1, false, '{"hate": false}', '{"hate": 0.001}', 'omni-moderation-latest') RETURNING id`,
            [postId]
        );
        const err = await ctx.db.query(
            `INSERT INTO moderation_results (content_type, content_id, model, error)
             VALUES ('comment', $1, 'omni-moderation-latest', 'timeout after 5000 ms') RETURNING id`,
            [commentId]
        );
        moderationIds.results.push(ok.rows[0].id, err.rows[0].id);

        await assert.rejects(ctx.db.query(
            `INSERT INTO moderation_results (content_type, content_id, flagged, categories, scores, error)
             VALUES ('post', $1, true, '{}', '{}', 'both')`, [postId]
        ), (e) => e.constraint === "chk_moderation_results_outcome");

        await assert.rejects(ctx.db.query(
            "INSERT INTO moderation_results (content_type, content_id, error) VALUES ('post', $1, $2)",
            [postId, `401 Incorrect API key provided: ${FAKE_KEY}`]
        ), (e) => e.constraint === "chk_moderation_results_error_safe");

        await assert.rejects(ctx.db.query(
            "INSERT INTO moderation_results (content_type, content_id, error) VALUES ('video', $1, 'x')", [postId]
        ), (e) => e.constraint === "chk_moderation_results_content_type");
    });

    test("a rejection needs a reason; an approval does not", async () => {
        const approved = await ctx.db.query(
            "INSERT INTO moderation_decisions (content_type, content_id, decision, reviewed_by) VALUES ('post', $1, 'approved', $2) RETURNING id",
            [postId, A.id]
        );
        moderationIds.decisions.push(approved.rows[0].id);

        await assert.rejects(ctx.db.query(
            "INSERT INTO moderation_decisions (content_type, content_id, decision, reason, reviewed_by) VALUES ('post', $1, 'rejected', '   ', $2)",
            [postId, A.id]
        ), (e) => e.constraint === "chk_moderation_decisions_reason");
    });
});

describe("6. Summaries: stale tracking is derived by the database", () => {
    const summaryState = async () => (await ctx.db.query(
        "SELECT summary_status, summary_source_hash = post_content_hash(title, body) AS fresh FROM posts WHERE id = $1",
        [postId]
    )).rows[0];

    test("saved -> outdated on edit -> fresh again when the edit is reverted -> none when cleared", async () => {
        assert.equal((await summaryState()).summary_status, "none");

        await withUser(U.id, (c) => c.query(
            `UPDATE posts SET summary = 'A short summary.', summary_source_hash = post_content_hash(title, body),
                              summary_generated_at = now() WHERE id = $1`, [postId]));
        assert.deepEqual(await summaryState(), { summary_status: "draft_saved", fresh: true });

        const edit = await ctx.api("PUT", `/api/posts/${postId}`, { cookie: U.cookie, body: { title: "Edited title", body: "Foundation body" } });
        assert.equal(edit.status, 200);
        assert.deepEqual(await summaryState(), { summary_status: "outdated", fresh: false });

        // The edit and the status change are ONE audit entry, by the editor.
        const entry = await lastAudit("posts", postId);
        assert.equal(entry.changed_by, U.id);
        assert.equal(entry.new_value.summary_status, "outdated");
        assert.equal(entry.new_value.title, "Edited title");

        await ctx.api("PUT", `/api/posts/${postId}`, { cookie: U.cookie, body: { title: "Foundation title", body: "Foundation body" } });
        assert.equal((await summaryState()).summary_status, "draft_saved");

        await ctx.db.query(
            "UPDATE posts SET summary = NULL, summary_source_hash = NULL, summary_generated_at = NULL WHERE id = $1", [postId]);
        assert.equal((await summaryState()).summary_status, "none");
    });

    test("the application cannot force a status: it is recomputed from the hash", async () => {
        await ctx.db.query(
            "UPDATE posts SET summary = 'S', summary_source_hash = repeat('0', 64), summary_status = 'draft_saved' WHERE id = $1", [postId]);
        assert.equal((await summaryState()).summary_status, "outdated");
        await ctx.db.query("UPDATE posts SET summary = NULL, summary_source_hash = NULL WHERE id = $1", [postId]);
    });

    test("a summary without a source hash is rejected", async () => {
        await assert.rejects(ctx.db.query("UPDATE posts SET summary = 'No hash' WHERE id = $1", [postId]),
            (e) => e.constraint === "chk_posts_summary_consistent");
    });

    test("post_content_hash keeps title and body apart", async () => {
        const { rows: [r] } = await ctx.db.query(
            "SELECT post_content_hash('ab', 'c') <> post_content_hash('a', 'bc') AS distinct_hashes, length(post_content_hash('a', 'b')) AS len");
        assert.deepEqual(r, { distinct_hashes: true, len: 64 });
    });
});

describe("7. No secrets in audit JSON", () => {
    test("key-like and bearer-like values are redacted; ordinary words are not", async () => {
        const body = `risk-assessment-framework-for-teams\nkey ${FAKE_KEY}\n${FAKE_KEY}\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz012345`;
        await withUser(U.id, (c) => c.query("UPDATE posts SET body = $1 WHERE id = $2", [body, postId]));

        const entry = await lastAudit("posts", postId);
        const stored = entry.new_value.body;
        assert.equal(stored.includes(FAKE_KEY), false);
        assert.equal(JSON.stringify(entry).includes("TESTONLY"), false);
        assert.equal(JSON.stringify(entry).includes("abcdefghijklmnopqrstuvwxyz012345"), false);
        assert.ok(stored.includes("risk-assessment-framework-for-teams"), "ordinary hyphenated words are kept");
        assert.equal((stored.match(/\[REDACTED\]/g) || []).length, 3);
        assert.equal(entry.changed_by, U.id);

        // The post itself is untouched: redaction applies to the audit copy only.
        const live = (await ctx.db.query("SELECT body FROM posts WHERE id = $1", [postId])).rows[0].body;
        assert.equal(live, body);
    });

    test("columns whose NAME looks secret are never copied, even ones not in the old exact list", async () => {
        const client = await ctx.db.connect();
        try {
            await client.query("BEGIN");
            await client.query(
                `CREATE TEMP TABLE audit_probe (id int PRIMARY KEY, note text, openai_api_key text, client_secret_value text, apikey text)
                 ON COMMIT DROP`);
            await client.query(
                `CREATE TRIGGER trg_audit_probe AFTER UPDATE ON audit_probe FOR EACH ROW EXECUTE FUNCTION audit_row_update()`);
            await client.query("INSERT INTO audit_probe VALUES (1, 'a', 'k1', 's1', 'x1')");
            await client.query("UPDATE audit_probe SET note = 'b', openai_api_key = 'k2', client_secret_value = 's2', apikey = 'x2'");

            const { rows: [entry] } = await client.query(
                "SELECT old_value, new_value FROM audit_logs WHERE table_name = 'audit_probe' ORDER BY id DESC LIMIT 1");
            assert.deepEqual(entry.new_value, { note: "b" });
            assert.deepEqual(entry.old_value, { note: "a" });

            // Only secret columns changed -> nothing is recorded at all.
            const before = (await client.query("SELECT count(*)::int AS n FROM audit_logs WHERE table_name = 'audit_probe'")).rows[0].n;
            await client.query("UPDATE audit_probe SET openai_api_key = 'k3'");
            const afterCount = (await client.query("SELECT count(*)::int AS n FROM audit_logs WHERE table_name = 'audit_probe'")).rows[0].n;
            assert.equal(afterCount, before);
        } finally {
            await client.query("ROLLBACK");   // drops the probe table and its audit rows
            client.release();
        }
    });

    test("the audit function is still SECURITY DEFINER with a pinned search_path", async () => {
        const { rows: [f] } = await ctx.db.query(
            "SELECT prosecdef, proconfig FROM pg_proc WHERE proname = 'audit_row_update'");
        assert.equal(f.prosecdef, true);
        assert.deepEqual(f.proconfig, ["search_path=pg_catalog, public"]);
    });
});

describe("8. AI configuration", () => {
    test("defaults apply when only the key is missing; AI is then disabled", () => {
        const c = loadAiConfig({});
        assert.equal(c.enabled, false);
        assert.equal(c.model, DEFAULTS.model);
        assert.equal(c.moderationModel, "omni-moderation-latest");
        assert.equal(c.maxInputChars, 12000);
    });

    test("the key is usable but hidden from logging, JSON and enumeration", () => {
        const c = loadAiConfig({ OPENAI_API_KEY: FAKE_KEY });
        assert.equal(c.enabled, true);
        assert.equal(c.apiKey, FAKE_KEY);
        assert.equal(JSON.stringify(c).includes(FAKE_KEY), false);
        assert.equal(require("util").inspect(c).includes(FAKE_KEY), false);
        assert.equal(Object.keys(c).includes("apiKey"), false);
        assert.equal(JSON.stringify({ ...c }).includes(FAKE_KEY), false);
        assert.throws(() => { "use strict"; c.apiKey = "x"; }, TypeError);
    });

    test("invalid values are rejected without echoing them", () => {
        const badKey = "sk-has spaces-and-is-wrong-but-secret";
        assert.throws(() => loadAiConfig({ OPENAI_API_KEY: badKey }), (e) => e instanceof ConfigError && !e.message.includes(badKey));
        assert.throws(() => loadAiConfig({ OPENAI_API_KEY: "not-a-key-at-all-1234567890" }), ConfigError);
        assert.throws(() => loadAiConfig({ OPENAI_MODEL: "gpt 6; rm -rf" }), /OPENAI_MODEL/);
        assert.throws(() => loadAiConfig({ OPENAI_MODERATION_MODEL: "" + "x".repeat(101) }), /OPENAI_MODERATION_MODEL/);
        for (const bad of ["499", "100001", "12k", "-5", "1e4"]) {
            assert.throws(() => loadAiConfig({ AI_MAX_INPUT_CHARS: bad }), /AI_MAX_INPUT_CHARS/, bad);
        }
        assert.equal(loadAiConfig({ AI_MAX_INPUT_CHARS: " 8000 " }).maxInputChars, 8000);
    });

    test("the app's loaded config exposes no key through enumeration", () => {
        assert.deepEqual(Object.keys(aiConfig).sort(), ["enabled", "maxInputChars", "model", "moderationModel", "rateLimitMax", "rateLimitWindowSeconds"]);
    });
});
