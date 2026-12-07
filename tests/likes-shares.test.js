const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, keysOf, PUBLIC_USER_KEYS } = require("./helpers");

let ctx, A, B, C, post;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("likes-a");
    B = await ctx.createUser("likes-b");
    C = await ctx.createUser("likes-c");
    post = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Likeable", body: "Body" } })).json.data.post;
});
after(async () => { await ctx.teardown(); });

const getPost = async (user, id = post.id) =>
    (await ctx.api("GET", `/api/posts/${id}`, { cookie: user.cookie })).json.data.post;

describe("Likes", () => {
    test("a new post starts with zero likes and shares", () => {
        assert.equal(post.likeCount, 0);
        assert.equal(post.likedByMe, false);
        assert.equal(post.shareCount, 0);
    });

    test("like is idempotent and likedByMe is per viewer", async () => {
        const first = await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: B.cookie });
        assert.equal(first.status, 200);
        assert.deepEqual(first.json.data, { postId: post.id, likeCount: 1, likedByMe: true });

        const again = await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: B.cookie });
        assert.deepEqual(again.json.data, { postId: post.id, likeCount: 1, likedByMe: true });

        // The author may like their own post too.
        const own = await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: A.cookie });
        assert.equal(own.json.data.likeCount, 2);

        assert.equal((await getPost(B)).likedByMe, true);
        const seenByC = await getPost(C);
        assert.equal(seenByC.likedByMe, false);
        assert.equal(seenByC.likeCount, 2);

        const feed = await ctx.api("GET", "/api/posts?limit=100", { cookie: C.cookie });
        const inFeed = feed.json.data.find((p) => p.id === post.id);
        assert.equal(inFeed.likeCount, 2);
        assert.equal(inFeed.likedByMe, false);

        const byUser = await ctx.api("GET", `/api/users/${A.id}/posts`, { cookie: B.cookie });
        assert.equal(byUser.json.data.find((p) => p.id === post.id).likedByMe, true);
    });

    test("unlike removes only the caller's like and is idempotent", async () => {
        const res = await ctx.api("DELETE", `/api/posts/${post.id}/like`, { cookie: B.cookie });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data, { postId: post.id, likeCount: 1, likedByMe: false });

        const again = await ctx.api("DELETE", `/api/posts/${post.id}/like`, { cookie: B.cookie });
        assert.deepEqual(again.json.data, { postId: post.id, likeCount: 1, likedByMe: false });

        assert.equal((await getPost(A)).likedByMe, true, "A's like is untouched");
    });

    test("concurrent likes by the same user produce one like", async () => {
        const results = await Promise.all(
            Array.from({ length: 8 }, () => ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: C.cookie }))
        );
        assert.ok(results.every((r) => r.status === 200));
        assert.equal((await getPost(C)).likeCount, 2);
    });

    test("errors: unknown post, bad id, no session, foreign origin", async () => {
        assert.equal(errorCode(await ctx.api("PUT", "/api/posts/2147483647/like", { cookie: B.cookie })), "POST_NOT_FOUND");
        assert.equal(errorCode(await ctx.api("DELETE", "/api/posts/2147483647/like", { cookie: B.cookie })), "POST_NOT_FOUND");
        assert.equal(errorCode(await ctx.api("PUT", "/api/posts/abc/like", { cookie: B.cookie })), "VALIDATION_ERROR");
        assert.equal((await ctx.api("PUT", `/api/posts/${post.id}/like`)).status, 401);
        const foreign = await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: B.cookie, origin: "http://evil.example" });
        assert.equal(errorCode(foreign), "FORBIDDEN_ORIGIN");
    });
});

describe("Shares", () => {
    test("sharing sends a chat message linked to the post and counts the share", async () => {
        const res = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: C.id } });
        assert.equal(res.status, 201);
        const { share, shareCount } = res.json.data;
        assert.equal(shareCount, 1);
        assert.deepEqual(keysOf(share), ["chatId", "createdAt", "id", "messageId", "postId", "recipient"]);
        assert.deepEqual(keysOf(share.recipient), PUBLIC_USER_KEYS);
        assert.equal(share.recipient.id, C.id);

        // The recipient sees it in the chat, with a link to the post.
        const messages = await ctx.api("GET", `/api/chats/${share.chatId}/messages`, { cookie: C.cookie });
        const msg = messages.json.data.find((m) => m.id === share.messageId);
        assert.equal(msg.senderId, B.id);
        assert.deepEqual(msg.sharedPost, { id: post.id, title: post.title });

        // Ordinary messages have sharedPost: null.
        const plain = await ctx.api("POST", `/api/chats/${share.chatId}/messages`, { cookie: C.cookie, body: { body: "thanks" } });
        assert.equal(plain.json.data.message.sharedPost, null);

        assert.equal((await getPost(A)).shareCount, 1);
    });

    test("every share counts, including a repeat to the same user", async () => {
        const res = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: C.id } });
        assert.equal(res.json.data.shareCount, 2);
        const res2 = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: A.cookie, body: { userId: B.id } });
        assert.equal(res2.json.data.shareCount, 3);
    });

    test("cannot share with yourself, an unknown user, or a missing post", async () => {
        assert.equal(errorCode(await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: B.id } })), "VALIDATION_ERROR");
        assert.equal(errorCode(await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: 2147483647 } })), "USER_NOT_FOUND");
        assert.equal(errorCode(await ctx.api("POST", "/api/posts/2147483647/shares", { cookie: B.cookie, body: { userId: C.id } })), "POST_NOT_FOUND");
        assert.equal(errorCode(await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: {} })), "VALIDATION_ERROR");
        assert.equal(errorCode(await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: "3" } })), "VALIDATION_ERROR");
        assert.equal((await getPost(A)).shareCount, 3, "failed shares are not counted");
    });

    test("a block in either direction prevents sharing and nothing is stored", async () => {
        await ctx.api("POST", `/api/blocks/${B.id}`, { cookie: C.cookie }); // C blocks B
        const res = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: C.id } });
        assert.equal(res.status, 403);
        assert.equal(errorCode(res), "USER_BLOCKED");
        assert.equal((await getPost(A)).shareCount, 3);
        await ctx.api("DELETE", `/api/blocks/${B.id}`, { cookie: C.cookie });
    });

    test("deleting the post removes its likes and shares but keeps the chat message", async () => {
        const p = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Temp", body: "x" } })).json.data.post;
        await ctx.api("PUT", `/api/posts/${p.id}/like`, { cookie: B.cookie });
        const { share } = (await ctx.api("POST", `/api/posts/${p.id}/shares`, { cookie: A.cookie, body: { userId: B.id } })).json.data;

        await ctx.api("DELETE", `/api/posts/${p.id}`, { cookie: A.cookie });

        const counts = await ctx.db.query(
            `SELECT (SELECT count(*) FROM post_likes WHERE post_id = $1)::int AS likes,
                    (SELECT count(*) FROM post_shares WHERE post_id = $1)::int AS shares`,
            [p.id]
        );
        assert.deepEqual(counts.rows[0], { likes: 0, shares: 0 });

        const messages = await ctx.api("GET", `/api/chats/${share.chatId}/messages`, { cookie: B.cookie });
        const msg = messages.json.data.find((m) => m.id === share.messageId);
        assert.ok(msg, "the message itself remains");
        assert.equal(msg.sharedPost, null);
    });

    test("no secrets leak in any response", () => {
        assert.deepEqual(ctx.findLeaks(), []);
    });
});
