const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode } = require("./helpers");

let ctx, A, B, C;
let post, comment, reply, chat;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("authz-a");
    B = await ctx.createUser("authz-b");
    C = await ctx.createUser("authz-c");

    post = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "A's post", body: "Owned by A" } })).json.data.post;
    comment = (await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: A.cookie, body: { body: "A's comment" } })).json.data.comment;
    reply = (await ctx.api("POST", `/api/comments/${comment.id}/replies`, { cookie: A.cookie, body: { body: "A's reply" } })).json.data.comment;
    chat = (await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: B.id } })).json.data.chat;
});
after(async () => { await ctx.teardown(); });

async function expectForbidden(res, label) {
    assert.equal(res.status, 403, `${label}: ${res.text}`);
    assert.ok(["FORBIDDEN", "NOT_CHAT_PARTICIPANT"].includes(errorCode(res)), label);
}

describe("Posts", () => {
    test("another user cannot edit or delete a post (403) and it is unchanged", async () => {
        await expectForbidden(await ctx.api("PUT", `/api/posts/${post.id}`, { cookie: B.cookie, body: { title: "x", body: "x" } }), "PUT");
        await expectForbidden(await ctx.api("DELETE", `/api/posts/${post.id}`, { cookie: B.cookie }), "DELETE");

        const { rows } = await ctx.db.query("SELECT title, body FROM posts WHERE id = $1", [post.id]);
        assert.deepEqual(rows[0], { title: "A's post", body: "Owned by A" });
    });

    test("the owner can edit their post", async () => {
        const res = await ctx.api("PUT", `/api/posts/${post.id}`, { cookie: A.cookie, body: { title: "A's post", body: "Owned by A" } });
        assert.equal(res.status, 200);
    });
});

describe("Comments and replies", () => {
    test("another user cannot edit or delete a comment", async () => {
        await expectForbidden(await ctx.api("PUT", `/api/comments/${comment.id}`, { cookie: B.cookie, body: { body: "x" } }), "PUT comment");
        await expectForbidden(await ctx.api("DELETE", `/api/comments/${comment.id}`, { cookie: B.cookie }), "DELETE comment");
    });

    test("another user cannot edit or delete a reply", async () => {
        await expectForbidden(await ctx.api("PUT", `/api/comments/${reply.id}`, { cookie: B.cookie, body: { body: "x" } }), "PUT reply");
        await expectForbidden(await ctx.api("DELETE", `/api/comments/${reply.id}`, { cookie: B.cookie }), "DELETE reply");
    });

    test("the post owner cannot edit or delete someone else's comment on their post", async () => {
        const bComment = (await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: "B on A's post" } })).json.data.comment;

        await expectForbidden(await ctx.api("PUT", `/api/comments/${bComment.id}`, { cookie: A.cookie, body: { body: "x" } }), "owner PUT");
        await expectForbidden(await ctx.api("DELETE", `/api/comments/${bComment.id}`, { cookie: A.cookie }), "owner DELETE");

        const { rows } = await ctx.db.query("SELECT body FROM comments WHERE id = $1", [bComment.id]);
        assert.equal(rows[0].body, "B on A's post");
    });

    test("comment and reply rows are unchanged after forbidden attempts", async () => {
        const { rows } = await ctx.db.query("SELECT id, body FROM comments WHERE id = ANY($1::int[]) ORDER BY id", [[comment.id, reply.id]]);
        assert.deepEqual(rows.map((r) => r.body), ["A's comment", "A's reply"]);
    });
});

describe("Chats", () => {
    test("a non-participant cannot read or post in a chat", async () => {
        await expectForbidden(await ctx.api("GET", `/api/chats/${chat.id}/messages`, { cookie: C.cookie }), "read");
        await expectForbidden(await ctx.api("POST", `/api/chats/${chat.id}/messages`, { cookie: C.cookie, body: { body: "hi" } }), "send");
    });

    test("a non-participant does not see the chat in their list", async () => {
        const res = await ctx.api("GET", "/api/chats", { cookie: C.cookie });
        assert.equal(res.status, 200);
        assert.ok(!res.json.data.some((c) => c.id === chat.id));
    });
});

describe("Identity always comes from the session cookie", () => {
    const spoof = (id) => ({ user_id: id, userId: id, authorId: id, senderId: id, sender_id: id, id });
    const spoofHeaders = (id) => ({ "X-User-Id": String(id), "X-Forwarded-User": String(id) });

    test("post author ignores ids in the body and headers", async () => {
        const res = await ctx.api("POST", "/api/posts", {
            cookie: A.cookie, headers: spoofHeaders(B.id),
            body: { title: "Spoof", body: "Spoof", ...spoof(B.id) }
        });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.post.author.id, A.id);

        const { rows } = await ctx.db.query("SELECT user_id FROM posts WHERE id = $1", [res.json.data.post.id]);
        assert.equal(rows[0].user_id, A.id);
    });

    test("comment and reply authors ignore ids in the body", async () => {
        const c = await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: A.cookie, body: { body: "c", ...spoof(B.id) } });
        const r = await ctx.api("POST", `/api/comments/${comment.id}/replies`, { cookie: A.cookie, body: { body: "r", ...spoof(B.id) } });

        assert.equal(c.json.data.comment.author.id, A.id);
        assert.equal(r.json.data.comment.author.id, A.id);
    });

    test("a user cannot send a message as another user", async () => {
        const res = await ctx.api("POST", `/api/chats/${chat.id}/messages`, {
            cookie: A.cookie, headers: spoofHeaders(B.id), body: { body: "from A", ...spoof(B.id) }
        });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.message.senderId, A.id);

        const { rows } = await ctx.db.query("SELECT sender_id FROM messages WHERE id = $1", [res.json.data.message.id]);
        assert.equal(rows[0].sender_id, A.id);
    });

    test("a user id in the body cannot make an edit pass the ownership check", async () => {
        await expectForbidden(await ctx.api("PUT", `/api/posts/${post.id}`, {
            cookie: B.cookie, headers: spoofHeaders(A.id), body: { title: "x", body: "x", ...spoof(A.id) }
        }), "spoofed PUT");
    });

    test("/api/auth/me reflects the cookie owner, not a header", async () => {
        const res = await ctx.api("GET", "/api/auth/me", { cookie: A.cookie, headers: spoofHeaders(B.id) });
        assert.equal(res.json.data.user.id, A.id);
    });

    test("every protected endpoint returns 401 without a session cookie", async () => {
        const endpoints = [
            ["GET", "/api/users"], ["GET", `/api/users/${A.id}`], ["GET", `/api/users/${A.id}/posts`],
            ["GET", "/api/posts"], ["GET", `/api/posts/${post.id}`], ["POST", "/api/posts"],
            ["PUT", `/api/posts/${post.id}`], ["DELETE", `/api/posts/${post.id}`],
            ["GET", `/api/posts/${post.id}/comments`], ["POST", `/api/posts/${post.id}/comments`],
            ["GET", `/api/comments/${comment.id}/replies`], ["POST", `/api/comments/${comment.id}/replies`],
            ["PUT", `/api/comments/${comment.id}`], ["DELETE", `/api/comments/${comment.id}`],
            ["POST", "/api/chats"], ["GET", "/api/chats"],
            ["GET", `/api/chats/${chat.id}/messages`], ["POST", `/api/chats/${chat.id}/messages`],
            ["POST", `/api/blocks/${B.id}`], ["DELETE", `/api/blocks/${B.id}`], ["GET", "/api/blocks"],
            ["POST", "/api/auth/logout"], ["GET", "/api/auth/me"], ["GET", "/api/dashboard"]
        ];

        for (const [method, url] of endpoints) {
            const res = await ctx.api(method, url, { body: method === "GET" || method === "DELETE" ? undefined : { title: "t", body: "b", userId: B.id } });
            assert.equal(res.status, 401, `${method} ${url}`);
            assert.equal(errorCode(res), "UNAUTHENTICATED", `${method} ${url}`);
        }
    });
});

describe("Cross-site request protection", () => {
    test("state-changing requests from a foreign Origin are rejected with 403", async () => {
        const res = await ctx.api("POST", "/api/posts", { cookie: A.cookie, origin: "https://evil.example", body: { title: "csrf", body: "csrf" } });
        assert.equal(res.status, 403);
        assert.equal(errorCode(res), "FORBIDDEN_ORIGIN");
    });

    test("CORS allows only the frontend origin, with credentials", async () => {
        const origin = require("../app").locals.clientOrigin;
        const res = await fetch(`${ctx.baseUrl}/api/posts`, {
            method: "OPTIONS",
            headers: { Origin: origin, "Access-Control-Request-Method": "PUT", "Access-Control-Request-Headers": "content-type" }
        });
        assert.equal(res.headers.get("access-control-allow-origin"), origin);
        assert.equal(res.headers.get("access-control-allow-credentials"), "true");
        assert.match(res.headers.get("access-control-allow-methods"), /PUT/);
        assert.match(res.headers.get("access-control-allow-methods"), /DELETE/);
    });
});

describe("No secrets in responses", () => {
    test("no password hash, token or token hash appears in any response from this file", () => {
        assert.deepEqual(ctx.findLeaks().map((l) => `${l.method} ${l.url}`), []);
    });
});
