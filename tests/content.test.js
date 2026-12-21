const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, keysOf, PUBLIC_USER_KEYS, SAMPLE } = require("./helpers");

let ctx, A, B;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("content-a");
    B = await ctx.createUser("content-b");
});
after(async () => { await ctx.teardown(); });

const POST_KEYS = ["author", "body", "category", "commentCount", "createdAt", "id", "likeCount", "likedByMe", "mentions", "shareCount", "title"];
const COMMENT_KEYS = ["aiGenerated", "author", "body", "createdAt", "id", "mentions", "parentCommentId", "postId", "replyCount"];
// The author's own posts and comments also carry their moderation status and reason.
const OWN_POST_KEYS = [...POST_KEYS, "gptConsent", "moderationReason", "moderationStatus", "summary", "summaryGeneratedAt", "summaryOutdated", "summaryStatus", "visibility"].sort();
const OWN_COMMENT_KEYS = [...COMMENT_KEYS, "moderationReason", "moderationStatus"].sort();

describe("Users", () => {
    test("list excludes the caller, shows only public fields, supports search and pagination", async () => {
        const res = await ctx.api("GET", "/api/users?limit=100", { cookie: A.cookie });
        assert.equal(res.status, 200);
        assert.ok(res.json.data.every((u) => JSON.stringify(keysOf(u)) === JSON.stringify(PUBLIC_USER_KEYS)));
        assert.ok(!res.json.data.some((u) => u.id === A.id));
        assert.ok(res.json.data.some((u) => u.id === B.id));
        assert.deepEqual(keysOf(res.json.meta), ["limit", "offset", "total"]);

        const search = await ctx.api("GET", `/api/users?search=${encodeURIComponent(B.name.toUpperCase())}`, { cookie: A.cookie });
        assert.deepEqual(search.json.data.map((u) => u.id), [B.id]);

        const wildcard = await ctx.api("GET", "/api/users?search=%25", { cookie: A.cookie });
        assert.ok(wildcard.json.data.every((u) => u.name.includes("%")), "% is matched literally");
    });

    test("profile: other users have no email; own profile includes own email", async () => {
        const other = await ctx.api("GET", `/api/users/${B.id}`, { cookie: A.cookie });
        assert.deepEqual(keysOf(other.json.data.user), ["avatarUrl", "createdAt", "id", "isAi", "isBlockedByMe", "name", "officialBadge", "postCount"]);

        const own = await ctx.api("GET", `/api/users/${A.id}`, { cookie: A.cookie });
        assert.equal(own.json.data.user.email, A.email);
        assert.ok(!("isBlockedByMe" in own.json.data.user));
    });

    test("sample users' emails are hidden (development database only)", async (t) => {
        if (!ctx.hasSampleData) return t.skip("no original sample data (fresh database)");
        const sample = await ctx.api("GET", `/api/users/${SAMPLE.userIds[0]}`, { cookie: A.cookie });
        assert.equal(sample.status, 200);
        assert.ok(!("email" in sample.json.data.user), "sample users' emails are hidden");
    });
});

describe("Posts", () => {
    let p1, p2;

    test("create uses the session user as author and returns the contract shape", async () => {
        const res = await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "  First  ", body: "Hello" } });
        assert.equal(res.status, 201);
        p1 = res.json.data.post;
        assert.deepEqual(keysOf(p1), OWN_POST_KEYS);
        assert.equal(p1.moderationStatus, "published");
        assert.deepEqual(keysOf(res.json.data), ["moderation", "post"]);
        assert.equal(p1.title, "First");
        assert.equal(p1.commentCount, 0);
        assert.deepEqual(keysOf(p1.author), PUBLIC_USER_KEYS);
        assert.equal(p1.author.id, A.id);

        p2 = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Second", body: "World" } })).json.data.post;
    });

    test("feed is newest first with author info", async () => {
        const res = await ctx.api("GET", "/api/posts?limit=100", { cookie: B.cookie });
        const times = res.json.data.map((p) => Date.parse(p.createdAt));
        assert.ok(times.every((t, i) => i === 0 || times[i - 1] >= t), "sorted newest first");
        assert.equal(res.json.data[0].id, p2.id);
        assert.ok(res.json.data.every((p) => JSON.stringify(keysOf(p.author)) === JSON.stringify(PUBLIC_USER_KEYS)));
    });

    test("feed includes the original sample posts (development database only)", async (t) => {
        if (!ctx.hasSampleData) return t.skip("no original sample data (fresh database)");
        const res = await ctx.api("GET", "/api/posts?limit=100", { cookie: B.cookie });
        for (const id of SAMPLE.postIds) {
            const sample = res.json.data.find((p) => p.id === id);
            assert.ok(sample, `sample post ${id} present`);
            assert.deepEqual(keysOf(sample.author), PUBLIC_USER_KEYS);
        }
    });

    test("single post and posts by user", async () => {
        const one = await ctx.api("GET", `/api/posts/${p1.id}`, { cookie: B.cookie });
        assert.equal(one.json.data.post.id, p1.id);
        assert.deepEqual(keysOf(one.json.data.post), POST_KEYS, "other users get the unchanged shape");

        const byA = await ctx.api("GET", `/api/users/${A.id}/posts`, { cookie: B.cookie });
        assert.deepEqual(byA.json.data.map((p) => p.id), [p2.id, p1.id]);
        assert.equal(byA.json.meta.total, 2);

        const byB = await ctx.api("GET", `/api/users/${B.id}/posts`, { cookie: B.cookie });
        assert.deepEqual(byB.json.data, []);
    });

    test("owner edit is a full replacement", async () => {
        const res = await ctx.api("PUT", `/api/posts/${p1.id}`, { cookie: A.cookie, body: { title: "Edited", body: "Changed" } });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.post.title, "Edited");
        assert.equal(res.json.data.post.body, "Changed");

        const partial = await ctx.api("PUT", `/api/posts/${p1.id}`, { cookie: A.cookie, body: { title: "Only title" } });
        assert.equal(partial.status, 400);
    });

    test("owner delete removes the post and cascades its comments", async () => {
        const c = (await ctx.api("POST", `/api/posts/${p2.id}/comments`, { cookie: B.cookie, body: { body: "will cascade" } })).json.data.comment;

        const res = await ctx.api("DELETE", `/api/posts/${p2.id}`, { cookie: A.cookie });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data, { id: p2.id, deleted: true });

        assert.equal((await ctx.api("GET", `/api/posts/${p2.id}`, { cookie: A.cookie })).status, 404);
        const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM comments WHERE id = $1", [c.id]);
        assert.equal(rows[0].n, 0);
    });
});

describe("Comments and replies", () => {
    let post, otherPost, c1, r1, r2, r3;

    before(async () => {
        post = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Thread", body: "Discuss" } })).json.data.post;
        otherPost = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Other", body: "Elsewhere" } })).json.data.post;
    });

    test("create a top-level comment", async () => {
        const res = await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: "  Nice  " } });
        assert.equal(res.status, 201);
        c1 = res.json.data.comment;
        assert.deepEqual(keysOf(c1), OWN_COMMENT_KEYS);
        assert.equal(c1.parentCommentId, null);
        assert.equal(c1.postId, post.id);
        assert.equal(c1.body, "Nice");
        assert.equal(c1.author.id, B.id);
    });

    test("create replies (with and without postId) and a nested reply", async () => {
        r1 = (await ctx.api("POST", `/api/comments/${c1.id}/replies`, { cookie: A.cookie, body: { body: "Thanks" } })).json.data.comment;
        r2 = (await ctx.api("POST", `/api/comments/${c1.id}/replies`, { cookie: B.cookie, body: { body: "Sure", postId: post.id } })).json.data.comment;
        r3 = (await ctx.api("POST", `/api/comments/${r1.id}/replies`, { cookie: B.cookie, body: { body: "Nested" } })).json.data.comment;

        for (const [reply, parent] of [[r1, c1], [r2, c1], [r3, r1]]) {
            assert.equal(reply.parentCommentId, parent.id);
            assert.equal(reply.postId, post.id, "reply inherits its parent's post");
        }
    });

    test("replies belong to the same post as their parent (API and database)", async () => {
        const { rows } = await ctx.db.query(
            `SELECT count(*)::int AS n FROM comments r JOIN comments p ON p.id = r.parent_comment_id
             WHERE r.post_id <> p.post_id`
        );
        assert.equal(rows[0].n, 0, "no reply anywhere in the table points to a parent on another post");

        const mismatch = await ctx.api("POST", `/api/comments/${c1.id}/replies`, { cookie: A.cookie, body: { body: "x", postId: otherPost.id } });
        assert.equal(mismatch.status, 400);
        assert.equal(mismatch.json.error.details[0].field, "postId");
    });

    test("top-level list never includes replies; reply lists contain only direct children", async () => {
        const top = await ctx.api("GET", `/api/posts/${post.id}/comments`, { cookie: A.cookie });
        assert.deepEqual(top.json.data.map((c) => c.id), [c1.id]);
        assert.equal(top.json.data[0].replyCount, 2);

        const replies = await ctx.api("GET", `/api/comments/${c1.id}/replies`, { cookie: A.cookie });
        assert.deepEqual(replies.json.data.map((c) => c.id), [r1.id, r2.id]);
        assert.ok(replies.json.data.every((c) => JSON.stringify(keysOf(c.author)) === JSON.stringify(PUBLIC_USER_KEYS)));

        const nested = await ctx.api("GET", `/api/comments/${r1.id}/replies`, { cookie: A.cookie });
        assert.deepEqual(nested.json.data.map((c) => c.id), [r3.id]);

        const p = await ctx.api("GET", `/api/posts/${post.id}`, { cookie: A.cookie });
        assert.equal(p.json.data.post.commentCount, 4);
    });

    test("authors can edit; edits cannot move a comment", async () => {
        const res = await ctx.api("PUT", `/api/comments/${r1.id}`, { cookie: A.cookie, body: { body: "Edited", parentCommentId: null, postId: otherPost.id } });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.comment.body, "Edited");
        assert.equal(res.json.data.comment.parentCommentId, c1.id);
        assert.equal(res.json.data.comment.postId, post.id);
    });

    test("authors can delete a reply; deleting a parent removes all descendants", async () => {
        const delReply = await ctx.api("DELETE", `/api/comments/${r2.id}`, { cookie: B.cookie });
        assert.deepEqual(delReply.json.data, { id: r2.id, deleted: true, deletedReplies: 0 });

        const delParent = await ctx.api("DELETE", `/api/comments/${c1.id}`, { cookie: B.cookie });
        assert.equal(delParent.status, 200);
        assert.equal(delParent.json.data.deletedReplies, 2, "r1 and nested r3");

        const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM comments WHERE id = ANY($1::int[])", [[c1.id, r1.id, r3.id]]);
        assert.equal(rows[0].n, 0);
    });
});

describe("No secrets in responses", () => {
    test("no password hash, token or token hash appears in any response from this file", () => {
        assert.deepEqual(ctx.findLeaks().map((l) => `${l.method} ${l.url}`), []);
    });
});
