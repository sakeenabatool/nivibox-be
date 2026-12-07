const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, keysOf, PUBLIC_USER_KEYS } = require("./helpers");

let ctx, A, B, C;

before(async () => {
    ctx = await setup();
    // Registered in this order, so A.id < B.id < C.id
    A = await ctx.createUser("chat-a");
    B = await ctx.createUser("chat-b");
    C = await ctx.createUser("chat-c");
});
after(async () => { await ctx.teardown(); });

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (user, chatId, body) => ctx.api("POST", `/api/chats/${chatId}/messages`, { cookie: user.cookie, body: { body } });
const history = async (user, chatId) => (await ctx.api("GET", `/api/chats/${chatId}/messages?limit=100`, { cookie: user.cookie })).json.data;
const chatRows = async (x, y) => (await ctx.db.query(
    "SELECT id FROM chats WHERE participant_one_id = LEAST($1::int, $2::int) AND participant_two_id = GREATEST($1::int, $2::int)", [x, y]
)).rows;

describe("Conversations", () => {
    let chat;

    test("creating a conversation returns 201 and stores the smaller id first", async () => {
        const res = await ctx.api("POST", "/api/chats", { cookie: B.cookie, body: { userId: A.id } });
        assert.equal(res.status, 201);
        chat = res.json.data.chat;
        assert.deepEqual(keysOf(chat), ["createdAt", "id", "isBlocked", "lastMessage", "otherParticipant"]);
        assert.deepEqual(keysOf(chat.otherParticipant), PUBLIC_USER_KEYS);
        assert.equal(chat.otherParticipant.id, A.id);
        assert.equal(chat.lastMessage, null);

        const { rows } = await ctx.db.query("SELECT participant_one_id AS p1, participant_two_id AS p2 FROM chats WHERE id = $1", [chat.id]);
        assert.deepEqual(rows[0], { p1: A.id, p2: B.id });
    });

    test("requesting the same conversation again (either side) returns 200 and the same chat", async () => {
        for (const [user, other] of [[B, A], [A, B]]) {
            const res = await ctx.api("POST", "/api/chats", { cookie: user.cookie, body: { userId: other.id } });
            assert.equal(res.status, 200);
            assert.equal(res.json.data.chat.id, chat.id);
            assert.equal(res.json.data.chat.otherParticipant.id, other.id);
        }
        assert.equal((await chatRows(A.id, B.id)).length, 1);
    });

    test("concurrent create requests never produce a duplicate", async () => {
        const results = await Promise.all([
            ...Array.from({ length: 6 }, () => ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: C.id } })),
            ...Array.from({ length: 6 }, () => ctx.api("POST", "/api/chats", { cookie: C.cookie, body: { userId: A.id } }))
        ]);
        const statuses = results.map((r) => r.status);
        assert.ok(statuses.every((s) => s === 200 || s === 201), statuses.join());
        assert.equal(statuses.filter((s) => s === 201).length, 1);
        assert.equal(new Set(results.map((r) => r.json.data.chat.id)).size, 1);
        assert.equal((await chatRows(A.id, C.id)).length, 1);
    });

    test("cannot chat with yourself or a nonexistent user", async () => {
        const self = await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: A.id } });
        assert.equal(self.status, 400);
        const missing = await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: 2147483647 } });
        assert.equal(missing.status, 404);
        assert.equal(errorCode(missing), "USER_NOT_FOUND");
    });

    test("messages: sending, history order, sender details, no leakage between chats", async () => {
        const m1 = (await send(A, chat.id, "  Hi B  ")).json.data.message;
        await pause(10);
        const m2 = (await send(B, chat.id, "Hi A")).json.data.message;
        await pause(10);
        const acChat = (await chatRows(A.id, C.id))[0].id;
        const mOther = (await send(C, acChat, "other chat")).json.data.message;

        assert.equal(m1.body, "Hi B");
        assert.deepEqual(keysOf(m1), ["body", "chatId", "createdAt", "id", "sender", "senderId", "sharedPost"]);
        assert.equal(m1.sharedPost, null);
        assert.deepEqual(keysOf(m1.sender), PUBLIC_USER_KEYS);

        const msgs = await history(B, chat.id);
        assert.deepEqual(msgs.map((m) => m.id), [m1.id, m2.id]);
        assert.ok(msgs.every((m) => m.chatId === chat.id && m.sender.id === m.senderId));
        assert.ok(!msgs.some((m) => m.id === mOther.id));
    });

    test("chat list: both users see it with the other participant and latest message, newest activity first", async () => {
        await pause(10);
        const latest = (await send(B, chat.id, "latest")).json.data.message;

        const forA = await ctx.api("GET", "/api/chats", { cookie: A.cookie });
        assert.equal(forA.json.data[0].id, chat.id, "most recently active chat first");
        assert.equal(forA.json.data[0].otherParticipant.id, B.id);
        assert.equal(forA.json.data[0].lastMessage.id, latest.id);
        assert.ok(forA.json.data[0].lastMessage.createdAt);

        const forB = await ctx.api("GET", "/api/chats", { cookie: B.cookie });
        assert.deepEqual(forB.json.data.map((c) => c.id), [chat.id]);
        assert.equal(forB.json.data[0].otherParticipant.id, A.id);
    });

    test("empty or missing message bodies are rejected and nothing is stored", async () => {
        const countBefore = (await history(A, chat.id)).length;
        for (const body of [{ body: "" }, { body: "   " }, {}, { body: 5 }]) {
            const res = await ctx.api("POST", `/api/chats/${chat.id}/messages`, { cookie: A.cookie, body });
            assert.equal(res.status, 400, JSON.stringify(body));
        }
        assert.equal((await history(A, chat.id)).length, countBefore);
    });
});

describe("Blocking", () => {
    let chat, historyBefore;

    test("setup: an existing conversation with history", async () => {
        chat = (await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: B.id } })).json.data.chat;
        historyBefore = await history(A, chat.id);
        assert.ok(historyBefore.length >= 2);
    });

    test("block: 201, duplicate 409, self 400, unknown 404, concurrent duplicates never 500", async () => {
        const res = await ctx.api("POST", `/api/blocks/${B.id}`, { cookie: A.cookie });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.block.user.id, B.id);
        assert.deepEqual(keysOf(res.json.data.block.user), PUBLIC_USER_KEYS);

        assert.equal(errorCode(await ctx.api("POST", `/api/blocks/${B.id}`, { cookie: A.cookie })), "ALREADY_BLOCKED");
        assert.equal((await ctx.api("POST", `/api/blocks/${A.id}`, { cookie: A.cookie })).status, 400);
        assert.equal((await ctx.api("POST", "/api/blocks/2147483647", { cookie: A.cookie })).status, 404);

        const burst = await Promise.all(Array.from({ length: 4 }, () => ctx.api("POST", `/api/blocks/${A.id}`, { cookie: C.cookie })));
        assert.deepEqual(burst.map((r) => r.status).sort(), [201, 409, 409, 409]);
        await ctx.api("DELETE", `/api/blocks/${A.id}`, { cookie: C.cookie });
    });

    test("GET /api/blocks lists only the caller's blocks", async () => {
        const a = await ctx.api("GET", "/api/blocks", { cookie: A.cookie });
        assert.deepEqual(a.json.data.map((b) => b.user.id), [B.id]);
        const b = await ctx.api("GET", "/api/blocks", { cookie: B.cookie });
        assert.deepEqual(b.json.data, []);
    });

    test("messaging is rejected in BOTH directions with 403 USER_BLOCKED", async () => {
        for (const user of [A, B]) {
            const res = await send(user, chat.id, "should not send");
            assert.equal(res.status, 403);
            assert.equal(errorCode(res), "USER_BLOCKED");
            assert.match(res.json.error.message, /blocked/i);
        }
        const start = await ctx.api("POST", "/api/chats", { cookie: B.cookie, body: { userId: A.id } });
        assert.equal(errorCode(start), "USER_BLOCKED");

        assert.deepEqual((await history(A, chat.id)).map((m) => m.id), historyBefore.map((m) => m.id), "nothing was stored");
    });

    test("history stays readable for both participants; chat shows isBlocked", async () => {
        for (const user of [A, B]) {
            assert.deepEqual((await history(user, chat.id)).map((m) => m.id), historyBefore.map((m) => m.id));
            const list = await ctx.api("GET", "/api/chats", { cookie: user.cookie });
            assert.equal(list.json.data.find((c) => c.id === chat.id).isBlocked, true);
        }
    });

    // Posts ARE hidden by a block: see blocks-posts.test.js.
    test("profiles are not hidden by a block", async () => {
        assert.equal((await ctx.api("GET", `/api/users/${A.id}`, { cookie: B.cookie })).status, 200);
        assert.equal((await ctx.api("GET", `/api/users/${B.id}`, { cookie: A.cookie })).json.data.user.isBlockedByMe, true);
    });

    test("the blocked user cannot lift the blocker's block", async () => {
        const res = await ctx.api("DELETE", `/api/blocks/${A.id}`, { cookie: B.cookie });
        assert.equal(res.status, 404);
        assert.equal(errorCode(res), "BLOCK_NOT_FOUND");
        assert.equal((await send(B, chat.id, "still blocked")).status, 403);
    });

    test("unblocking restores messaging in the same conversation; old messages intact", async () => {
        const res = await ctx.api("DELETE", `/api/blocks/${B.id}`, { cookie: A.cookie });
        assert.deepEqual(res.json.data, { userId: B.id, unblocked: true });
        assert.equal(errorCode(await ctx.api("DELETE", `/api/blocks/${B.id}`, { cookie: A.cookie })), "BLOCK_NOT_FOUND");

        const m = await send(B, chat.id, "back");
        assert.equal(m.status, 201);
        assert.equal(m.json.data.message.chatId, chat.id);

        const after = await history(A, chat.id);
        const key = (msg) => [msg.id, msg.body, msg.senderId, msg.createdAt].join("|");
        assert.deepEqual(after.slice(0, historyBefore.length).map(key), historyBefore.map(key));
        assert.equal(after.at(-1).body, "back");
        assert.equal((await chatRows(A.id, B.id)).length, 1);
    });

    test("recipient-side block also stops the sender", async () => {
        await ctx.api("POST", `/api/blocks/${A.id}`, { cookie: B.cookie });
        assert.equal((await send(A, chat.id, "nope")).status, 403);
        await ctx.api("DELETE", `/api/blocks/${A.id}`, { cookie: B.cookie });
        assert.equal((await send(A, chat.id, "yes")).status, 201);
    });
});

describe("No secrets in responses", () => {
    test("no password hash, token or token hash appears in any response from this file", () => {
        assert.deepEqual(ctx.findLeaks().map((l) => `${l.method} ${l.url}`), []);
    });
});
