const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { setup, SAMPLE } = require("./helpers");

let ctx, A, B;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("db-a");
    B = await ctx.createUser("db-b");
});
after(async () => { await ctx.teardown(); });

/** Runs `work(client)` in a transaction that is ALWAYS rolled back. */
async function inRolledBackTransaction(work) {
    const client = await ctx.db.connect();
    try {
        await client.query("BEGIN");
        return await work(client);
    } finally {
        await client.query("ROLLBACK");
        client.release();
    }
}

/** Expects `sql` to fail with the given SQLSTATE (and constraint, if given), inside a rolled-back transaction. */
async function expectDbError(sql, params, code, constraint) {
    const err = await inRolledBackTransaction(async (client) => {
        try { await client.query(sql, params); return null; } catch (e) { return e; }
    });
    assert.ok(err, `expected ${code} for: ${sql}`);
    assert.equal(err.code, code);
    if (constraint) assert.equal(err.constraint, constraint);
}

describe("Schema is unchanged", () => {
    test("tables and columns match the migrated design", async () => {
        const expected = {
            // Assignment 6 (010_gpt_mentions.sql)
            ai_mention_jobs: ["attempts", "comment_id", "created_at", "id", "last_error", "next_attempt_at", "post_id",
                "requested_by", "response_comment_id", "source_version", "status", "updated_at"],
            comment_mentions: ["added_in_version", "comment_id", "created_at", "mentioned_user_id"],
            post_mentions: ["added_in_version", "created_at", "mentioned_user_id", "post_id"],
            audit_logs: ["changed_by", "changed_on", "id", "new_value", "old_value", "record_id", "table_name"],
            blocked_users: ["blocked_id", "blocker_id", "created_at"],
            chats: ["created_at", "id", "participant_one_id", "participant_two_id"],
            comments: ["body", "content_version", "created_at", "id", "moderation_reason", "moderation_status", "parent_comment_id",
                "post_id", "reviewed_at", "reviewed_by", "user_id"],
            comments1: ["body", "created_at", "id", "post_id", "user_id"],
            messages: ["body", "chat_id", "created_at", "id", "sender_id"],
            moderation_decisions: ["content_id", "content_type", "decision", "id", "reason", "reviewed_at", "reviewed_by"],
            moderation_results: ["categories", "content_id", "content_type", "created_at", "error", "flagged", "id", "model", "scores"],
            post_categories: ["name"],
            post_likes: ["created_at", "post_id", "user_id"],
            post_shares: ["created_at", "id", "message_id", "post_id", "recipient_id", "sender_id"],
            posts: ["body", "category", "content_version", "created_at", "gpt_consent", "id", "moderation_reason", "moderation_status", "reviewed_at", "reviewed_by",
                "summary", "summary_generated_at", "summary_source_hash", "summary_status", "title", "user_id", "visibility"],
            sessions: ["created_at", "expires_at", "id", "token_hash", "user_id"],
            user_name_changes: ["changed_at", "id", "new_name", "old_name", "user_id"],
            user_profile_photos: ["mime_type", "size_bytes", "storage_key", "uploaded_at", "user_id"],
            users: ["account_type", "created_at", "email", "email_notifications", "id", "name", "password_hash", "role"],
            // Assignment 8 (011_stripe_badge_payments.sql)
            payment_transactions: ["amount_minor", "checkout_expires_at", "created_at", "currency", "failure_code",
                "failure_message", "id", "paid_at", "product_code", "refunded_at", "refunded_minor", "status",
                "stripe_checkout_session_id", "stripe_payment_intent_id", "updated_at", "user_id"],
            stripe_webhook_events: ["event_type", "outcome", "payment_transaction_id", "processed_at", "stripe_event_id"],
            user_badges: ["badge_type", "granted_at", "payment_transaction_id", "revoked_at", "user_id"],
            // Assignment 10 (012_agent_integrations.sql)
            integration_pairing_codes: ["code_hash", "consumed_at", "created_at", "expires_at", "id", "provider", "session_id", "user_id"],
            integration_connections: ["created_at", "expires_at", "id", "last_used_at", "provider", "revoked_at", "scopes",
                "session_id", "token_hash", "user_id"],
            integration_delete_approvals: ["approved_at", "connection_id", "consumed_at", "created_at", "expires_at", "id",
                "post_id", "session_id"]
        };
        const { rows } = await ctx.db.query(
            `SELECT table_name, array_agg(column_name::text ORDER BY column_name) AS cols
             FROM information_schema.columns WHERE table_schema = 'public'
             GROUP BY table_name ORDER BY table_name`
        );
        // comments1 is a legacy table that exists only in the development
        // database; database/migrations (fresh installs) does not create it.
        if (!ctx.hasSampleData) delete expected.comments1;
        const actual = Object.fromEntries(rows.map((r) => [r.table_name, r.cols]));
        assert.deepEqual(actual, expected);
    });

    test("key constraints are still present", async () => {
        const { rows } = await ctx.db.query("SELECT conname FROM pg_constraint WHERE connamespace = 'public'::regnamespace");
        const names = new Set(rows.map((r) => r.conname));
        for (const name of [
            "users_email_key", "sessions_token_hash_key", "uq_chat_participants", "chk_chat_different_participants",
            "pk_blocked_users", "chk_cannot_block_self", "fk_comments_parent_same_post", "uq_comments_id_post",
            "chk_comment_not_own_parent", "chk_message_body_not_empty"
        ]) {
            assert.ok(names.has(name), `constraint ${name} exists`);
        }
    });
});

describe("Sample data is preserved", () => {
    test("original sample users, posts and the comments1 row still exist (development database only)", async (t) => {
        if (!ctx.hasSampleData) return t.skip("no original sample data (fresh database)");
        const users = await ctx.db.query("SELECT id, password_hash FROM users WHERE id = ANY($1::int[]) ORDER BY id", [SAMPLE.userIds]);
        assert.deepEqual(users.rows.map((r) => r.id), SAMPLE.userIds);
        assert.ok(users.rows.every((r) => r.password_hash === null), "sample users' password_hash untouched (still NULL)");

        const posts = await ctx.db.query("SELECT id FROM posts WHERE id = ANY($1::int[]) ORDER BY id", [SAMPLE.postIds]);
        assert.deepEqual(posts.rows.map((r) => r.id), SAMPLE.postIds);

        const c1 = await ctx.db.query("SELECT id FROM comments1 WHERE id = ANY($1::int[]) ORDER BY id", [SAMPLE.comments1Ids]);
        assert.deepEqual(c1.rows.map((r) => r.id), SAMPLE.comments1Ids);
    });
});

describe("Database constraints are enforced (checked in rolled-back transactions)", () => {
    test("chats: participants must be in ascending order and unique", async () => {
        const [lo, hi] = [Math.min(A.id, B.id), Math.max(A.id, B.id)];
        await expectDbError("INSERT INTO chats (participant_one_id, participant_two_id) VALUES ($1, $2)", [hi, lo], "23514", "chk_chat_different_participants");
        await expectDbError("INSERT INTO chats (participant_one_id, participant_two_id) VALUES ($1, $1)", [lo], "23514", "chk_chat_different_participants");

        const dup = await inRolledBackTransaction(async (client) => {
            await client.query("INSERT INTO chats (participant_one_id, participant_two_id) VALUES ($1, $2)", [lo, hi]);
            try { await client.query("INSERT INTO chats (participant_one_id, participant_two_id) VALUES ($1, $2)", [lo, hi]); return null; } catch (e) { return e; }
        });
        assert.equal(dup && dup.constraint, "uq_chat_participants");
    });

    test("comments: a reply cannot belong to a different post than its parent", async () => {
        const p1 = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "p1", body: "b" } })).json.data.post;
        const p2 = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "p2", body: "b" } })).json.data.post;
        const parent = (await ctx.api("POST", `/api/posts/${p1.id}/comments`, { cookie: A.cookie, body: { body: "parent" } })).json.data.comment;

        await expectDbError(
            "INSERT INTO comments (post_id, user_id, body, parent_comment_id) VALUES ($1, $2, 'x', $3)",
            [p2.id, A.id, parent.id], "23503", "fk_comments_parent_same_post"
        );
    });

    test("blocked_users: no self-blocking, no duplicates", async () => {
        await expectDbError("INSERT INTO blocked_users (blocker_id, blocked_id) VALUES ($1, $1)", [A.id], "23514", "chk_cannot_block_self");
        const dup = await inRolledBackTransaction(async (client) => {
            await client.query("INSERT INTO blocked_users (blocker_id, blocked_id) VALUES ($1, $2)", [A.id, B.id]);
            try { await client.query("INSERT INTO blocked_users (blocker_id, blocked_id) VALUES ($1, $2)", [A.id, B.id]); return null; } catch (e) { return e; }
        });
        assert.equal(dup && dup.constraint, "pk_blocked_users");
    });

    test("messages: whitespace-only bodies are rejected by the database too", async () => {
        const chat = (await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: B.id } })).json.data.chat;
        await expectDbError("INSERT INTO messages (chat_id, sender_id, body) VALUES ($1, $2, '   ')", [chat.id, A.id], "23514", "chk_message_body_not_empty");
    });

    test("ids are generated by the database (GENERATED ALWAYS), never supplied", async () => {
        await expectDbError("INSERT INTO posts (id, user_id, title, body) VALUES (1, $1, 't', 'b')", [A.id], "428C9");
    });
});

describe("Source code checks", () => {
    const backendDir = path.join(__dirname, "..");
    const sourceFiles = ["app.js", "server.js", "config", "controllers", "middleware", "routes", "services", "utils"]
        .flatMap((entry) => {
            const full = path.join(backendDir, entry);
            return fs.statSync(full).isDirectory()
                ? fs.readdirSync(full).filter((f) => f.endsWith(".js")).map((f) => path.join(full, f))
                : [full];
        });

    // Interpolations allowed inside SQL text: fixed SQL fragments defined in
    // the services and numeric placeholder positions. Never request data.
    const ALLOWED_SQL_INTERPOLATIONS = new Set([
        "POST_SELECT", "NEWEST_FIRST", "COMMENT_SELECT", "OLDEST_FIRST", "RETURNING_COMMENT",
        "PRIVATE_USER_COLUMNS", "where", "extraWhere", "tail",
        // utils/avatar.js and utils/nameChange.js: code constants only
        "USER_AVATAR_URL", "OTHER_AVATAR_URL", "AVATAR_ROUTE", "idColumn",
        "NAME_CHANGE_AVAILABLE_AT", "NAME_CHANGE_COOLDOWN_HOURS",
        // services/blockService.js: block-visibility conditions built only from
        // SQL written in code (placeholders and column names)
        "userExpr", "otherExpr", "POST_VISIBLE_TO_VIEWER", "POST_VISIBLE_TO_RECIPIENT",
        "SHARED_POST_VISIBLE", "NO_BLOCK_WITH_VIEWER",
        // services/visibility.js and userService.js: moderation-aware
        // visibility conditions (fixed SQL, placeholders and column names)
        "POST_OPEN_TO_VIEWER", "POST_OPEN_TO_RECIPIENT", "COMMENT_VISIBLE_TO_VIEWER",
        "REPLY_VISIBLE_TO_VIEWER", "POST_COUNTED_FOR_VIEWER",
        // services/adminModerationService.js: fixed queue CTE and hash expression
        "QUEUE_ITEMS", "COMMENT_HASH_SQL",
        // services/aiJobService.js: fixed column list of ai_mention_jobs
        "JOB_COLUMNS",
        // services/paymentService.js (Assignment 8): fixed column list / SELECT
        // of payment_transactions and the fixed active-badge condition
        "TX_COLUMNS", "ADMIN_SELECT", "userIdSql", 'HAS_OFFICIAL_BADGE_SQL("u.id")',
        "params.length", "params.length + 1", "params.length + 2"
    ]);
    const SQL_KEYWORDS = /\b(SELECT|INSERT|UPDATE|DELETE|WHERE|FROM|ORDER BY|RETURNING)\b/;

    test("every SQL statement uses bound parameters; only fixed fragments are interpolated", () => {
        const problems = [];

        for (const file of sourceFiles) {
            const source = fs.readFileSync(file, "utf8");

            for (const match of source.matchAll(/`([^`]*)`/g)) {
                const template = match[1];
                if (!SQL_KEYWORDS.test(template)) continue;

                for (const [, expr] of template.matchAll(/\$\{([^}]*)\}/g)) {
                    if (!ALLOWED_SQL_INTERPOLATIONS.has(expr.trim())) {
                        problems.push(`${path.relative(backendDir, file)}: \${${expr}}`);
                    }
                }
            }

            // String concatenation into a query call is also forbidden.
            if (/\.query\(\s*(["'`])[^"'`]*\1\s*\+/.test(source)) {
                problems.push(`${path.relative(backendDir, file)}: string concatenation in query()`);
            }
        }

        assert.deepEqual(problems, []);
    });

    test("no request data is ever placed directly into SQL text", () => {
        for (const file of sourceFiles) {
            const source = fs.readFileSync(file, "utf8");
            assert.doesNotMatch(source, /`[^`]*\b(SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{\s*req\./, file);
        }
    });

    test("multi-step writes run inside transactions with row locks where ownership is checked", () => {
        const read = (f) => fs.readFileSync(path.join(backendDir, "services", f), "utf8");
        const auth = read("authService.js");
        const posts = read("postService.js");
        const comments = read("commentService.js");

        assert.match(auth, /async function register[\s\S]*?withTransaction/, "register: user + session together");
        assert.match(auth, /async function login[\s\S]*?withTransaction/, "login: session rotation together");
        for (const [name, source, table] of [["posts", posts, "posts"], ["comments", comments, "comments"]]) {
            assert.match(source, new RegExp(`FROM ${table} WHERE id = \\$1 FOR UPDATE`), `${name}: row lock before ownership check`);
            assert.match(source, /async function update\w+\([\s\S]*?(withTransaction|withUser)\(/, `${name}: update in a transaction`);
            assert.match(source, /async function delete\w+\([\s\S]*?withTransaction/, `${name}: delete in a transaction`);
        }
    });

    test("user identity in controllers comes only from req.user", () => {
        const dir = path.join(backendDir, "controllers");
        for (const file of fs.readdirSync(dir)) {
            const source = fs.readFileSync(path.join(dir, file), "utf8");

            // The only id ever read from a body is the OTHER user: the chat
            // participant when starting a chat, or the recipient of a share.
            const bodyIds = [...source.matchAll(/req\.body\.(\w*[iI]d)\b/g)].map((m) => m[0]);
            if (file === "chatController.js") {
                assert.deepEqual(bodyIds, ["req.body.userId"], file);
                assert.match(source, /findOrCreateChat\(req\.user\.id, req\.body\.userId\)/, "caller from session, target from body");
            } else if (file === "postController.js") {
                assert.deepEqual(bodyIds, ["req.body.userId"], file);
                assert.match(source, /sharePost\(req\.user, req\.ids\.id, req\.body\.userId\)/, "sender from session, recipient from body");
            } else {
                assert.deepEqual(bodyIds, [], file);
            }

            // GET /api/agent/user-posts?userId= names the author whose posts are
            // LISTED; the caller is still req.user (set from the agent token).
            if (file === "agentController.js") {
                assert.deepEqual(source.match(/req\.(headers|query|cookies)\.[\w-]*user\w*/gi), ["req.query.userId"], file);
                assert.match(source, /const target = parseTargetUser\(req\.query\.userId\);\s+sendSuccess\(res, 200, await agentService\.userPosts\(req\.user, target,/);
                continue;
            }
            assert.doesNotMatch(source, /req\.(headers|query|cookies)\.[\w-]*user/i, file);
        }
    });
});
