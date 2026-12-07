/**
 * Assignment 5: admin review queue and decisions, and private posts.
 * Moderation uses the mocked OpenAI client (tests/fakeModeration.js).
 *
 * A, B = ordinary users. ADMIN, ADMIN2 = admins (promoted with SQL, the way
 * npm run seed:admin does it).
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, keysOf } = require("./helpers");

const CLEAN = "The garden meetup starts at 5 PM.";
const INSULT = "You're worthless. Everyone should mock you.";
const THREAT = "If you come to the game, I'll hit you.";

let ctx, A, B, ADMIN, ADMIN2;

const createPost = (user, title, body, visibility) =>
    ctx.api("POST", "/api/posts", { cookie: user.cookie, body: { title, body, ...(visibility ? { visibility } : {}) } });
const queue = (user, query = "") => ctx.api("GET", `/api/admin/moderation/queue${query}`, { cookie: user.cookie });
const decide = (user, type, id, body) =>
    ctx.api("POST", `/api/admin/moderation/${type}/${id}/decision`, { cookie: user.cookie, body });
const feedIds = async (user) => (await ctx.api("GET", "/api/posts?limit=100", { cookie: user.cookie })).json.data.map((p) => p.id);
const lastAudit = async (table, id) => (await ctx.db.query(
    "SELECT old_value, new_value, changed_by FROM audit_logs WHERE table_name = $1 AND record_id = $2 ORDER BY id DESC LIMIT 1",
    [table, String(id)]
)).rows[0];
const decisionsFor = async (type, id) => (await ctx.db.query(
    "SELECT decision, reason, reviewed_by FROM moderation_decisions WHERE content_type = $1 AND content_id = $2 ORDER BY id",
    [type, id]
)).rows;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("rev-a");
    B = await ctx.createUser("rev-b");
    ADMIN = await ctx.createUser("rev-admin");
    ADMIN2 = await ctx.createUser("rev-admin2");
    await ctx.db.query("UPDATE users SET role = 'admin' WHERE id = ANY($1::int[])", [[ADMIN.id, ADMIN2.id]]);
});

after(async () => {
    const leaks = ctx.findLeaks();
    await ctx.teardown();
    assert.equal(leaks.length, 0, "no password or session material in any response");
});

describe("1. Access control on every admin endpoint", () => {
    const endpoints = [
        ["GET", "/api/admin/moderation/queue", undefined],
        ["GET", "/api/admin/moderation/queue?type=nonsense", undefined],
        ["POST", "/api/admin/moderation/post/1/decision", { decision: "approved" }],
        ["POST", "/api/admin/moderation/comment/1/decision", { decision: "rejected", reason: "x" }],
        ["POST", "/api/admin/moderation/video/abc/decision", {}]
    ];

    test("unauthenticated -> 401", async () => {
        for (const [method, url, body] of endpoints) {
            const res = await ctx.api(method, url, { body });
            assert.equal(res.status, 401, `${method} ${url}`);
        }
    });

    test("ordinary user -> 403 ADMIN_REQUIRED, before any validation", async () => {
        for (const [method, url, body] of endpoints) {
            const res = await ctx.api(method, url, { cookie: A.cookie, body });
            assert.equal(res.status, 403, `${method} ${url}`);
            assert.equal(errorCode(res), "ADMIN_REQUIRED");
        }
    });

    test("registration cannot create an admin", async () => {
        const email = `nivibox.test.wannabe.${Date.now()}@example.com`;
        const reg = await ctx.api("POST", "/api/auth/register", {
            body: { name: "Wannabe", email, password: "Correct-Horse-9", role: "admin", isAdmin: true }
        });
        assert.equal(reg.status, 201);
        assert.equal(reg.json.data.user.role, "user");
        const cookie = reg.sessionCookie.split(";")[0];
        assert.equal((await ctx.api("GET", "/api/admin/moderation/queue", { cookie })).status, 403);
        await ctx.db.query("DELETE FROM users WHERE id = $1 AND email LIKE 'nivibox.test.%'", [reg.json.data.user.id]);
    });

    test("a demoted admin loses access on the next request", async () => {
        await ctx.db.query("UPDATE users SET role = 'user' WHERE id = $1", [ADMIN2.id]);
        assert.equal((await queue(ADMIN2)).status, 403);
        await ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [ADMIN2.id]);
        assert.equal((await queue(ADMIN2)).status, 200);
    });
});

describe("2. Queue", () => {
    let flaggedPost, privatePost, flaggedComment, cleanPost;

    before(async () => {
        flaggedPost = (await createPost(A, "Queue insult", INSULT)).json.data.post;
        privatePost = (await createPost(A, "Queue private threat", THREAT, "private")).json.data.post;
        cleanPost = (await createPost(A, "Queue clean", CLEAN)).json.data.post;
        flaggedComment = (await ctx.api("POST", `/api/posts/${cleanPost.id}/comments`, { cookie: B.cookie, body: { body: THREAT } })).json.data.comment;
    });

    test("lists pending posts and comments, oldest first, with author id + name only and the AI result", async () => {
        const res = await queue(ADMIN, "?limit=100");
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        const items = res.json.data;

        const times = items.map((i) => Date.parse(i.createdAt));
        assert.ok(times.every((t, i) => i === 0 || times[i - 1] <= t), "oldest first");
        assert.ok(items.every((i) => i.type === "post" || i.type === "comment"));

        const mine = items.filter((i) => [flaggedPost.id, privatePost.id].includes(i.id) && i.type === "post");
        assert.equal(mine.length, 2);
        assert.equal(items.some((i) => i.type === "post" && i.id === cleanPost.id), false, "published content is not queued");

        const post = items.find((i) => i.type === "post" && i.id === flaggedPost.id);
        assert.deepEqual(keysOf(post), ["author", "content", "contentHash", "createdAt", "id", "isPrivate", "latestCheck", "moderationReason", "type"]);
        assert.deepEqual(post.author, { id: A.id, name: A.name });
        assert.deepEqual(post.content, { title: "Queue insult", body: INSULT, category: "General", visibility: "public" });
        assert.equal(post.isPrivate, false);
        assert.equal(post.latestCheck.status, "flagged");
        assert.deepEqual(post.latestCheck.flaggedCategories, ["harassment"]);
        assert.equal(post.latestCheck.topScores[0].category, "harassment");
        assert.equal(post.latestCheck.model, "omni-moderation-latest");
        assert.match(post.contentHash, /^[0-9a-f]{64}$/);

        const comment = items.find((i) => i.type === "comment" && i.id === flaggedComment.id);
        assert.deepEqual(comment.author, { id: B.id, name: B.name });
        assert.equal(comment.content.body, THREAT);
        assert.deepEqual(comment.content.post, { id: cleanPost.id, title: "Queue clean", visibility: "public" });
        assert.deepEqual(comment.latestCheck.flaggedCategories, ["harassment/threatening", "violence"]);

        // Never an email, password hash or any other private user field.
        for (const user of [A, B]) assert.equal(res.text.includes(user.email), false);
        assert.doesNotMatch(res.text, /password|"email"/i);
    });

    test("private posts are shown to admins only here, marked as private", async () => {
        const item = (await queue(ADMIN, "?limit=100")).json.data.find((i) => i.type === "post" && i.id === privatePost.id);
        assert.equal(item.isPrivate, true);
        assert.equal(item.content.visibility, "private");
        assert.equal(item.content.body, THREAT);

        // Outside the review context the admin is an ordinary viewer.
        assert.equal((await ctx.api("GET", `/api/posts/${privatePost.id}`, { cookie: ADMIN.cookie })).status, 404);
        assert.equal((await feedIds(ADMIN)).includes(privatePost.id), false);
    });

    test("?type filters, pagination works, invalid type is 400 for an admin", async () => {
        const comments = (await queue(ADMIN, "?type=comment&limit=100")).json.data;
        assert.ok(comments.length > 0 && comments.every((i) => i.type === "comment"));

        const page = await queue(ADMIN, "?limit=1&offset=0");
        assert.equal(page.json.data.length, 1);
        assert.deepEqual(keysOf(page.json.meta), ["limit", "offset", "total"]);
        assert.ok(page.json.meta.total >= 3);

        assert.equal((await queue(ADMIN, "?type=video")).status, 400);
        assert.equal((await queue(ADMIN, "?limit=0")).status, 400);
    });
});

describe("3. Decisions", () => {
    test("approve: published, visible to others, author sees the status; audited with the admin as actor", async () => {
        const post = (await createPost(A, "To approve", INSULT)).json.data.post;
        assert.equal((await ctx.api("GET", `/api/posts/${post.id}`, { cookie: B.cookie })).status, 404);

        const res = await decide(ADMIN, "post", post.id, { decision: "approved" });
        assert.equal(res.status, 200);
        const d = res.json.data.decision;
        assert.deepEqual({ type: d.type, id: d.id, decision: d.decision, status: d.status, reason: d.reason, reviewedBy: d.reviewedBy },
            { type: "post", id: post.id, decision: "approved", status: "published", reason: null, reviewedBy: { id: ADMIN.id, name: ADMIN.name } });

        assert.equal((await ctx.api("GET", `/api/posts/${post.id}`, { cookie: B.cookie })).status, 200);
        assert.ok((await feedIds(B)).includes(post.id));
        const own = (await ctx.api("GET", `/api/posts/${post.id}`, { cookie: A.cookie })).json.data.post;
        assert.equal(own.moderationStatus, "published");
        assert.equal(own.moderationReason, null);

        const entry = await lastAudit("posts", post.id);
        assert.equal(entry.changed_by, ADMIN.id);
        assert.equal(entry.old_value.moderation_status, "pending_review");
        assert.equal(entry.new_value.moderation_status, "published");
        assert.equal(entry.new_value.reviewed_by, ADMIN.id);
        assert.ok(entry.new_value.reviewed_at);
        assert.ok("moderation_reason" in entry.new_value, "the automated reason is cleared");

        assert.deepEqual(await decisionsFor("post", post.id), [{ decision: "approved", reason: null, reviewed_by: ADMIN.id }]);
    });

    test("reject: needs a reason (max 1000), stays hidden, author sees status and reason; audited", async () => {
        const res0 = await ctx.api("POST", `/api/posts/${(await createPost(B, "Host", CLEAN)).json.data.post.id}/comments`,
            { cookie: A.cookie, body: { body: THREAT } });
        const comment = res0.json.data.comment;

        const noReason = await decide(ADMIN, "comment", comment.id, { decision: "rejected" });
        assert.equal(noReason.status, 400);
        const blank = await decide(ADMIN, "comment", comment.id, { decision: "rejected", reason: "   " });
        assert.equal(blank.status, 400);
        const tooLong = await decide(ADMIN, "comment", comment.id, { decision: "rejected", reason: "x".repeat(1001) });
        assert.equal(tooLong.status, 400);
        const badDecision = await decide(ADMIN, "comment", comment.id, { decision: "maybe", reason: "x" });
        assert.equal(badDecision.status, 400);
        assert.deepEqual(await decisionsFor("comment", comment.id), [], "failed attempts change nothing");

        const res = await decide(ADMIN, "comment", comment.id, { decision: "rejected", reason: "Threatening language" });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.decision.status, "rejected");

        const asOwner = (await ctx.api("GET", `/api/posts/${comment.postId}/comments`, { cookie: B.cookie })).json.data;
        assert.equal(asOwner.some((c) => c.id === comment.id), false, "hidden from others");
        const asAuthor = (await ctx.api("GET", `/api/posts/${comment.postId}/comments`, { cookie: A.cookie })).json.data
            .find((c) => c.id === comment.id);
        assert.equal(asAuthor.moderationStatus, "rejected");
        assert.equal(asAuthor.moderationReason, "Threatening language");

        const entry = await lastAudit("comments", comment.id);
        assert.equal(entry.changed_by, ADMIN.id);
        assert.deepEqual([entry.old_value.moderation_status, entry.new_value.moderation_status], ["pending_review", "rejected"]);
        assert.equal(entry.new_value.moderation_reason, "Threatening language");
        assert.deepEqual(await decisionsFor("comment", comment.id),
            [{ decision: "rejected", reason: "Threatening language", reviewed_by: ADMIN.id }]);

        // A rejected item edited into clean text needs an admin again...
        const edited = await ctx.api("PUT", `/api/comments/${comment.id}`, { cookie: A.cookie, body: { body: CLEAN } });
        assert.equal(edited.json.data.comment.moderationStatus, "pending_review");
        assert.equal(edited.json.data.moderation.outcome, "awaiting_admin");
        // ...and once an admin approves it, later clean edits publish directly.
        assert.equal((await decide(ADMIN, "comment", comment.id, { decision: "approved" })).status, 200);
        const later = await ctx.api("PUT", `/api/comments/${comment.id}`, { cookie: A.cookie, body: { body: "See you there!" } });
        assert.equal(later.json.data.comment.moderationStatus, "published");
    });

    test("a second decision on the same item returns 409 ALREADY_REVIEWED", async () => {
        const post = (await createPost(A, "Twice", INSULT)).json.data.post;
        assert.equal((await decide(ADMIN, "post", post.id, { decision: "rejected", reason: "Harassment" })).status, 200);

        const again = await decide(ADMIN2, "post", post.id, { decision: "approved" });
        assert.equal(again.status, 409);
        assert.equal(errorCode(again), "ALREADY_REVIEWED");
        assert.match(again.json.error.message, /already reviewed/);
        assert.equal((await decisionsFor("post", post.id)).length, 1);
    });

    test("concurrent decisions by two admins: exactly one winner", async () => {
        for (let round = 0; round < 3; round += 1) {
            const post = (await createPost(A, `Race ${round}`, THREAT)).json.data.post;

            // Hold the row lock so both requests reach their UPDATE and wait on it together.
            const blocker = await ctx.db.connect();
            try {
                await blocker.query("BEGIN");
                await blocker.query("SELECT id FROM posts WHERE id = $1 FOR UPDATE", [post.id]);

                const p1 = decide(ADMIN, "post", post.id, { decision: "approved" });
                const p2 = decide(ADMIN2, "post", post.id, { decision: "rejected", reason: "Threat" });

                // Wait until both are blocked on the lock (deterministic overlap).
                let waiting = 0;
                for (let i = 0; i < 150 && waiting < 2; i += 1) {
                    ({ rows: [{ n: waiting }] } = await ctx.db.query(
                        `SELECT count(*)::int AS n FROM pg_stat_activity
                         WHERE wait_event_type = 'Lock' AND query LIKE '%UPDATE posts p%SET moderation_status%'`));
                    if (waiting < 2) await new Promise((r) => setTimeout(r, 20));
                }
                assert.equal(waiting, 2, "both decisions were waiting on the same row at the same time");
                await blocker.query("COMMIT");

                const results = await Promise.all([p1, p2]);
                const statuses = results.map((r) => r.status).sort();
                assert.deepEqual(statuses, [200, 409], `round ${round}`);
                const loser = results.find((r) => r.status === 409);
                assert.equal(errorCode(loser), "ALREADY_REVIEWED");

                const winner = results.find((r) => r.status === 200).json.data.decision;
                const decisions = await decisionsFor("post", post.id);
                assert.equal(decisions.length, 1, "exactly one decision row");
                assert.equal(decisions[0].decision, winner.decision);
                const { rows: [row] } = await ctx.db.query("SELECT moderation_status, reviewed_by FROM posts WHERE id = $1", [post.id]);
                assert.equal(row.moderation_status, winner.status);
                assert.equal(row.reviewed_by, winner.reviewedBy.id);
            } finally {
                blocker.release();
            }
        }
    });

    test("a stale review (author edited since) returns 409 CONTENT_CHANGED", async () => {
        const post = (await createPost(A, "Moving target", INSULT)).json.data.post;
        const item = (await queue(ADMIN, "?type=post&limit=100")).json.data.find((i) => i.id === post.id);

        await ctx.api("PUT", `/api/posts/${post.id}`, { cookie: A.cookie, body: { title: "Moving target", body: THREAT } });

        const res = await decide(ADMIN, "post", post.id, { decision: "approved", contentHash: item.contentHash });
        assert.equal(res.status, 409);
        assert.equal(errorCode(res), "CONTENT_CHANGED");

        const fresh = (await queue(ADMIN, "?type=post&limit=100")).json.data.find((i) => i.id === post.id);
        assert.equal((await decide(ADMIN, "post", post.id, { decision: "approved", contentHash: fresh.contentHash })).status, 200);
    });

    test("admins cannot review their own content; unknown ids are 404; bad type is 400", async () => {
        const own = (await createPost(ADMIN, "Mine", INSULT)).json.data.post;
        const res = await decide(ADMIN, "post", own.id, { decision: "approved" });
        assert.equal(res.status, 403);
        assert.equal(errorCode(res), "CANNOT_REVIEW_OWN_CONTENT");
        assert.equal((await decide(ADMIN2, "post", own.id, { decision: "approved" })).status, 200);

        assert.equal((await decide(ADMIN, "post", 2147483000, { decision: "approved" })).status, 404);
        assert.equal((await decide(ADMIN, "video", 1, { decision: "approved" })).status, 400);
        assert.equal((await decide(ADMIN, "post", 0, { decision: "approved" })).status, 400);
    });

    test("the reviewer comes from the session, never the body", async () => {
        const post = (await createPost(A, "Spoof", INSULT)).json.data.post;
        await decide(ADMIN, "post", post.id, { decision: "approved", reviewedBy: B.id, reviewed_by: B.id });
        const { rows: [row] } = await ctx.db.query("SELECT reviewed_by FROM posts WHERE id = $1", [post.id]);
        assert.equal(row.reviewed_by, ADMIN.id);
    });
});

describe("4. Private posts", () => {
    test("an approved private post is not exposed in the normal feed, profile, detail or share", async () => {
        const post = (await createPost(A, "Diary", INSULT, "private")).json.data.post;
        assert.equal(post.visibility, "private");
        assert.equal((await decide(ADMIN, "post", post.id, { decision: "approved" })).status, 200);

        for (const viewer of [B, ADMIN]) {
            assert.equal((await feedIds(viewer)).includes(post.id), false, "not in the feed");
            assert.equal((await ctx.api("GET", `/api/posts/${post.id}`, { cookie: viewer.cookie })).status, 404);
            const profile = (await ctx.api("GET", `/api/users/${A.id}/posts?limit=100`, { cookie: viewer.cookie })).json.data;
            assert.equal(profile.some((p) => p.id === post.id), false);
            assert.equal((await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: viewer.cookie })).status, 404);
        }

        // The author sees it everywhere, published and private.
        const own = (await ctx.api("GET", `/api/posts/${post.id}`, { cookie: A.cookie })).json.data.post;
        assert.deepEqual([own.moderationStatus, own.visibility], ["published", "private"]);
        assert.ok((await feedIds(A)).includes(post.id));

        const share = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: A.cookie, body: { userId: B.id } });
        assert.equal(share.status, 403);
        assert.equal(errorCode(share), "SHARE_NOT_ALLOWED");

        // Profile postCount follows the same rule.
        const countAsB = (await ctx.api("GET", `/api/users/${A.id}`, { cookie: B.cookie })).json.data.user.postCount;
        const { rows: [{ n }] } = await ctx.db.query(
            "SELECT count(*)::int AS n FROM posts WHERE user_id = $1 AND moderation_status = 'published' AND visibility = 'public'", [A.id]);
        assert.equal(countAsB, n);
    });

    test("visibility can be switched on edit without re-moderation; invalid values are 400", async () => {
        const post = (await createPost(A, "Toggle", CLEAN)).json.data.post;
        assert.equal(post.visibility, "public");
        assert.ok((await feedIds(B)).includes(post.id));

        const toPrivate = await ctx.api("PUT", `/api/posts/${post.id}`, {
            cookie: A.cookie, body: { title: "Toggle", body: CLEAN, visibility: "private" }
        });
        assert.equal(toPrivate.json.data.post.visibility, "private");
        assert.equal(toPrivate.json.data.moderation.outcome, "unchanged");
        assert.equal((await feedIds(B)).includes(post.id), false);

        const entry = await lastAudit("posts", post.id);
        assert.deepEqual([entry.old_value, entry.new_value, entry.changed_by], [{ visibility: "public" }, { visibility: "private" }, A.id]);

        const bad = await createPost(A, "Bad", CLEAN, "friends");
        assert.equal(bad.status, 400);
    });
});
