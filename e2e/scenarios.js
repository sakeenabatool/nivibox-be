/*
 * Nivibox assignment scenarios 1-6 plus the PROFILE scenario (photo + name cooldown), run against the REAL backend and database.
 * Each user is a separate cookie jar, exactly like separate browsers.
 *
 * Usage (backend running):  npm run scenarios
 * Env overrides: E2E_API (default http://localhost:5000/api), DB_* (default: backend/.env)
 *
 * Creates users with emails nivibox.test.scn-*.<timestamp>@example.com and deletes
 * exactly those users at the end (ON DELETE CASCADE removes their content).
 */
const path = require("path");
const fs = require("fs");
// backend/.env.test wins over backend/.env; only a *_test database is accepted.
const dotenv = require(path.join(__dirname, "..", "node_modules", "dotenv"));
dotenv.config({ path: path.join(__dirname, "..", ".env.test"), quiet: true });
dotenv.config({ path: path.join(__dirname, "..", ".env"), quiet: true });
require(path.join(__dirname, "..", "scripts", "migrateTest")).assertTestDatabase(process.env.DB_NAME);
const { Client } = require("pg");

const API = process.env.E2E_API || "http://localhost:5000/api";
const STAMP = Date.now();
const PASSWORD = "Scenario-Password-123";
const BIG_ID = 2147483647; // valid integer id that never exists

const results = [];
const allBodies = [];
let current = "";

function scenario(name) { current = name; console.log(`\n${name}`); }
function record(name, ok, detail = "") {
    results.push({ scenario: current, name, ok, detail });
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `\n        ${detail}`}`);
}
async function check(name, fn) {
    try { await fn(); record(name, true); } catch (err) { record(name, false, err.message); }
}
function expect(cond, message) { if (!cond) throw new Error(message); }
function expectStatus(res, status, code) {
    const got = `${res.status}${res.body?.error ? " " + res.body.error.code : ""}`;
    expect(res.status === status && (!code || res.body?.error?.code === code), `expected ${status}${code ? " " + code : ""}, got ${got}`);
}

/** A user = a cookie jar. */
function makeUser(label) {
    return {
        label,
        name: `Scenario ${label} ${STAMP}`,
        email: `nivibox.test.scn-${label.toLowerCase()}.${STAMP}@example.com`,
        cookie: null,
        async call(method, url, body, extraHeaders = {}) {
            const headers = { ...extraHeaders };
            if (body !== undefined) headers["Content-Type"] = "application/json";
            if (this.cookie) headers.Cookie = this.cookie;
            const res = await fetch(API + url, { method, headers, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)) });
            const setCookie = res.headers.get("set-cookie");
            if (setCookie && setCookie.startsWith("nivibox_session=")) {
                const value = setCookie.split(";")[0];
                this.cookie = value === "nivibox_session=" ? null : value;
            }
            const text = await res.text();
            allBodies.push(text);
            let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
            return { status: res.status, body: json, setCookie };
        }
    };
}

(async () => {
    const db = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
    await db.connect();
    const q = async (sql, params) => (await db.query(sql, params)).rows;
    console.log(`API ${API}  database ${process.env.DB_NAME}`);

    const A = makeUser("A"), B = makeUser("B"), C = makeUser("C");
    const anon = makeUser("anon");
    const created = [];

    // ================================================================ 1
    scenario("SCENARIO 1: Authentication");
    for (const u of [A, B]) {
        await check(`Register user ${u.label} -> 201, session cookie, no password hash in response`, async () => {
            const r = await u.call("POST", "/auth/register", { name: u.name, email: u.email, password: PASSWORD });
            expectStatus(r, 201);
            expect(/HttpOnly/i.test(r.setCookie) && /SameSite=Lax/i.test(r.setCookie), "cookie flags missing");
            expect(!JSON.stringify(r.body).match(/password|hash/i), "response mentions password/hash");
            u.id = r.body.data.user.id;
            created.push(u.id);
            const rows = await q("SELECT password_hash FROM users WHERE id = $1", [u.id]);
            expect(/^\$2[aby]\$12\$/.test(rows[0].password_hash), "stored password is not a bcrypt hash");
        });
    }
    await check("Log in as user A -> 200 and a new session", async () => {
        A.cookie = null;
        const r = await A.call("POST", "/auth/login", { email: A.email, password: PASSWORD });
        expectStatus(r, 200);
        expect(r.body.data.user.id === A.id && A.cookie, "login did not return A / set cookie");
    });
    let oldCookie;
    await check("Access protected APIs while logged in -> 200", async () => {
        expectStatus(await A.call("GET", "/auth/me"), 200);
        expectStatus(await A.call("GET", "/posts"), 200);
        expectStatus(await A.call("GET", "/chats"), 200);
        oldCookie = A.cookie;
    });
    await check("Protected API without a session -> 401 UNAUTHENTICATED", async () => {
        expectStatus(await anon.call("GET", "/posts"), 401, "UNAUTHENTICATED");
    });
    await check("Log out -> 200, cookie cleared, session row deleted", async () => {
        const r = await A.call("POST", "/auth/logout");
        expectStatus(r, 200);
        expect(/nivibox_session=;/.test(r.setCookie), "cookie not cleared");
        const hash = require("crypto").createHash("sha256").update(oldCookie.split("=")[1]).digest("hex");
        expect((await q("SELECT count(*)::int n FROM sessions WHERE token_hash = $1", [hash]))[0].n === 0, "session row still exists");
    });
    await check("Reuse the OLD session cookie after logout -> 401 on every protected API", async () => {
        const replay = makeUser("replay"); replay.cookie = oldCookie;
        for (const url of ["/auth/me", "/posts", "/chats", "/blocks"]) expectStatus(await replay.call("GET", url), 401, "UNAUTHENTICATED");
        expectStatus(await replay.call("POST", "/posts", { title: "t", body: "b" }), 401, "UNAUTHENTICATED");
    });
    await check("Log A back in (for the next scenarios)", async () => {
        expectStatus(await A.call("POST", "/auth/login", { email: A.email, password: PASSWORD }), 200);
    });

    // ================================================================ 2
    scenario("SCENARIO 2: Posts and ownership");
    let postId;
    await check("A creates a post -> 201 and row owned by A", async () => {
        const r = await A.call("POST", "/posts", { title: `Scenario post ${STAMP}`, body: "Original body" });
        expectStatus(r, 201);
        postId = r.body.data.post.id;
        expect((await q("SELECT user_id FROM posts WHERE id = $1", [postId]))[0].user_id === A.id, "wrong owner");
    });
    await check("B sees the post in the feed and by id", async () => {
        const list = await B.call("GET", "/posts?limit=100");
        expect(list.body.data.some((p) => p.id === postId), "not in B's feed");
        const one = await B.call("GET", `/posts/${postId}`);
        expectStatus(one, 200);
        expect(one.body.data.post.author.id === A.id, "wrong author");
    });
    await check("B tries to edit A's post -> 403 FORBIDDEN, database unchanged", async () => {
        expectStatus(await B.call("PUT", `/posts/${postId}`, { title: "Hijacked", body: "Hijacked" }), 403, "FORBIDDEN");
        expect((await q("SELECT title FROM posts WHERE id = $1", [postId]))[0].title === `Scenario post ${STAMP}`, "post changed");
    });
    await check("B tries to delete A's post -> 403 FORBIDDEN, post still exists", async () => {
        expectStatus(await B.call("DELETE", `/posts/${postId}`), 403, "FORBIDDEN");
        expect((await q("SELECT count(*)::int n FROM posts WHERE id = $1", [postId]))[0].n === 1, "post deleted");
    });
    await check("A edits the post -> 200 and database updated", async () => {
        const r = await A.call("PUT", `/posts/${postId}`, { title: "Edited title", body: "Edited body" });
        expectStatus(r, 200);
        const row = (await q("SELECT title, body FROM posts WHERE id = $1", [postId]))[0];
        expect(row.title === "Edited title" && row.body === "Edited body", "not updated");
    });
    await check("A deletes the post -> 200, then GET returns 404 POST_NOT_FOUND", async () => {
        expectStatus(await A.call("DELETE", `/posts/${postId}`), 200);
        expectStatus(await B.call("GET", `/posts/${postId}`), 404, "POST_NOT_FOUND");
    });

    // ================================================================ 3
    scenario("SCENARIO 3: Comments and replies");
    let p1, p2, commentId, replyId;
    await check("A creates a post; B comments -> 201, top-level comment", async () => {
        p1 = (await A.call("POST", "/posts", { title: "Thread post", body: "Discuss" })).body.data.post.id;
        p2 = (await A.call("POST", "/posts", { title: "Other post", body: "Elsewhere" })).body.data.post.id;
        const r = await B.call("POST", `/posts/${p1}/comments`, { body: "B's comment" });
        expectStatus(r, 201);
        commentId = r.body.data.comment.id;
        const row = (await q("SELECT post_id, user_id, parent_comment_id FROM comments WHERE id = $1", [commentId]))[0];
        expect(row.post_id === p1 && row.user_id === B.id && row.parent_comment_id === null, "row wrong");
    });
    await check("A replies -> 201, stored with parent_comment_id = B's comment and the same post", async () => {
        const r = await A.call("POST", `/comments/${commentId}/replies`, { body: "A's reply", postId: p1 });
        expectStatus(r, 201);
        replyId = r.body.data.comment.id;
        const row = (await q("SELECT post_id, parent_comment_id FROM comments WHERE id = $1", [replyId]))[0];
        expect(row.parent_comment_id === commentId && row.post_id === p1, "reply row wrong");
    });
    await check("Reply appears under the correct parent and not as a top-level comment", async () => {
        const replies = await B.call("GET", `/comments/${commentId}/replies`);
        expect(replies.body.data.length === 1 && replies.body.data[0].id === replyId && replies.body.data[0].parentCommentId === commentId, "reply not under parent");
        const top = await B.call("GET", `/posts/${p1}/comments`);
        expect(top.body.data.map((c) => c.id).join() === String(commentId), "top-level list wrong");
        expect(top.body.data[0].replyCount === 1, "replyCount wrong");
        const post = await B.call("GET", `/posts/${p1}`);
        expect(post.body.data.post.commentCount === 2, "commentCount should include the reply");
    });
    await check("Invalid reply: parent belongs to another post -> 400 VALIDATION_ERROR, nothing stored", async () => {
        const before = (await q("SELECT count(*)::int n FROM comments WHERE post_id IN ($1, $2)", [p1, p2]))[0].n;
        expectStatus(await A.call("POST", `/comments/${commentId}/replies`, { body: "wrong post", postId: p2 }), 400, "VALIDATION_ERROR");
        expect((await q("SELECT count(*)::int n FROM comments WHERE post_id IN ($1, $2)", [p1, p2]))[0].n === before, "a row was stored");
    });
    await check("Invalid reply: parent comment does not exist -> 404 COMMENT_NOT_FOUND", async () => {
        expectStatus(await A.call("POST", `/comments/${BIG_ID}/replies`, { body: "orphan" }), 404, "COMMENT_NOT_FOUND");
    });
    await check("Invalid reply: empty body -> 400 VALIDATION_ERROR", async () => {
        expectStatus(await A.call("POST", `/comments/${commentId}/replies`, { body: "   " }), 400, "VALIDATION_ERROR");
    });
    await check("Database itself rejects a reply on a different post than its parent (fk_comments_parent_same_post)", async () => {
        await db.query("BEGIN");
        try {
            await db.query("INSERT INTO comments (post_id, user_id, body, parent_comment_id) VALUES ($1, $2, 'direct SQL', $3)", [p2, A.id, commentId]);
            throw new Error("INSERT was accepted");
        } catch (err) {
            expect(err.code === "23503" && err.constraint === "fk_comments_parent_same_post", `unexpected: ${err.code} ${err.constraint || err.message}`);
        } finally { await db.query("ROLLBACK"); }
    });
    await check("Database rejects a reply whose parent does not exist", async () => {
        await db.query("BEGIN");
        try {
            await db.query("INSERT INTO comments (post_id, user_id, body, parent_comment_id) VALUES ($1, $2, 'x', $3)", [p1, A.id, BIG_ID]);
            throw new Error("INSERT was accepted");
        } catch (err) {
            expect(err.code === "23503", `unexpected: ${err.code}`);
        } finally { await db.query("ROLLBACK"); }
    });
    await check("Ownership: A (post owner) cannot edit or delete B's comment -> 403", async () => {
        expectStatus(await A.call("PUT", `/comments/${commentId}`, { body: "edited by A" }), 403, "FORBIDDEN");
        expectStatus(await A.call("DELETE", `/comments/${commentId}`), 403, "FORBIDDEN");
    });
    await check("Ownership: B cannot edit or delete A's reply -> 403", async () => {
        expectStatus(await B.call("PUT", `/comments/${replyId}`, { body: "edited by B" }), 403, "FORBIDDEN");
        expectStatus(await B.call("DELETE", `/comments/${replyId}`), 403, "FORBIDDEN");
        expect((await q("SELECT body FROM comments WHERE id = $1", [replyId]))[0].body === "A's reply", "reply changed");
    });
    await check("Authors edit their own comment/reply -> 200", async () => {
        expectStatus(await B.call("PUT", `/comments/${commentId}`, { body: "B's comment (edited)" }), 200);
        expectStatus(await A.call("PUT", `/comments/${replyId}`, { body: "A's reply (edited)" }), 200);
    });
    await check("B deletes own comment -> 200, its reply is removed with it (deletedReplies = 1)", async () => {
        const r = await B.call("DELETE", `/comments/${commentId}`);
        expectStatus(r, 200);
        expect(r.body.data.deletedReplies === 1, `deletedReplies = ${r.body.data.deletedReplies}`);
        expect((await q("SELECT count(*)::int n FROM comments WHERE id IN ($1, $2)", [commentId, replyId]))[0].n === 0, "rows remain");
    });

    // ================================================================ 4
    scenario("SCENARIO 4: Chat");
    let chatId;
    const sent = [];
    await check("A starts a conversation with B -> 201, participants stored in order", async () => {
        const r = await A.call("POST", "/chats", { userId: B.id });
        expectStatus(r, 201);
        chatId = r.body.data.chat.id;
        const row = (await q("SELECT participant_one_id p1, participant_two_id p2 FROM chats WHERE id = $1", [chatId]))[0];
        expect(row.p1 === Math.min(A.id, B.id) && row.p2 === Math.max(A.id, B.id), "participants wrong");
    });
    await check("B opens the conversation: same chat (200, no duplicate), listed with A as the other participant", async () => {
        const r = await B.call("POST", "/chats", { userId: A.id });
        expectStatus(r, 200);
        expect(r.body.data.chat.id === chatId, "different chat returned");
        const list = await B.call("GET", "/chats");
        const chat = list.body.data.find((c) => c.id === chatId);
        expect(chat && chat.otherParticipant.id === A.id, "chat list wrong");
        expectStatus(await B.call("GET", `/chats/${chatId}/messages`), 200);
    });
    await check("Both users send messages alternately -> 201 each", async () => {
        const plan = [[A, "A1: hi B"], [B, "B1: hi A"], [A, "A2: how are you?"], [B, "B2: fine, thanks"]];
        for (const [u, text] of plan) {
            const r = await u.call("POST", `/chats/${chatId}/messages`, { body: text });
            expectStatus(r, 201);
            expect(r.body.data.message.senderId === u.id && r.body.data.message.chatId === chatId, "message fields wrong");
            sent.push({ id: r.body.data.message.id, sender: u.id, body: text });
        }
    });
    await check("Both users see the same messages, in sending order, with correct senders", async () => {
        for (const u of [A, B]) {
            const r = await u.call("GET", `/chats/${chatId}/messages`);
            const got = r.body.data.map((m) => `${m.id}:${m.senderId}:${m.body}`).join("|");
            const want = sent.map((m) => `${m.id}:${m.sender}:${m.body}`).join("|");
            expect(got === want, `${u.label} sees ${got}`);
        }
    });
    await check("Messages are only in this conversation (A-C chat stays empty; C cannot read or post in A-B)", async () => {
        const r = await C.call("POST", "/auth/register", { name: C.name, email: C.email, password: PASSWORD });
        expectStatus(r, 201);
        C.id = r.body.data.user.id; created.push(C.id);
        const ac = (await A.call("POST", "/chats", { userId: C.id })).body.data.chat.id;
        expect((await A.call("GET", `/chats/${ac}/messages`)).body.data.length === 0, "messages leaked into A-C chat");
        expectStatus(await C.call("GET", `/chats/${chatId}/messages`), 403, "NOT_CHAT_PARTICIPANT");
        expectStatus(await C.call("POST", `/chats/${chatId}/messages`, { body: "intruder" }), 403, "NOT_CHAT_PARTICIPANT");
        const list = await B.call("GET", "/chats");
        expect(list.body.data.find((c) => c.id === chatId).lastMessage.body === "B2: fine, thanks", "lastMessage wrong");
    });

    // ================================================================ 5
    scenario("SCENARIO 5: Blocking");
    await check("A blocks B -> 201, row in blocked_users; duplicate block -> 409 ALREADY_BLOCKED", async () => {
        expectStatus(await A.call("POST", `/blocks/${B.id}`), 201);
        expect((await q("SELECT count(*)::int n FROM blocked_users WHERE blocker_id = $1 AND blocked_id = $2", [A.id, B.id]))[0].n === 1, "no row");
        expectStatus(await A.call("POST", `/blocks/${B.id}`), 409, "ALREADY_BLOCKED");
    });
    await check("B tries to send a message -> 403 USER_BLOCKED, nothing stored", async () => {
        expectStatus(await B.call("POST", `/chats/${chatId}/messages`, { body: "are you there?" }), 403, "USER_BLOCKED");
        expect((await q("SELECT count(*)::int n FROM messages WHERE chat_id = $1", [chatId]))[0].n === 4, "message stored");
    });
    await check("Block works both ways: A (the blocker) cannot send either -> 403 USER_BLOCKED", async () => {
        expectStatus(await A.call("POST", `/chats/${chatId}/messages`, { body: "blocked" }), 403, "USER_BLOCKED");
    });
    await check("B cannot start a chat with A while blocked -> 403 USER_BLOCKED", async () => {
        expectStatus(await B.call("POST", "/chats", { userId: A.id }), 403, "USER_BLOCKED");
    });
    await check("History stays readable for both users while blocked", async () => {
        for (const u of [A, B]) expect((await u.call("GET", `/chats/${chatId}/messages`)).body.data.length === 4, `${u.label} lost history`);
    });
    await check("A unblocks B -> 200; unblocking again -> 404 BLOCK_NOT_FOUND", async () => {
        expectStatus(await A.call("DELETE", `/blocks/${B.id}`), 200);
        expectStatus(await A.call("DELETE", `/blocks/${B.id}`), 404, "BLOCK_NOT_FOUND");
    });
    await check("Messaging works again: B sends -> 201", async () => {
        const r = await B.call("POST", `/chats/${chatId}/messages`, { body: "B3: back again" });
        expectStatus(r, 201);
        sent.push({ id: r.body.data.message.id, sender: B.id, body: "B3: back again" });
    });
    await check("Old messages remain, unchanged and in order, followed by the new one", async () => {
        const r = await A.call("GET", `/chats/${chatId}/messages`);
        expect(r.body.data.map((m) => m.id).join() === sent.map((m) => m.id).join(), "history changed");
    });

    // ================================================================ 6
    scenario("SCENARIO 6: Invalid input");
    const fresh = makeUser("X");
    await check("Duplicate email (also in different letter case) -> 409 EMAIL_TAKEN", async () => {
        expectStatus(await fresh.call("POST", "/auth/register", { name: "Dup", email: A.email, password: PASSWORD }), 409, "EMAIL_TAKEN");
        expectStatus(await fresh.call("POST", "/auth/register", { name: "Dup", email: A.email.toUpperCase(), password: PASSWORD }), 409, "EMAIL_TAKEN");
    });
    await check("Missing fields on register/login -> 400 VALIDATION_ERROR with per-field details", async () => {
        const r = await fresh.call("POST", "/auth/register", {});
        expectStatus(r, 400, "VALIDATION_ERROR");
        const fields = (r.body.error.details || []).map((d) => d.field).sort().join();
        expect(fields === "email,name,password", `details: ${fields}`);
        expectStatus(await fresh.call("POST", "/auth/login", { email: A.email }), 400, "VALIDATION_ERROR");
    });
    await check("Invalid email -> 400 VALIDATION_ERROR", async () => {
        expectStatus(await fresh.call("POST", "/auth/register", { name: "X", email: "not-an-email", password: PASSWORD }), 400, "VALIDATION_ERROR");
    });
    await check("Short password -> 400; wrong password -> 401 INVALID_CREDENTIALS", async () => {
        expectStatus(await fresh.call("POST", "/auth/register", { name: "X", email: `nivibox.test.scn-x.${STAMP}@example.com`, password: "short" }), 400, "VALIDATION_ERROR");
        expectStatus(await fresh.call("POST", "/auth/login", { email: A.email, password: "wrong-password" }), 401, "INVALID_CREDENTIALS");
    });
    await check("Empty post (blank title / whitespace body / missing body) -> 400", async () => {
        expectStatus(await A.call("POST", "/posts", { title: "", body: "x" }), 400, "VALIDATION_ERROR");
        expectStatus(await A.call("POST", "/posts", { title: "x", body: "   " }), 400, "VALIDATION_ERROR");
        expectStatus(await A.call("POST", "/posts", { title: "x" }), 400, "VALIDATION_ERROR");
    });
    await check("Empty comment -> 400", async () => {
        expectStatus(await A.call("POST", `/posts/${p1}/comments`, { body: "" }), 400, "VALIDATION_ERROR");
        expectStatus(await A.call("POST", `/posts/${p1}/comments`, { body: " \n\t " }), 400, "VALIDATION_ERROR");
    });
    await check("Empty message -> 400", async () => {
        expectStatus(await A.call("POST", `/chats/${chatId}/messages`, { body: "   " }), 400, "VALIDATION_ERROR");
        expectStatus(await A.call("POST", `/chats/${chatId}/messages`, {}), 400, "VALIDATION_ERROR");
    });
    await check("Nonexistent post id -> 404 POST_NOT_FOUND (read, edit, comment)", async () => {
        expectStatus(await A.call("GET", `/posts/${BIG_ID}`), 404, "POST_NOT_FOUND");
        expectStatus(await A.call("PUT", `/posts/${BIG_ID}`, { title: "t", body: "b" }), 404, "POST_NOT_FOUND");
        expectStatus(await A.call("POST", `/posts/${BIG_ID}/comments`, { body: "x" }), 404, "POST_NOT_FOUND");
    });
    await check("Nonexistent user id -> 404 USER_NOT_FOUND (profile, posts, chat, block)", async () => {
        expectStatus(await A.call("GET", `/users/${BIG_ID}`), 404, "USER_NOT_FOUND");
        expectStatus(await A.call("GET", `/users/${BIG_ID}/posts`), 404, "USER_NOT_FOUND");
        expectStatus(await A.call("POST", "/chats", { userId: BIG_ID }), 404, "USER_NOT_FOUND");
        expectStatus(await A.call("POST", `/blocks/${BIG_ID}`), 404, "USER_NOT_FOUND");
    });
    await check("Malformed ids and JSON -> 400 (never 500)", async () => {
        expectStatus(await A.call("GET", "/posts/abc"), 400, "VALIDATION_ERROR");
        expectStatus(await A.call("GET", "/posts/-1"), 400, "VALIDATION_ERROR");
        expectStatus(await A.call("GET", "/posts/99999999999"), 400, "VALIDATION_ERROR");
        expectStatus(await A.call("POST", "/posts", "{bad json"), 400, "INVALID_JSON");
    });
    await check("Self-actions refused: chat with self / block self -> 400", async () => {
        expectStatus(await A.call("POST", "/chats", { userId: A.id }), 400);
        expectStatus(await A.call("POST", `/blocks/${A.id}`), 400);
    });
    await check("Unauthorized operations: no session -> 401; foreign Origin -> 403; non-participant -> 403", async () => {
        expectStatus(await anon.call("POST", `/posts/${p1}/comments`, { body: "x" }), 401, "UNAUTHENTICATED");
        expectStatus(await anon.call("POST", `/blocks/${A.id}`), 401, "UNAUTHENTICATED");
        expectStatus(await A.call("POST", "/posts", { title: "t", body: "b" }, { Origin: "https://evil.example" }), 403, "FORBIDDEN_ORIGIN");
        expectStatus(await C.call("GET", `/chats/${chatId}/messages`), 403, "NOT_CHAT_PARTICIPANT");
    });
    await check("Client-supplied identity is ignored (userId/authorId in body cannot impersonate)", async () => {
        const r = await B.call("POST", "/posts", { title: "Impersonation attempt", body: "x", userId: A.id, user_id: A.id, authorId: A.id });
        expectStatus(r, 201);
        expect(r.body.data.post.author.id === B.id, "post attributed to A");
    });
    await check("SQL injection attempt in search is treated as text (200, no error, no extra rows)", async () => {
        const r = await A.call("GET", `/users?search=${encodeURIComponent("' OR 1=1 --")}`);
        expectStatus(r, 200);
        expect(r.body.data.length === 0, "injection matched rows");
        const pct = await A.call("GET", "/users?search=%25");
        expect(pct.body.data.every((u) => u.name.includes("%")), "% treated as wildcard");
    });
    await check("Emails of other users are hidden; own email visible", async () => {
        expect((await A.call("GET", `/users/${B.id}`)).body.data.user.email === undefined, "B's email visible to A");
        expect((await A.call("GET", `/users/${A.id}`)).body.data.user.email === A.email, "own email missing");
    });
    await check("No response in this run contained a password hash, token hash or bcrypt string", async () => {
        const leaks = allBodies.filter((t) => /password_?hash|token_?hash|\$2[aby]\$/i.test(t));
        expect(leaks.length === 0, `${leaks.length} responses leaked`);
    });

    // ================================================================ 7
    scenario("PROFILE: Profile photo and name-change cooldown");
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=", "base64");
    const photoForm = (buffer, type = "image/png", name = "photo.png") => {
        const fd = new FormData();
        fd.append("photo", new Blob([buffer], { type }), name);
        return fd;
    };
    const upload = async (u, fd) => {
        const res = await fetch(API + "/users/me/photo", { method: "PUT", headers: u.cookie ? { Cookie: u.cookie } : {}, body: fd });
        const text = await res.text(); allBodies.push(text);
        let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, body: json };
    };
    const fetchPhoto = (u, url) => fetch(new URL(API).origin + url, { headers: u && u.cookie ? { Cookie: u.cookie } : {} });
    let firstPhoto, secondPhoto;

    await check("A user without a photo has avatarUrl null (the UI shows the default avatar)", async () => {
        expect((await B.call("GET", `/users/${A.id}`)).body.data.user.avatarUrl === null, "avatarUrl not null");
    });
    await check("A uploads a PNG -> 200; DB stores only key + metadata; the file is served to signed-in users", async () => {
        const r = await upload(A, photoForm(PNG));
        expectStatus(r, 200);
        firstPhoto = r.body.data.user.avatarUrl;
        const row = (await q("SELECT storage_key, mime_type, size_bytes FROM user_profile_photos WHERE user_id = $1", [A.id]))[0];
        expect(row && firstPhoto.endsWith("/" + row.storage_key) && row.mime_type === "image/png" && row.size_bytes === PNG.length, "metadata mismatch");
        const img = await fetchPhoto(B, firstPhoto);
        expect(img.status === 200 && img.headers.get("content-type") === "image/png", `served ${img.status} ${img.headers.get("content-type")}`);
        expect((await fetchPhoto(anon, firstPhoto)).status === 401, "photo served without a session");
    });
    await check("A's photo appears on A's posts and in B's chat list", async () => {
        const p = await A.call("POST", "/posts", { title: `Photo post ${STAMP}`, body: "x" });
        expect(p.body.data.post.author.avatarUrl === firstPhoto, "post author avatar");
        await B.call("POST", "/chats", { userId: A.id });
        const chats = await B.call("GET", "/chats");
        expect(chats.body.data.find((c) => c.otherParticipant.id === A.id).otherParticipant.avatarUrl === firstPhoto, "chat avatar");
    });
    await check("A replaces it with a JPEG -> new URL; the old file is gone (404)", async () => {
        const r = await upload(A, photoForm(JPEG, "image/jpeg", "me.jpg"));
        expectStatus(r, 200);
        secondPhoto = r.body.data.user.avatarUrl;
        expect(secondPhoto !== firstPhoto && secondPhoto.endsWith(".jpg"), "URL not replaced");
        expect((await fetchPhoto(A, firstPhoto)).status === 404, "old photo still served");
        expect((await fetchPhoto(A, secondPhoto)).status === 200, "new photo not served");
    });
    await check("Invalid uploads are rejected: text file 400, GIF 400, over 2 MB 413; photo unchanged", async () => {
        expectStatus(await upload(A, photoForm(Buffer.from("not an image"), "image/png", "fake.png")), 400, "VALIDATION_ERROR");
        expectStatus(await upload(A, photoForm(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"), "image/gif", "x.gif")), 400, "VALIDATION_ERROR");
        expectStatus(await upload(A, photoForm(Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]))), 413, "PAYLOAD_TOO_LARGE");
        expect((await A.call("GET", `/users/${A.id}`)).body.data.user.avatarUrl === secondPhoto, "photo changed by a rejected upload");
    });
    await check("Uploading without a session -> 401; there is no endpoint to set another user's photo", async () => {
        expectStatus(await upload(anon, photoForm(PNG)), 401, "UNAUTHENTICATED");
        const r = await fetch(`${API}/users/${A.id}/photo`, { method: "PUT", headers: { Cookie: B.cookie }, body: photoForm(PNG) });
        expect(r.status === 404, `got ${r.status}`);
    });
    await check("Registration is not a name change: new user may change at once; invalid names do not start a cooldown", async () => {
        expect((await B.call("GET", `/users/${B.id}`)).body.data.user.nameChangeAvailableAt === null, "cooldown at registration");
        expectStatus(await B.call("PATCH", "/users/me", { name: "   " }), 400, "VALIDATION_ERROR");
        expectStatus(await B.call("PATCH", "/users/me", { name: B.name }), 400, "VALIDATION_ERROR");
        expect((await q("SELECT count(*)::int n FROM user_name_changes WHERE user_id = $1", [B.id]))[0].n === 0, "history row from a failed change");
    });
    let nextAt;
    await check("B changes name -> 200; next eligible time is exactly 144 h after the stored timestamp", async () => {
        const r = await B.call("PATCH", "/users/me", { name: `${B.name} Renamed` });
        expectStatus(r, 200);
        nextAt = r.body.data.user.nameChangeAvailableAt;
        const row = (await q("SELECT changed_at FROM user_name_changes WHERE user_id = $1", [B.id]))[0];
        expect(Date.parse(nextAt) - row.changed_at.getTime() === 144 * 3600 * 1000, `nextAt ${nextAt} vs ${row.changed_at.toISOString()}`);
        B.name = r.body.data.user.name;
    });
    await check("A second change during the cooldown -> 429 NAME_CHANGE_COOLDOWN; the cooldown is not restarted", async () => {
        const r = await B.call("PATCH", "/users/me", { name: "Too soon" });
        expectStatus(r, 429, "NAME_CHANGE_COOLDOWN");
        expect(r.body.error.details[0].nextChangeAt === nextAt, "nextChangeAt moved");
        expect((await B.call("GET", `/users/${B.id}`)).body.data.user.nameChangeAvailableAt === nextAt, "profile cooldown moved");
        expect((await A.call("GET", `/users/${B.id}`)).body.data.user.nameChangeAvailableAt === undefined, "cooldown shown to another user");
    });

    // ================================================================ cleanup
    // Photo files live on disk (backend/uploads/avatars or UPLOAD_DIR), not in PostgreSQL.
    const { AVATAR_DIR } = require(path.join(__dirname, "..", "backend", "utils", "avatar"));
    for (const { storage_key: key } of await q("SELECT storage_key FROM user_profile_photos WHERE user_id = ANY($1::int[])", [created])) {
        fs.rmSync(path.join(AVATAR_DIR, path.basename(key)), { force: true });
    }
    const del = await db.query("DELETE FROM users WHERE id = ANY($1::int[]) AND email LIKE 'nivibox.test.scn-%' RETURNING id", [created]);
    await db.end();

    const passed = results.filter((r) => r.ok).length;
    console.log(`\nRESULT: ${passed}/${results.length} checks passed`);
    results.filter((r) => !r.ok).forEach((r) => console.log(`  FAILED [${r.scenario}] ${r.name}: ${r.detail}`));
    console.log(`Cleanup: deleted ${del.rowCount} scenario users (and, by cascade, their content).`);
    fs.mkdirSync(path.join(__dirname, "out"), { recursive: true });
    fs.writeFileSync(path.join(__dirname, "out", "scenarios.json"), JSON.stringify({ runAt: new Date().toISOString(), api: API, database: process.env.DB_NAME, passed, total: results.length, results }, null, 2));
    process.exit(passed === results.length ? 0 : 1);
})().catch((err) => { console.error("SCENARIO RUNNER ERROR:", err); process.exit(2); });
