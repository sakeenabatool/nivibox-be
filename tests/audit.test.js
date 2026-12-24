/**
 * Assignment 4: trigger-based audit trail (migration 006, AUDIT_README.md).
 *
 * Runs against the real database and the real Express app, like the other
 * suites. Every check also records evidence; when the file finishes, the
 * evidence (with real sample audit rows) is written to ../evidence/.
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { setup, errorCode } = require("./helpers");
const { withUser } = require("../utils/transaction");

const EVIDENCE_DIR = path.join(__dirname, "..", "..", "evidence");
const evidence = {};
const touched = [];   // [table, recordId] pairs whose audit rows this file cleans up

let ctx, A, B, C, postId, commentId, chatId;

const auditRows = async (table, recordId) => (await ctx.db.query(
    `SELECT id, table_name, record_id, old_value, new_value, changed_by, changed_on
     FROM audit_logs WHERE table_name = $1 AND record_id = $2 ORDER BY id`,
    [table, String(recordId)]
)).rows;
const countRows = async (table, recordId, db = ctx.db) => (await db.query(
    "SELECT count(*)::int AS n FROM audit_logs WHERE table_name = $1 AND record_id = $2",
    [table, String(recordId)]
)).rows[0].n;
const last = (rows) => rows[rows.length - 1];
const keys = (obj) => Object.keys(obj).sort();

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("audit-a");
    B = await ctx.createUser("audit-b");
    C = await ctx.createUser("audit-c");

    const post = await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Original title", body: "Original body" } });
    postId = post.json.data.post.id;
    const comment = await ctx.api("POST", `/api/posts/${postId}/comments`, { cookie: A.cookie, body: { body: "First version" } });
    commentId = comment.json.data.comment.id;
    const chat = await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: B.id } });
    chatId = chat.json.data.chat.id;

    touched.push(["users", A.id], ["users", B.id], ["posts", postId], ["comments", commentId],
        ["chats", chatId], ["post_likes", `${postId}:${B.id}`]);
});

after(async () => {
    // Audit rows with changed_by = a test user are removed by teardown; the
    // system-initiated (changed_by NULL) rows this file created go here.
    for (const [table, id] of touched) {
        await ctx.db.query("DELETE FROM audit_logs WHERE table_name = $1 AND record_id = $2", [table, String(id)]);
    }
    await ctx.teardown();

    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    fs.writeFileSync(path.join(EVIDENCE_DIR, "audit-evidence.json"), JSON.stringify(evidence, null, 2) + "\n");
    console.log(`Evidence written to ${path.join(EVIDENCE_DIR, "audit-evidence.json")}`);
});

describe("1. Only changed fields are recorded", () => {
    test("PATCH /api/users/me (one field): old/new contain only name; changed_by = signed-in user; changed_on set", async () => {
        const before = await countRows("users", A.id);
        const newName = `${A.name} Khan`;
        const res = await ctx.api("PATCH", "/api/users/me", { cookie: A.cookie, body: { name: newName } });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.data.user.name, newName);
        assert.deepEqual(keys(res.json.data.user), ["avatarUrl", "createdAt", "email", "id", "name", "nameChangeAvailableAt", "officialBadge", "postCount"],
            "response shape is unchanged");

        const rows = await auditRows("users", A.id);
        assert.equal(rows.length, before + 1);
        const entry = last(rows);
        assert.deepEqual(entry.old_value, { name: A.name });
        assert.deepEqual(entry.new_value, { name: newName });
        assert.equal(entry.changed_by, A.id, "actor = req.user.id");
        assert.ok(entry.changed_on instanceof Date);
        assert.ok(Math.abs(Date.now() - entry.changed_on.getTime()) < 60_000, "changed_on is now");

        A.name = newName;
        evidence.singleFieldViaApi = { request: "PATCH /api/users/me", signedInUserId: A.id, auditEntry: entry };
    });

    test("PUT /api/posts/:id (three fields, then one field)", async () => {
        let res = await ctx.api("PUT", `/api/posts/${postId}`, {
            cookie: A.cookie, body: { title: "New title", body: "New body", category: "Technology" }
        });
        assert.equal(res.status, 200, res.text);
        let entry = last(await auditRows("posts", postId));
        // content_version (Assignment 6) changes with every text edit and is audited with it.
        assert.deepEqual(entry.old_value, { title: "Original title", body: "Original body", category: "General", content_version: 1 });
        assert.deepEqual(entry.new_value, { title: "New title", body: "New body", category: "Technology", content_version: 2 });
        assert.equal(entry.changed_by, A.id);
        evidence.multipleFields = entry;

        // The API always sends title AND body, but only the title differs.
        res = await ctx.api("PUT", `/api/posts/${postId}`, { cookie: A.cookie, body: { title: "Newer title", body: "New body" } });
        assert.equal(res.status, 200, res.text);
        entry = last(await auditRows("posts", postId));
        assert.deepEqual(entry.old_value, { title: "New title", content_version: 2 });
        assert.deepEqual(entry.new_value, { title: "Newer title", content_version: 3 });
        assert.deepEqual(keys(entry.old_value), keys(entry.new_value), "same keys in both");
        evidence.oneOfSeveralSentFieldsChanged = entry;
    });

    test("PUT /api/comments/:id is audited with the author as actor", async () => {
        const res = await ctx.api("PUT", `/api/comments/${commentId}`, { cookie: A.cookie, body: { body: "Second version" } });
        assert.equal(res.status, 200, res.text);
        const entry = last(await auditRows("comments", commentId));
        assert.deepEqual([entry.old_value, entry.new_value, entry.changed_by], [{ body: "First version", content_version: 1 }, { body: "Second version", content_version: 2 }, A.id]);
        evidence.commentEdit = entry;
    });
});

describe("2. No-op updates create no audit entry", () => {
    test("API update with identical values, and SQL SET col = col", async () => {
        const before = await countRows("posts", postId);
        const res = await ctx.api("PUT", `/api/posts/${postId}`, { cookie: A.cookie, body: { title: "Newer title", body: "New body" } });
        assert.equal(res.status, 200, res.text);
        await ctx.db.query("UPDATE posts SET title = title, body = body WHERE id = $1", [postId]);
        const usersBefore = await countRows("users", A.id);
        await ctx.db.query("UPDATE users SET name = name WHERE id = $1", [A.id]);

        assert.equal(await countRows("posts", postId), before);
        assert.equal(await countRows("users", A.id), usersBefore);
        evidence.noOpUpdate = { postsAuditRowsBefore: before, postsAuditRowsAfter: await countRows("posts", postId), usersAuditRowsUnchanged: true };
    });

    test("an update that changes ONLY password_hash creates no entry (checked inside the transaction)", async () => {
        const client = await ctx.db.connect();
        try {
            await client.query("BEGIN");
            const before = await countRows("users", A.id, client);
            const upd = await client.query("UPDATE users SET password_hash = password_hash || 'x' WHERE id = $1", [A.id]);
            assert.equal(upd.rowCount, 1);
            const afterInTx = await countRows("users", A.id, client);
            assert.equal(afterInTx, before, "trigger inserted nothing");
            evidence.secretOnlyUpdate = { rowsUpdated: upd.rowCount, auditRowsBefore: before, auditRowsAfterInSameTransaction: afterInTx };
        } finally {
            await client.query("ROLLBACK");   // leave the real hash untouched
            client.release();
        }
    });
});

describe("3. Actor handling", () => {
    test("system-initiated update (no set_config) has changed_by = NULL, even on a connection that just ran withUser", async () => {
        const client = await ctx.db.connect();
        try {
            await client.query("BEGIN");
            await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(A.id)]);
            await client.query("UPDATE posts SET title = 'Title by A' WHERE id = $1", [postId]);
            await client.query("COMMIT");
            const leftover = (await client.query("SELECT current_setting('app.current_user_id', true) AS v")).rows[0].v;
            // Same pooled connection, new transaction, no set_config:
            await client.query("UPDATE posts SET title = 'Title by system' WHERE id = $1", [postId]);

            const rows = await auditRows("posts", postId);
            const [byA, bySystem] = rows.slice(-2);
            assert.equal(byA.changed_by, A.id);
            assert.equal(bySystem.changed_by, null);
            assert.ok(leftover === "" || leftover === null, "transaction-local setting is gone after COMMIT");
            evidence.systemInitiated = { settingAfterCommitOnSameConnection: leftover, entryWithUser: byA, entryWithoutUser: bySystem };
        } finally {
            client.release();
        }
    });

    test("withUser rejects an invalid user id before touching the database", async () => {
        await assert.rejects(() => withUser("1; DROP TABLE users", async () => {}), TypeError);
        await assert.rejects(() => withUser(0, async () => {}), TypeError);
    });
});

describe("4. Rolled-back and failed updates leave no audit entry", () => {
    test("audit row exists inside the transaction, and is gone after ROLLBACK", async () => {
        const before = await countRows("posts", postId);
        let insideTx;
        await assert.rejects(withUser(A.id, async (client) => {
            await client.query("UPDATE posts SET title = 'Will be rolled back' WHERE id = $1", [postId]);
            insideTx = await countRows("posts", postId, client);
            throw new Error("simulated failure after the UPDATE");
        }), /simulated failure/);

        assert.equal(insideTx, before + 1, "the trigger did insert, inside the transaction");
        assert.equal(await countRows("posts", postId), before, "ROLLBACK removed it with the data change");
        const title = (await ctx.db.query("SELECT title FROM posts WHERE id = $1", [postId])).rows[0].title;
        assert.notEqual(title, "Will be rolled back");
        evidence.rollback = { auditRowsBefore: before, auditRowsInsideTransaction: insideTx, auditRowsAfterRollback: await countRows("posts", postId) };
    });

    test("an UPDATE that violates a constraint, and a name change refused by the cooldown, write nothing", async () => {
        const before = await countRows("posts", postId);
        await assert.rejects(ctx.db.query("UPDATE posts SET category = 'No such category' WHERE id = $1", [postId]), { code: "23503" });
        assert.equal(await countRows("posts", postId), before);

        const usersBefore = await countRows("users", A.id);
        const res = await ctx.api("PATCH", "/api/users/me", { cookie: A.cookie, body: { name: "Blocked by cooldown" } });
        assert.equal(res.status, 429);
        assert.equal(errorCode(res), "NAME_CHANGE_COOLDOWN");
        assert.equal(await countRows("users", A.id), usersBefore);
        evidence.failedUpdates = {
            fkViolation: { auditRowsBefore: before, auditRowsAfter: await countRows("posts", postId) },
            cooldown: { status: res.status, code: errorCode(res), auditRowsBefore: usersBefore, auditRowsAfter: await countRows("users", A.id) }
        };
    });
});

describe("5. Secrets and access control", () => {
    test("composite key: post_likes record_id is 'postId:userId'", async () => {
        const like = await ctx.api("PUT", `/api/posts/${postId}/like`, { cookie: B.cookie });
        assert.ok([200, 201].includes(like.status), like.text);
        await ctx.db.query("UPDATE post_likes SET created_at = created_at - interval '1 minute' WHERE post_id = $1 AND user_id = $2", [postId, B.id]);
        const entry = last(await auditRows("post_likes", `${postId}:${B.id}`));
        assert.deepEqual(keys(entry.new_value), ["created_at"]);
        assert.equal(entry.changed_by, null);

        const own = await ctx.api("GET", `/api/audit/post_likes/${postId}:${B.id}`, { cookie: B.cookie });
        assert.equal(own.status, 200, own.text);
        assert.equal(own.json.data.length, 1);
        assert.equal((await ctx.api("GET", `/api/audit/post_likes/${postId}:${B.id}`, { cookie: A.cookie })).status, 403);
        evidence.compositeKey = entry;
    });

    test("no audit row anywhere contains a secret key", async () => {
        const { rows } = await ctx.db.query(
            `SELECT count(*)::int AS n FROM audit_logs
             WHERE old_value ?| $1 OR new_value ?| $1 OR old_value::text ~ '\\$2[aby]\\$' OR new_value::text ~ '\\$2[aby]\\$'`,
            [["password", "password_hash", "token", "token_hash", "refresh_token"]]
        );
        assert.equal(rows[0].n, 0);
        evidence.secretsInAuditTable = rows[0].n;
    });

    test("owner reads own history newest first; response has exactly the documented fields", async () => {
        const res = await ctx.api("GET", `/api/audit/posts/${postId}`, { cookie: A.cookie });
        assert.equal(res.status, 200, res.text);
        const entries = res.json.data;
        assert.ok(entries.length >= 4);
        assert.deepEqual(keys(entries[0]), ["changed_by", "changed_on", "new_value", "old_value", "record_id", "table_name"]);
        for (let i = 1; i < entries.length; i++) {
            assert.ok(entries[i - 1].changed_on >= entries[i].changed_on, "newest first");
        }
        assert.deepEqual(entries[0].new_value, { title: "Title by system" }, "newest entry first");
        assert.equal(res.json.meta.total, entries.length);

        const userHistory = await ctx.api("GET", `/api/audit/users/${A.id}`, { cookie: A.cookie });
        assert.equal(userHistory.status, 200);
        assert.doesNotMatch(userHistory.text, /password|token/i);
        evidence.apiOwnerPostHistory = { request: `GET /api/audit/posts/${postId} (as post owner)`, status: res.status, body: res.json };
        evidence.apiOwnUserHistory = { request: `GET /api/audit/users/${A.id} (as that user)`, status: userHistory.status, body: userHistory.json };
    });

    test("user B cannot read user A's history (users, posts, comments); C cannot read A–B chat; A and B can", async () => {
        const denied = {};
        for (const url of [`/api/audit/users/${A.id}`, `/api/audit/posts/${postId}`, `/api/audit/comments/${commentId}`]) {
            const res = await ctx.api("GET", url, { cookie: B.cookie });
            assert.equal(res.status, 403, url);
            assert.equal(errorCode(res), "FORBIDDEN");
            assert.equal(res.json.data, undefined, "no history leaked");
            denied[url] = { status: res.status, body: res.json };
        }
        assert.equal((await ctx.api("GET", `/api/audit/chats/${chatId}`, { cookie: A.cookie })).status, 200);
        assert.equal((await ctx.api("GET", `/api/audit/chats/${chatId}`, { cookie: B.cookie })).status, 200);
        assert.equal((await ctx.api("GET", `/api/audit/chats/${chatId}`, { cookie: C.cookie })).status, 403);
        // A record that does not exist looks exactly like one that is not yours.
        assert.equal((await ctx.api("GET", "/api/audit/posts/2147483647", { cookie: A.cookie })).status, 403);
        evidence.userBDeniedUserA = denied;
    });

    test("table whitelist, key validation and authentication", async () => {
        const cases = [
            [`/api/audit/sessions/1`, 400],
            [`/api/audit/audit_logs/1`, 400],
            [`/api/audit/${encodeURIComponent("users; DROP TABLE users")}/1`, 400],
            [`/api/audit/users/${encodeURIComponent("1 OR 1=1")}`, 400],
            [`/api/audit/post_likes/${postId}`, 400],
            [`/api/audit/users/0`, 400]
        ];
        for (const [url, status] of cases) {
            const res = await ctx.api("GET", url, { cookie: A.cookie });
            assert.equal(res.status, status, url);
            assert.equal(errorCode(res), "VALIDATION_ERROR");
        }
        const anon = await ctx.api("GET", `/api/audit/users/${A.id}`);
        assert.equal(anon.status, 401);
        assert.equal((await ctx.db.query("SELECT to_regclass('public.users') IS NOT NULL AS ok")).rows[0].ok, true);
    });

    test("no API response in this file leaked a password hash, token or token hash", () => {
        const leaks = ctx.findLeaks();
        assert.deepEqual(leaks.map((l) => `${l.method} ${l.url}`), []);
        evidence.apiResponsesCheckedForSecrets = { leaks: leaks.length };
    });
});

describe("6. Post title, description, category and comment edits: owner only", () => {
    let post2Id, commentByB, replyByA;

    before(async () => {
        const post = await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Owner post", body: "Owner description" } });
        post2Id = post.json.data.post.id;
        // B comments on A's post; A replies to B's comment.
        const c = await ctx.api("POST", `/api/posts/${post2Id}/comments`, { cookie: B.cookie, body: { body: "B's first words" } });
        commentByB = c.json.data.comment.id;
        const r = await ctx.api("POST", `/api/comments/${commentByB}/replies`, { cookie: A.cookie, body: { body: "A's reply v1" } });
        replyByA = r.json.data.comment.id;
        touched.push(["posts", post2Id], ["comments", commentByB], ["comments", replyByA]);
    });

    test("category-only edit records only {category}; description-only edit records only {body}; actor = post owner", async () => {
        let res = await ctx.api("PUT", `/api/posts/${post2Id}`, {
            cookie: A.cookie, body: { title: "Owner post", body: "Owner description", category: "Technology" }
        });
        assert.equal(res.status, 200, res.text);
        let entry = last(await auditRows("posts", post2Id));
        assert.deepEqual([entry.old_value, entry.new_value, entry.changed_by], [{ category: "General" }, { category: "Technology" }, A.id]);
        evidence.categoryOnlyEdit = entry;

        res = await ctx.api("PUT", `/api/posts/${post2Id}`, { cookie: A.cookie, body: { title: "Owner post", body: "Better description" } });
        assert.equal(res.status, 200, res.text);
        entry = last(await auditRows("posts", post2Id));
        assert.deepEqual([entry.old_value, entry.new_value, entry.changed_by], [{ body: "Owner description", content_version: 1 }, { body: "Better description", content_version: 2 }, A.id]);
        evidence.descriptionOnlyEdit = entry;
    });

    test("a non-owner's edit of a post or comment is refused (403) and writes no audit row", async () => {
        const postBefore = await countRows("posts", post2Id);
        const commentBefore = await countRows("comments", commentByB);

        const postRes = await ctx.api("PUT", `/api/posts/${post2Id}`, {
            cookie: B.cookie, body: { title: "Hijacked", body: "Hijacked", category: "General" }
        });
        assert.equal(postRes.status, 403);
        assert.equal(errorCode(postRes), "FORBIDDEN");

        // The post owner gets no extra rights over other people's comments.
        const commentRes = await ctx.api("PUT", `/api/comments/${commentByB}`, { cookie: A.cookie, body: { body: "Edited by post owner" } });
        assert.equal(commentRes.status, 403);
        assert.equal(errorCode(commentRes), "FORBIDDEN");

        assert.equal(await countRows("posts", post2Id), postBefore);
        assert.equal(await countRows("comments", commentByB), commentBefore);
        const { rows } = await ctx.db.query("SELECT title FROM posts WHERE id = $1", [post2Id]);
        assert.equal(rows[0].title, "Owner post");
        evidence.nonOwnerEditRefused = {
            post: { status: postRes.status, body: postRes.json, auditRowsBefore: postBefore, auditRowsAfter: await countRows("posts", post2Id) },
            comment: { status: commentRes.status, body: commentRes.json, auditRowsBefore: commentBefore, auditRowsAfter: await countRows("comments", commentByB) }
        };
    });

    test("comment and reply edits are recorded with their own author as actor", async () => {
        let res = await ctx.api("PUT", `/api/comments/${commentByB}`, { cookie: B.cookie, body: { body: "B's second words" } });
        assert.equal(res.status, 200, res.text);
        let entry = last(await auditRows("comments", commentByB));
        assert.deepEqual([entry.old_value, entry.new_value, entry.changed_by], [{ body: "B's first words", content_version: 1 }, { body: "B's second words", content_version: 2 }, B.id]);

        res = await ctx.api("PUT", `/api/comments/${replyByA}`, { cookie: A.cookie, body: { body: "A's reply v2" } });
        assert.equal(res.status, 200, res.text);
        entry = last(await auditRows("comments", replyByA));
        assert.deepEqual([entry.old_value, entry.new_value, entry.changed_by], [{ body: "A's reply v1", content_version: 1 }, { body: "A's reply v2", content_version: 2 }, A.id]);
        evidence.replyEdit = entry;
    });

    test("every API-made audit row of these records has changed_by = the record's owner", async () => {
        const { rows } = await ctx.db.query(
            `SELECT a.table_name, a.record_id, a.changed_by, coalesce(p.user_id, c.user_id) AS owner_id
             FROM audit_logs a
             LEFT JOIN posts p    ON a.table_name = 'posts'    AND p.id::text = a.record_id
             LEFT JOIN comments c ON a.table_name = 'comments' AND c.id::text = a.record_id
             WHERE (a.table_name, a.record_id) IN (('posts', $1), ('comments', $2), ('comments', $3))`,
            [String(post2Id), String(commentByB), String(replyByA)]
        );
        assert.equal(rows.length, 4, "2 post edits + 1 comment edit + 1 reply edit");
        for (const row of rows) assert.equal(row.changed_by, row.owner_id, `${row.table_name} ${row.record_id}`);
        evidence.actorIsAlwaysOwner = rows;
    });

    test("the comment's author can read its history; the post owner and others cannot", async () => {
        const own = await ctx.api("GET", `/api/audit/comments/${commentByB}`, { cookie: B.cookie });
        assert.equal(own.status, 200, own.text);
        assert.equal(own.json.data.length, 1);
        assert.deepEqual(own.json.data[0].new_value, { body: "B's second words", content_version: 2 });

        assert.equal((await ctx.api("GET", `/api/audit/comments/${commentByB}`, { cookie: A.cookie })).status, 403, "post owner");
        assert.equal((await ctx.api("GET", `/api/audit/comments/${commentByB}`, { cookie: C.cookie })).status, 403, "stranger");
        assert.equal((await ctx.api("GET", `/api/audit/comments/${replyByA}`, { cookie: A.cookie })).status, 200, "reply author");
        assert.equal((await ctx.api("GET", `/api/audit/posts/${post2Id}`, { cookie: B.cookie })).status, 403, "commenter on post history");
        evidence.apiCommentHistoryAsAuthor = { request: `GET /api/audit/comments/${commentByB} (as comment author)`, status: own.status, body: own.json };
    });

    test("no API response in this file (including this section) leaked a password hash, token or token hash", () => {
        assert.deepEqual(ctx.findLeaks().map((l) => `${l.method} ${l.url}`), []);
    });
});
