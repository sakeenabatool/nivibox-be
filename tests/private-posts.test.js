/**
 * Assignment 9 API gaps, through real HTTP and the real database:
 *
 * 1. A PRIVATE post and the comments on it are hidden from another user
 *    everywhere, and the other user cannot like, comment on or reply to it.
 *    A hidden private post answers exactly like a post that does not exist.
 * 2. Logging in and registering from a foreign Origin are refused and create
 *    no session and no account.
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, PASSWORD } = require("./helpers");

let ctx, A, B, privatePost, publicPost, comment;
const MISSING = 2147483647;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("priv-a");
    B = await ctx.createUser("priv-b");

    privatePost = (await ctx.api("POST", "/api/posts", {
        cookie: A.cookie, body: { title: "Only for me", body: "Private notes", visibility: "private" }
    })).json.data.post;
    publicPost = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Hello all", body: "Public" } })).json.data.post;
    comment = (await ctx.api("POST", `/api/posts/${privatePost.id}/comments`, {
        cookie: A.cookie, body: { body: "A note on my private post" }
    })).json.data.comment;
});
after(async () => { await ctx.teardown(); });

const as = (user, method, url, body) => ctx.api(method, url, { cookie: user.cookie, body });

async function assertLooksMissing(res, method, missingUrl, body) {
    const missing = await as(B, method, missingUrl, body);
    assert.equal(res.status, 404);
    assert.deepEqual(res.json, missing.json, "a hidden private post must look exactly like a missing one");
}

describe("1. Private posts and their comments", () => {
    test("setup: the private post is published and private, and its author can read it with the comment", async () => {
        assert.equal(privatePost.visibility, "private");
        assert.equal((await as(A, "GET", `/api/posts/${privatePost.id}`)).status, 200);
        const comments = (await as(A, "GET", `/api/posts/${privatePost.id}/comments`)).json.data;
        assert.deepEqual(comments.map((c) => c.id), [comment.id]);
    });

    test("another user cannot open the post or list its comments or replies (404, like a missing post)", async () => {
        await assertLooksMissing(await as(B, "GET", `/api/posts/${privatePost.id}`), "GET", `/api/posts/${MISSING}`);
        await assertLooksMissing(await as(B, "GET", `/api/posts/${privatePost.id}/comments`), "GET", `/api/posts/${MISSING}/comments`);
        const replies = await as(B, "GET", `/api/comments/${comment.id}/replies`);
        assert.equal(replies.status, 404);
        assert.ok(!replies.text.includes("A note on my private post"));
    });

    test("it is missing from the other user's feed and from the author's profile as seen by them", async () => {
        const feed = (await as(B, "GET", "/api/posts?limit=100")).json.data.map((p) => p.id);
        assert.ok(feed.includes(publicPost.id));
        assert.ok(!feed.includes(privatePost.id));

        const profile = (await as(B, "GET", `/api/users/${A.id}/posts?limit=100`)).json.data.map((p) => p.id);
        assert.deepEqual(profile, [publicPost.id]);
    });

    test("another user cannot like it, comment on it or reply to its comment; nothing is stored", async () => {
        await assertLooksMissing(await as(B, "PUT", `/api/posts/${privatePost.id}/like`), "PUT", `/api/posts/${MISSING}/like`);
        await assertLooksMissing(
            await as(B, "POST", `/api/posts/${privatePost.id}/comments`, { body: "sneaky" }),
            "POST", `/api/posts/${MISSING}/comments`, { body: "sneaky" });
        assert.equal((await as(B, "POST", `/api/comments/${comment.id}/replies`, { body: "sneaky" })).status, 404);

        const { rows } = await ctx.db.query(
            `SELECT (SELECT count(*) FROM post_likes WHERE post_id = $1)::int AS likes,
                    (SELECT count(*) FROM comments WHERE post_id = $1)::int AS comments`, [privatePost.id]);
        assert.deepEqual(rows[0], { likes: 0, comments: 1 });
    });

    test("another user cannot edit or delete the hidden comment", async () => {
        assert.notEqual((await as(B, "PUT", `/api/comments/${comment.id}`, { body: "changed" })).status, 200);
        assert.notEqual((await as(B, "DELETE", `/api/comments/${comment.id}`)).status, 200);
        const { rows } = await ctx.db.query("SELECT body FROM comments WHERE id = $1", [comment.id]);
        assert.equal(rows[0].body, "A note on my private post");
    });

    test("making it public shows it, and its comment, to the other user", async () => {
        const res = await as(A, "PUT", `/api/posts/${privatePost.id}`,
            { title: privatePost.title, body: privatePost.body, category: privatePost.category, visibility: "public" });
        assert.equal(res.status, 200);
        assert.equal((await as(B, "GET", `/api/posts/${privatePost.id}`)).status, 200);
        const comments = (await as(B, "GET", `/api/posts/${privatePost.id}/comments`)).json.data;
        assert.deepEqual(comments.map((c) => c.id), [comment.id]);
    });
});

describe("2. Login and registration from a foreign Origin", () => {
    const EVIL = "http://evil.example";

    test("login from a foreign Origin is refused and issues no session cookie", async () => {
        const res = await ctx.api("POST", "/api/auth/login", { origin: EVIL, body: { email: A.email, password: PASSWORD } });
        assert.equal(res.status, 403);
        assert.equal(errorCode(res), "FORBIDDEN_ORIGIN");
        assert.equal(res.sessionCookie, undefined);
    });

    test("registration from a foreign Origin is refused and creates no account", async () => {
        const email = `nivibox.test.evil.${Date.now()}@example.com`;
        const res = await ctx.api("POST", "/api/auth/register", { origin: EVIL, body: { name: "Evil", email, password: PASSWORD } });
        assert.equal(res.status, 403);
        assert.equal(res.sessionCookie, undefined);
        const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM users WHERE email = $1", [email]);
        assert.equal(rows[0].n, 0);
    });

    test("logout from a foreign Origin does not end the real session", async () => {
        const res = await ctx.api("POST", "/api/auth/logout", { origin: EVIL, cookie: A.cookie });
        assert.equal(res.status, 403);
        assert.equal((await as(A, "GET", "/api/auth/me")).status, 200);
    });
});

describe("No secrets in responses", () => {
    test("no password hash, token or token hash appears in any response from this file", () => {
        assert.deepEqual(ctx.findLeaks().map((r) => `${r.method} ${r.url}`), []);
    });
});
