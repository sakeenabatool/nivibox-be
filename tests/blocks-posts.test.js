const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode } = require("./helpers");

/*
 * A block in EITHER direction between a viewer and a post's author hides the
 * post from the viewer everywhere: feed, profile, single post, likes, shares,
 * comments and shared-post links in chats. Hidden posts look exactly like
 * posts that do not exist, so nobody learns they were blocked.
 *
 * A = author of `post` (and its comment), B = the user on the other side of
 * the block, C = an uninvolved third party.
 */

let ctx, A, B, C, post, bPost, comment, shareToB;

const MISSING = 2147483647;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("bp-a");
    B = await ctx.createUser("bp-b");
    C = await ctx.createUser("bp-c");

    post = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "A's post", body: "Body" } })).json.data.post;
    bPost = (await ctx.api("POST", "/api/posts", { cookie: B.cookie, body: { title: "B's post", body: "Body" } })).json.data.post;
    comment = (await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: A.cookie, body: { body: "First" } })).json.data.comment;

    // State from before any block: B liked A's post, and A shared it with B.
    await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: B.cookie });
    shareToB = (await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: A.cookie, body: { userId: B.id } })).json.data.share;
});
after(async () => { await ctx.teardown(); });

const get = (user, url) => ctx.api("GET", url, { cookie: user.cookie });
const feedIds = async (user) => (await get(user, "/api/posts?limit=100")).json.data.map((p) => p.id);
const feedTotal = async (user) => (await get(user, "/api/posts?limit=1")).json.meta.total;
const sharedPostOf = async (user) =>
    (await get(user, `/api/chats/${shareToB.chatId}/messages?limit=100`)).json.data
        .find((m) => m.id === shareToB.messageId).sharedPost;
const counts = async () => (await ctx.db.query(
    `SELECT (SELECT count(*) FROM post_likes WHERE post_id = $1)::int AS likes,
            (SELECT count(*) FROM post_shares WHERE post_id = $1)::int AS shares,
            (SELECT count(*) FROM comments WHERE post_id = $1)::int AS comments,
            (SELECT count(*) FROM chats WHERE participant_one_id = LEAST($2::int, $3::int)
                                          AND participant_two_id = GREATEST($2::int, $3::int))::int AS bcChats`,
    [post.id, B.id, C.id]
)).rows[0];

/** The 404 a hidden post gives must be indistinguishable from a missing post. */
async function assertLooksMissing(res, missingUrl, method = "GET", body) {
    const missing = await ctx.api(method, missingUrl, { cookie: B.cookie, body });
    assert.equal(res.status, 404);
    assert.deepEqual(res.json, missing.json);
}

describe("Before any block", () => {
    test("B sees A's post, has liked it, and the shared message links to it", async () => {
        assert.ok((await feedIds(B)).includes(post.id));
        assert.equal((await get(B, `/api/posts/${post.id}`)).json.data.post.likedByMe, true);
        assert.deepEqual(await sharedPostOf(B), { id: post.id, title: post.title });
    });
});

for (const [label, blocker, blocked] of [["A blocks B", () => A, () => B], ["B blocks A", () => B, () => A]]) {
    describe(`While ${label}`, () => {
        let totalBefore, countsBefore;

        before(async () => {
            totalBefore = await feedTotal(B);
            countsBefore = await counts();
            const res = await ctx.api("POST", `/api/blocks/${blocked().id}`, { cookie: blocker().cookie });
            assert.equal(res.status, 201);
        });
        after(async () => {
            await ctx.api("DELETE", `/api/blocks/${blocked().id}`, { cookie: blocker().cookie });
        });

        test("B cannot see A's post: feed, profile, posts list, single post", async () => {
            assert.ok(!(await feedIds(B)).includes(post.id));
            assert.equal(await feedTotal(B), totalBefore - 1, "the feed total excludes it too");

            const list = await get(B, `/api/users/${A.id}/posts`);
            assert.equal(list.status, 200);
            assert.deepEqual(list.json.data, []);
            assert.equal(list.json.meta.total, 0);

            const profile = await get(B, `/api/users/${A.id}`);
            assert.equal(profile.status, 200, "the profile itself stays visible");
            assert.equal(profile.json.data.user.postCount, 0);

            await assertLooksMissing(await get(B, `/api/posts/${post.id}`), `/api/posts/${MISSING}`);
        });

        test("…and the same holds the other way round: A cannot see B's post", async () => {
            assert.ok(!(await feedIds(A)).includes(bPost.id));
            assert.equal((await get(A, `/api/users/${B.id}/posts`)).json.meta.total, 0);
            assert.equal(errorCode(await get(A, `/api/posts/${bPost.id}`)), "POST_NOT_FOUND");
        });

        test("B cannot like or unlike it (404, nothing changes)", async () => {
            await assertLooksMissing(
                await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: B.cookie }), `/api/posts/${MISSING}/like`, "PUT"
            );
            await assertLooksMissing(
                await ctx.api("DELETE", `/api/posts/${post.id}/like`, { cookie: B.cookie }), `/api/posts/${MISSING}/like`, "DELETE"
            );
            assert.equal((await counts()).likes, countsBefore.likes);
        });

        test("B cannot share it (404); nothing is stored", async () => {
            const res = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: C.id } });
            await assertLooksMissing(res, `/api/posts/${MISSING}/shares`, "POST", { userId: C.id });
            assert.deepEqual(await counts(), countsBefore, "no share, message or chat was created");
        });

        test("a third party cannot share it with B (403 SHARE_NOT_ALLOWED); nothing is stored", async () => {
            const res = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: C.cookie, body: { userId: B.id } });
            assert.equal(res.status, 403);
            assert.equal(errorCode(res), "SHARE_NOT_ALLOWED");
            assert.doesNotMatch(res.json.error.message, /block/i, "does not say who blocked whom");
            assert.deepEqual(await counts(), countsBefore);
        });

        test("third parties are unaffected", async () => {
            assert.ok((await feedIds(C)).includes(post.id));
            assert.equal((await get(C, `/api/posts/${post.id}`)).status, 200);
            assert.equal((await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: C.cookie })).status, 200);
            await ctx.api("DELETE", `/api/posts/${post.id}/like`, { cookie: C.cookie });
        });

        test("the author still sees their own post", async () => {
            assert.ok((await feedIds(A)).includes(post.id));
            assert.equal((await get(A, `/api/posts/${post.id}`)).status, 200);
            assert.equal((await get(A, `/api/users/${A.id}`)).json.data.user.postCount, 1);
        });

        test("B cannot read or add comments and replies on it", async () => {
            assert.equal(errorCode(await get(B, `/api/posts/${post.id}/comments`)), "POST_NOT_FOUND");
            assert.equal(errorCode(await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: "hi" } })), "POST_NOT_FOUND");
            assert.equal(errorCode(await get(B, `/api/comments/${comment.id}/replies`)), "COMMENT_NOT_FOUND");
            assert.equal(errorCode(await ctx.api("POST", `/api/comments/${comment.id}/replies`, { cookie: B.cookie, body: { body: "hi" } })), "COMMENT_NOT_FOUND");
            assert.equal((await counts()).comments, countsBefore.comments);
        });

        test("a message that shared it before the block no longer links it for B", async () => {
            assert.equal(await sharedPostOf(B), null);
            assert.deepEqual(await sharedPostOf(A), { id: post.id, title: post.title }, "the author keeps the link");
        });
    });
}

describe("After unblocking", () => {
    test("everything is visible again and the earlier like is intact", async () => {
        assert.ok((await feedIds(B)).includes(post.id));
        const seen = (await get(B, `/api/posts/${post.id}`)).json.data.post;
        assert.equal(seen.likedByMe, true);
        assert.equal((await get(B, `/api/users/${A.id}`)).json.data.user.postCount, 1);
        assert.deepEqual(await sharedPostOf(B), { id: post.id, title: post.title });

        const share = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: C.cookie, body: { userId: B.id } });
        assert.equal(share.status, 201);
    });

    test("no secrets leak in any response", () => {
        assert.deepEqual(ctx.findLeaks(), []);
    });
});
