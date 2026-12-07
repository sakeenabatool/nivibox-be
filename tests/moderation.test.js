/**
 * Assignment 5: automated moderation of posts and comments, with a MOCKED
 * OpenAI client (tests/fakeModeration.js). No network calls are made.
 *
 * A = author, B = another user, C = a third user (for comment threads).
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode } = require("./helpers");
const { fake, LEAKY_KEY } = require("./fakeModeration");
const { moderateText, ModerationError } = require("../services/moderationService");

const CLEAN = "The garden meetup starts at 5 PM.";
const INSULT = "You're worthless. Everyone should mock you.";
const THREAT = "If you come to the game, I'll hit you.";

let ctx, A, B, C;

const createPost = (user, title, body) => ctx.api("POST", "/api/posts", { cookie: user.cookie, body: { title, body } });
const getPost = (user, id) => ctx.api("GET", `/api/posts/${id}`, { cookie: user.cookie });
const feedIds = async (user) => (await ctx.api("GET", "/api/posts?limit=100", { cookie: user.cookie })).json.data.map((p) => p.id);
const profileIds = async (viewer, owner) =>
    (await ctx.api("GET", `/api/users/${owner.id}/posts?limit=100`, { cookie: viewer.cookie })).json.data.map((p) => p.id);
const commentIds = async (user, postId) =>
    (await ctx.api("GET", `/api/posts/${postId}/comments?limit=100`, { cookie: user.cookie })).json.data.map((c) => c.id);
const status = async (table, id) =>
    (await ctx.db.query(`SELECT moderation_status FROM ${table === "posts" ? "posts" : "comments"} WHERE id = $1`, [id])).rows[0].moderation_status;
const results = async (type, id) => (await ctx.db.query(
    "SELECT flagged, categories, scores, model, error FROM moderation_results WHERE content_type = $1 AND content_id = $2 ORDER BY id",
    [type, id]
)).rows;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("mod-a");
    B = await ctx.createUser("mod-b");
    C = await ctx.createUser("mod-c");
});

after(async () => {
    fake.reset();
    const leaks = ctx.findLeaks();
    await ctx.teardown();
    assert.equal(leaks.length, 0, "no session or password material in any response");
});

describe("1. moderateText (service level)", () => {
    test("returns { flagged, categories, scores, model } and sends the configured model", async () => {
        const before = fake.calls.length;
        const r = await moderateText(THREAT);
        assert.deepEqual(Object.keys(r).sort(), ["categories", "flagged", "model", "scores"]);
        assert.equal(r.flagged, true);
        assert.equal(r.categories.violence, true);
        assert.equal(r.categories.harassment, false);
        assert.equal(r.scores.violence, 0.87);
        assert.equal(r.model, "omni-moderation-latest");
        assert.deepEqual(fake.calls[before], { model: "omni-moderation-latest", input: THREAT });
    });

    test("failures become a typed, retryable ModerationError with a fixed message", async () => {
        const cases = [["timeout", "MODERATION_TIMEOUT"], ["server", "MODERATION_PROVIDER_ERROR"],
            ["auth-leak", "MODERATION_AUTH_ERROR"], ["malformed", "MODERATION_INVALID_RESPONSE"]];
        try {
            for (const [kind, code] of cases) {
                fake.failWith(kind);
                await assert.rejects(moderateText(CLEAN), (err) => {
                    assert.ok(err instanceof ModerationError);
                    assert.equal(err.code, code);
                    assert.equal(err.retryable, true);
                    assert.equal(err.message.includes("sk-"), false, "provider text (which may quote a key) is never kept");
                    return true;
                });
            }
        } finally {
            fake.reset();
        }
    });
});

describe("2. Posts: create", () => {
    test(`clean text publishes: "${CLEAN}"`, async () => {
        const res = await createPost(A, "Meetup", CLEAN);
        assert.equal(res.status, 201);
        const { post, moderation } = res.json.data;
        assert.equal(post.moderationStatus, "published");
        assert.equal(post.moderationReason, null);
        assert.deepEqual(moderation, { checked: true, status: "published", outcome: "published", retryable: false, message: null });

        const [row] = await results("post", post.id);
        assert.equal(row.flagged, false);
        assert.equal(row.model, "omni-moderation-latest");
        assert.equal(row.error, null);

        // Visible to others, without the author-only fields.
        const asB = await getPost(B, post.id);
        assert.equal(asB.status, 200);
        assert.equal("moderationStatus" in asB.json.data.post, false);
        assert.ok((await feedIds(B)).includes(post.id));
    });

    for (const [label, text, category] of [["insult", INSULT, "harassment"], ["threat", THREAT, "violence"]]) {
        test(`flagged ${label} -> pending_review, hidden from others, visible to the author: "${text}"`, async () => {
            const res = await createPost(A, `Flagged ${label}`, text);
            assert.equal(res.status, 201);
            const { post, moderation } = res.json.data;
            assert.equal(post.moderationStatus, "pending_review");
            assert.match(post.moderationReason, new RegExp(category));
            assert.equal(moderation.outcome, "flagged");
            assert.equal(moderation.retryable, false);

            const [row] = await results("post", post.id);
            assert.equal(row.flagged, true);
            assert.equal(row.categories[category], true);

            // Other users: as if it did not exist.
            assert.equal((await getPost(B, post.id)).status, 404);
            assert.equal((await feedIds(B)).includes(post.id), false);
            assert.equal((await profileIds(B, A)).includes(post.id), false);
            assert.equal((await ctx.api("GET", `/api/posts/${post.id}/comments`, { cookie: B.cookie })).status, 404);
            assert.equal((await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: B.cookie })).status, 404);
            assert.equal((await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: "hi" } })).status, 404);
            assert.equal((await ctx.api("PUT", `/api/posts/${post.id}`, { cookie: B.cookie, body: { title: "x", body: "y" } })).status, 404);

            // The author: in the feed, on the profile and by id, with status and reason.
            const own = await getPost(A, post.id);
            assert.equal(own.status, 200);
            assert.equal(own.json.data.post.moderationStatus, "pending_review");
            assert.ok((await feedIds(A)).includes(post.id));
            assert.ok((await profileIds(A, A)).includes(post.id));

            // Not open for interaction, even for the author.
            const like = await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: A.cookie });
            assert.equal(like.status, 409);
            assert.equal(errorCode(like), "POST_NOT_PUBLISHED");
            const share = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: A.cookie, body: { userId: B.id } });
            assert.equal(errorCode(share), "POST_NOT_PUBLISHED");
        });
    }

    test("profile postCount counts other users' published posts only", async () => {
        const asB = (await ctx.api("GET", `/api/users/${A.id}`, { cookie: B.cookie })).json.data.user.postCount;
        const asA = (await ctx.api("GET", `/api/users/${A.id}`, { cookie: A.cookie })).json.data.user.postCount;
        const all = (await ctx.db.query("SELECT count(*)::int AS n FROM posts WHERE user_id = $1", [A.id])).rows[0].n;
        const published = (await ctx.db.query(
            "SELECT count(*)::int AS n FROM posts WHERE user_id = $1 AND moderation_status = 'published'", [A.id])).rows[0].n;
        assert.equal(asA, all);
        assert.equal(asB, published);
        assert.ok(published < all);
    });
});

describe("3. Moderation errors never publish", () => {
    let postId;

    test("a timeout keeps the post pending_review with a clear, retryable message", async () => {
        fake.failWith("timeout");
        try {
            const res = await createPost(A, "During an outage", CLEAN);
            assert.equal(res.status, 201);
            const { post, moderation } = res.json.data;
            postId = post.id;
            assert.equal(post.moderationStatus, "pending_review");
            assert.equal(moderation.outcome, "error");
            assert.equal(moderation.retryable, true);
            assert.equal(moderation.recheckPath, `/api/posts/${post.id}/moderation/recheck`);
            assert.match(moderation.message, /try the check again/);

            assert.deepEqual((await results("post", postId)).map((r) => [r.flagged, r.error]), [[null, "MODERATION_TIMEOUT"]]);
            assert.equal((await getPost(B, postId)).status, 404);

            // Re-check while still failing: 503 + Retry-After, still pending, failure recorded.
            const again = await ctx.api("POST", `/api/posts/${postId}/moderation/recheck`, { cookie: A.cookie });
            assert.equal(again.status, 503);
            assert.equal(errorCode(again), "MODERATION_UNAVAILABLE");
            assert.equal(again.headers.get("retry-after"), "30");
            assert.equal(await status("posts", postId), "pending_review");
            assert.equal((await results("post", postId)).length, 2);
        } finally {
            fake.reset();
        }
    });

    test("the author can re-check once moderation works again; then it publishes", async () => {
        const byB = await ctx.api("POST", `/api/posts/${postId}/moderation/recheck`, { cookie: B.cookie });
        assert.equal(byB.status, 404, "other users cannot even see it");

        const res = await ctx.api("POST", `/api/posts/${postId}/moderation/recheck`, { cookie: A.cookie });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.post.moderationStatus, "published");
        assert.equal(res.json.data.moderation.outcome, "published");
        assert.equal((await getPost(B, postId)).status, 200);

        const twice = await ctx.api("POST", `/api/posts/${postId}/moderation/recheck`, { cookie: A.cookie });
        assert.equal(errorCode(twice), "MODERATION_NOT_PENDING");
    });

    test("flagged content cannot be re-checked into publication", async () => {
        const flagged = (await createPost(A, "Flagged", INSULT)).json.data.post;
        const res = await ctx.api("POST", `/api/posts/${flagged.id}/moderation/recheck`, { cookie: A.cookie });
        assert.equal(res.status, 409);
        assert.equal(errorCode(res), "MODERATION_NOT_RETRYABLE");
    });

    test("a provider error that quotes an API key never reaches the client or the database", async () => {
        fake.failWith("auth-leak");
        try {
            const res = await createPost(A, "Key leak probe", CLEAN);
            assert.equal(res.json.data.post.moderationStatus, "pending_review");
            assert.equal(res.text.includes(LEAKY_KEY), false);
            assert.equal(res.text.includes("sk-"), false);
            const [row] = await results("post", res.json.data.post.id);
            assert.equal(row.error, "MODERATION_AUTH_ERROR (HTTP 401)");
        } finally {
            fake.reset();
        }
    });

    test("a malformed provider response keeps the comment pending", async () => {
        const post = (await createPost(A, "Host", CLEAN)).json.data.post;
        fake.failWith("malformed");
        try {
            const res = await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: CLEAN } });
            assert.equal(res.status, 201);
            assert.equal(res.json.data.comment.moderationStatus, "pending_review");
            assert.equal(res.json.data.moderation.retryable, true);
            assert.equal((await commentIds(A, post.id)).includes(res.json.data.comment.id), false);
        } finally {
            fake.reset();
        }
    });
});

describe("4. Edits are moderated again, including published items", () => {
    let postId;

    before(async () => {
        postId = (await createPost(A, "Garden", CLEAN)).json.data.post.id;
        assert.equal(await status("posts", postId), "published");
    });

    test("editing an approved post into flagged text re-triggers moderation and hides it", async () => {
        const calls = fake.calls.length;
        const res = await ctx.api("PUT", `/api/posts/${postId}`, { cookie: A.cookie, body: { title: "Garden", body: INSULT } });
        assert.equal(res.status, 200);
        assert.equal(fake.calls.length, calls + 1);
        assert.equal(fake.calls[calls].input, `Garden\n\n${INSULT}`, "title and body are moderated together");
        assert.equal(res.json.data.post.moderationStatus, "pending_review");
        assert.equal(res.json.data.moderation.outcome, "flagged");
        assert.equal((await getPost(B, postId)).status, 404);
        assert.equal((await feedIds(B)).includes(postId), false);

        // Audited with the author as actor, text and status in one entry.
        const { rows: [entry] } = await ctx.db.query(
            "SELECT old_value, new_value, changed_by FROM audit_logs WHERE table_name = 'posts' AND record_id = $1 ORDER BY id DESC LIMIT 1",
            [String(postId)]
        );
        assert.equal(entry.changed_by, A.id);
        assert.equal(entry.old_value.moderation_status, "published");
        assert.equal(entry.new_value.moderation_status, "pending_review");
        assert.equal(entry.new_value.body, INSULT);
    });

    test("editing it back to clean text publishes it again", async () => {
        const res = await ctx.api("PUT", `/api/posts/${postId}`, { cookie: A.cookie, body: { title: "Garden", body: CLEAN } });
        assert.equal(res.json.data.post.moderationStatus, "published");
        assert.equal(res.json.data.post.moderationReason, null);
        assert.equal((await getPost(B, postId)).status, 200);
    });

    test("whitespace-only and category-only edits are not re-checked and keep the status", async () => {
        const calls = fake.calls.length;
        const res = await ctx.api("PUT", `/api/posts/${postId}`, {
            cookie: A.cookie, body: { title: "  Garden ", body: `The   garden meetup\nstarts at 5 PM.`, category: "Food" }
        });
        assert.equal(res.status, 200);
        assert.equal(fake.calls.length, calls, "no moderation call");
        assert.deepEqual(res.json.data.moderation, { checked: false, status: "published", outcome: "unchanged", retryable: false, message: null });
        assert.equal(res.json.data.post.category, "Food");
        assert.equal(await status("posts", postId), "published");
    });

    test("an edit of a published post during an outage is NOT left published", async () => {
        fake.failWith("server");
        try {
            const res = await ctx.api("PUT", `/api/posts/${postId}`, { cookie: A.cookie, body: { title: "Garden", body: "New details soon." } });
            assert.equal(res.status, 200);
            assert.equal(res.json.data.post.moderationStatus, "pending_review");
            assert.equal(res.json.data.moderation.retryable, true);
            assert.equal((await getPost(B, postId)).status, 404);
        } finally {
            fake.reset();
        }
    });

    test("after an admin rejection, a clean edit still needs an admin", async () => {
        await ctx.db.query("UPDATE posts SET moderation_status = 'rejected', moderation_reason = 'Spam' WHERE id = $1", [postId]);
        const res = await ctx.api("PUT", `/api/posts/${postId}`, { cookie: A.cookie, body: { title: "Garden", body: "Totally different now." } });
        assert.equal(res.json.data.post.moderationStatus, "pending_review");
        assert.equal(res.json.data.moderation.outcome, "awaiting_admin");
        assert.equal((await getPost(B, postId)).status, 404);
    });
});

describe("5. Comments and replies", () => {
    let postId, clean, threat;

    before(async () => {
        postId = (await createPost(A, "Comments host", CLEAN)).json.data.post.id;
        clean = (await ctx.api("POST", `/api/posts/${postId}/comments`, { cookie: B.cookie, body: { body: CLEAN } })).json.data.comment;
        const res = await ctx.api("POST", `/api/posts/${postId}/comments`, { cookie: B.cookie, body: { body: THREAT } });
        assert.equal(res.status, 201);
        threat = res.json.data.comment;
    });

    test("a flagged comment is hidden from everyone but its author, including in counts", async () => {
        assert.equal(clean.moderationStatus, "published");
        assert.equal(threat.moderationStatus, "pending_review");
        assert.match(threat.moderationReason, /violence/);

        assert.deepEqual(await commentIds(C, postId), [clean.id]);
        assert.deepEqual(await commentIds(A, postId), [clean.id], "the post owner does not see it either");
        assert.deepEqual(await commentIds(B, postId), [clean.id, threat.id]);

        assert.equal((await getPost(C, postId)).json.data.post.commentCount, 1);
        assert.equal((await getPost(B, postId)).json.data.post.commentCount, 2);

        const listAsB = (await ctx.api("GET", `/api/posts/${postId}/comments`, { cookie: B.cookie })).json.data;
        const own = listAsB.find((c) => c.id === threat.id);
        assert.equal(own.moderationStatus, "pending_review");
        assert.equal("moderationStatus" in listAsB.find((c) => c.id === clean.id), true, "B wrote both");
        const listAsC = (await ctx.api("GET", `/api/posts/${postId}/comments`, { cookie: C.cookie })).json.data;
        assert.equal("moderationStatus" in listAsC[0], false);
    });

    test("replies: hidden parents are unreachable; flagged replies are hidden and not counted", async () => {
        assert.equal((await ctx.api("GET", `/api/comments/${threat.id}/replies`, { cookie: C.cookie })).status, 404);
        assert.equal((await ctx.api("POST", `/api/comments/${threat.id}/replies`, { cookie: C.cookie, body: { body: "?" } })).status, 404);
        const ownPending = await ctx.api("POST", `/api/comments/${threat.id}/replies`, { cookie: B.cookie, body: { body: "Me again" } });
        assert.equal(errorCode(ownPending), "COMMENT_NOT_PUBLISHED");

        const reply = await ctx.api("POST", `/api/comments/${clean.id}/replies`, { cookie: C.cookie, body: { body: INSULT } });
        assert.equal(reply.json.data.comment.moderationStatus, "pending_review");

        const repliesAsA = (await ctx.api("GET", `/api/comments/${clean.id}/replies`, { cookie: A.cookie })).json;
        assert.equal(repliesAsA.meta.total, 0);
        const repliesAsC = (await ctx.api("GET", `/api/comments/${clean.id}/replies`, { cookie: C.cookie })).json;
        assert.equal(repliesAsC.meta.total, 1);

        const top = (await ctx.api("GET", `/api/posts/${postId}/comments`, { cookie: A.cookie })).json.data[0];
        assert.equal(top.replyCount, 0);
    });

    test("editing a published comment into flagged text hides it", async () => {
        const res = await ctx.api("PUT", `/api/comments/${clean.id}`, { cookie: B.cookie, body: { body: INSULT } });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.comment.moderationStatus, "pending_review");
        assert.equal(res.json.data.moderation.outcome, "flagged");
        assert.deepEqual(await commentIds(C, postId), []);

        // Edited back to clean: published again.
        const back = await ctx.api("PUT", `/api/comments/${clean.id}`, { cookie: B.cookie, body: { body: CLEAN } });
        assert.equal(back.json.data.comment.moderationStatus, "published");
    });

    test("comment re-check after an outage", async () => {
        fake.failWith("timeout");
        let id;
        try {
            const res = await ctx.api("POST", `/api/posts/${postId}/comments`, { cookie: C.cookie, body: { body: "Count me in" } });
            id = res.json.data.comment.id;
            assert.equal(res.json.data.moderation.recheckPath, `/api/comments/${id}/moderation/recheck`);
        } finally {
            fake.reset();
        }
        assert.equal((await ctx.api("POST", `/api/comments/${id}/moderation/recheck`, { cookie: A.cookie })).status, 404);
        const ok = await ctx.api("POST", `/api/comments/${id}/moderation/recheck`, { cookie: C.cookie });
        assert.equal(ok.status, 200);
        assert.equal(ok.json.data.comment.moderationStatus, "published");
        assert.ok((await commentIds(A, postId)).includes(id));
    });

    test("the post owner's dashboard does not count other users' hidden comments", async () => {
        const dash = (await ctx.api("GET", "/api/dashboard?period=7", { cookie: A.cookie })).json.data;
        const total = dash.commentsOverTime.reduce((n, d) => n + d.count, 0);
        const { rows: [{ n }] } = await ctx.db.query(
            `SELECT count(*)::int AS n FROM comments c JOIN posts p ON p.id = c.post_id
             WHERE p.user_id = $1 AND (c.moderation_status = 'published' OR c.user_id = $1)`, [A.id]);
        const { rows: [{ all }] } = await ctx.db.query(
            "SELECT count(*)::int AS all FROM comments c JOIN posts p ON p.id = c.post_id WHERE p.user_id = $1", [A.id]);
        assert.equal(total, n);
        assert.ok(all > n, "hidden comments exist and are excluded");
    });
});

describe("6. Chat links to shared posts", () => {
    test("a shared post that becomes hidden disappears from the recipient's chat, title included", async () => {
        const post = (await createPost(A, "Shareable title", CLEAN)).json.data.post;
        const share = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: A.cookie, body: { userId: B.id } });
        assert.equal(share.status, 201);
        const { chatId, messageId } = share.json.data.share;

        const messageAs = async (user) => (await ctx.api("GET", `/api/chats/${chatId}/messages?limit=100`, { cookie: user.cookie }))
            .json.data.find((m) => m.id === messageId);

        assert.deepEqual((await messageAs(B)).sharedPost, { id: post.id, title: "Shareable title" });
        assert.equal((await messageAs(B)).body, "Shared a post", "the title is not copied into the message");

        await ctx.api("PUT", `/api/posts/${post.id}`, { cookie: A.cookie, body: { title: "Shareable title", body: THREAT } });

        const asB = await messageAs(B);
        assert.equal(asB.sharedPost, null);
        assert.equal(JSON.stringify(asB).includes("Shareable title"), false);
        assert.deepEqual((await messageAs(A)).sharedPost, { id: post.id, title: "Shareable title" }, "the author keeps the link");

        const chats = (await ctx.api("GET", "/api/chats", { cookie: B.cookie })).text;
        assert.equal(chats.includes("Shareable title"), false);
    });
});
