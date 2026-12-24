/*
 * Nivibox end-to-end browser test (real Edge, real backend, real PostgreSQL).
 * Usage (from e2e/): npm install, start backend + frontend, then: npm test
 * Requires the backend on http://localhost:5000 and Vite on http://localhost:5173.
 */
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const backendDir = process.argv[2] || path.join(__dirname, "..");
const outDir = process.argv[3] || path.join(__dirname, "out");
// backend/.env.test first (it wins), then backend/.env for anything it leaves out.
// The browser test writes and deletes rows, so it only ever uses a *_test
// database: start the backend with `npm run start:e2e` (same .env.test).
const dotenv = require(path.join(backendDir, "node_modules", "dotenv"));
dotenv.config({ path: path.join(backendDir, ".env.test"), quiet: true });
dotenv.config({ path: path.join(backendDir, ".env"), quiet: true });
require(path.join(backendDir, "scripts", "migrateTest")).assertTestDatabase(process.env.DB_NAME);
const { Client } = require("pg");

const APP = "http://localhost:5173";
const API = process.env.E2E_API || "http://localhost:5000/api";
const API_ORIGIN = new URL(API).origin;
const STAMP = Date.now();
const PASSWORD = "E2e-Password-123";

const results = [];
const issues = { consoleErrors: [], pageErrors: [], failedRequests: [], unexpectedHttp: [], expectedHttp: [] };
const expected4xx = []; // { method, re, status, why }
const intentionallyAborted = new Set();

function expectHttp(method, re, status, why) { expected4xx.push({ method, re, status, why }); }
function isExpected(method, url, status) {
    return expected4xx.find((e) => e.method === method && e.re.test(url) && e.status === status);
}

async function step(name, fn) {
    const started = Date.now();
    try {
        await fn();
        results.push({ name, ok: true, ms: Date.now() - started });
        console.log(`  PASS  ${name}`);
    } catch (err) {
        results.push({ name, ok: false, error: err.message.split("\n")[0] });
        console.log(`  FAIL  ${name}\n        ${err.message.split("\n")[0]}`);
        for (const [label, page] of Object.entries(pages)) {
            await page.screenshot({ path: path.join(outDir, `fail-${results.length}-${label}.png`), fullPage: true }).catch(() => {});
        }
    }
}
function check(cond, message) { if (!cond) throw new Error(message); }

const pages = {};

function instrument(label, page) {
    page.on("console", (msg) => {
        if (msg.type() !== "error" && msg.type() !== "warning") return;
        const text = msg.text();
        const url = msg.location()?.url || "";
        // Browsers log every 4xx/5xx fetch as "Failed to load resource". Those are
        // judged by the HTTP check below (expected vs unexpected), not here.
        if (/Failed to load resource/.test(text)) return;
        issues.consoleErrors.push(`[${label}] ${msg.type()}: ${text} ${url}`);
    });
    page.on("pageerror", (err) => issues.pageErrors.push(`[${label}] ${err.message}`));
    page.on("requestfailed", (req) => {
        const failure = req.failure()?.errorText || "";
        if (intentionallyAborted.has(req.url())) return;
        // A poll/fetch cancelled because the page navigated away is not a defect.
        if (/ERR_ABORTED|NS_BINDING_ABORTED/.test(failure)) return;
        issues.failedRequests.push(`[${label}] ${req.method()} ${req.url()} ${failure}`);
    });
    page.on("response", (res) => {
        const status = res.status();
        if (status < 400) return;
        const req = res.request();
        const match = isExpected(req.method(), res.url(), status);
        const line = `[${label}] ${req.method()} ${res.url().replace(API, "/api")} -> ${status}`;
        if (match) issues.expectedHttp.push(`${line} (${match.why})`);
        else issues.unexpectedHttp.push(line);
    });
    page.on("dialog", (dialog) => dialog.accept());
}

(async () => {
    fs.mkdirSync(outDir, { recursive: true });
    const db = new Client({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
    await db.connect();
    const q = async (sql, params) => (await db.query(sql, params)).rows;

    let browser;
    try {
        browser = await chromium.launch({ channel: "msedge", headless: true });
    } catch {
        browser = await chromium.launch({ executablePath: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", headless: true });
    }
    console.log(`Browser: ${browser.version()}`);

    const users = {};
    for (const label of ["A", "B", "C"]) {
        const context = await browser.newContext({ viewport: { width: 1100, height: 900 } });
        const page = await context.newPage();
        instrument(label, page);
        pages[label] = page;
        users[label] = {
            context, page,
            name: `E2E ${label} ${STAMP}`,
            email: `nivibox.test.e2e-${label.toLowerCase()}.${STAMP}@example.com`
        };
    }
    const { A, B, C } = users;

    // Logged-out visitors: /auth/me answers 401 by design.
    expectHttp("GET", /\/api\/auth\/me$/, 401, "not logged in yet / after logout");

    // ------------------------------------------------------------------ AUTH
    console.log("\n[Authentication]");

    await step("Protected route redirects an unauthenticated visitor to /login", async () => {
        await A.page.goto(`${APP}/chats`);
        await A.page.waitForURL(/\/login$/, { timeout: 10000 });
        await A.page.getByRole("heading", { name: "Log in" }).waitFor();
    });

    for (const label of ["A", "B", "C"]) {
        const u = users[label];
        await step(`Register user ${label} through the form -> lands on Feed, row exists in DB`, async () => {
            await u.page.goto(`${APP}/login`);
            await u.page.getByRole("link", { name: "Create one" }).click();
            await u.page.waitForURL(/\/register$/);
            await u.page.getByLabel("Name").fill(u.name);
            await u.page.getByLabel("Email").fill(u.email);
            await u.page.getByLabel(/Password/).fill(PASSWORD);
            await u.page.getByRole("button", { name: "Create account" }).click();
            await u.page.getByRole("heading", { name: "Feed" }).waitFor({ timeout: 10000 });
            await u.page.getByRole("link", { name: u.name }).waitFor();

            const rows = await q("SELECT id, password_hash FROM users WHERE email = $1", [u.email]);
            check(rows.length === 1, "user row not created");
            check(/^\$2[aby]\$12\$/.test(rows[0].password_hash), "password not bcrypt-hashed");
            u.id = rows[0].id;
        });
    }

    await step("Session cookie is HttpOnly + SameSite=Lax, invisible to JS, nothing in localStorage", async () => {
        const cookies = await A.context.cookies(API_ORIGIN);
        const session = cookies.find((c) => c.name === "nivibox_session");
        check(session, "no nivibox_session cookie");
        check(session.httpOnly === true, "cookie is not HttpOnly");
        check(session.sameSite === "Lax", `sameSite is ${session.sameSite}`);
        const jsView = await A.page.evaluate(() => ({ cookie: document.cookie, ls: Object.keys(localStorage), ss: Object.keys(sessionStorage) }));
        check(!jsView.cookie.includes("nivibox_session"), "token readable from document.cookie");
        check(jsView.ls.length === 0 && jsView.ss.length === 0, `storage not empty: ${JSON.stringify(jsView)}`);
    });

    await step("Duplicate email shows the API's 409 message on the register form", async () => {
        expectHttp("POST", /\/api\/auth\/register$/, 409, "duplicate email (intentional)");
        const ctx = await browser.newContext();
        const p = await ctx.newPage();
        instrument("dup", p);
        pages.dup = p;
        await p.goto(`${APP}/register`);
        await p.getByLabel("Name").fill("Dup");
        await p.getByLabel("Email").fill(A.email.toUpperCase());
        await p.getByLabel(/Password/).fill(PASSWORD);
        await p.getByRole("button", { name: "Create account" }).click();
        await p.getByText("An account with this email already exists").waitFor({ timeout: 10000 });
        check(/\/register$/.test(p.url()), "should stay on register");
        delete pages.dup;
        await ctx.close();
    });

    await step("Wrong password shows a clear error; correct login sets the cookie and opens the feed", async () => {
        expectHttp("POST", /\/api\/auth\/login$/, 401, "wrong password (intentional)");
        const ctx = await browser.newContext();
        const p = await ctx.newPage();
        instrument("login", p);
        pages.login = p;
        await p.goto(`${APP}/login`);
        await p.getByLabel("Email").fill(A.email);
        await p.getByLabel("Password").fill("not-the-password");
        await p.getByRole("button", { name: "Log in" }).click();
        await p.getByText("Invalid email or password").waitFor({ timeout: 10000 });

        await p.getByLabel("Password").fill(PASSWORD);
        await p.getByRole("button", { name: "Log in" }).click();
        await p.getByRole("heading", { name: "Feed" }).waitFor({ timeout: 10000 });
        const cookies = await ctx.cookies(API_ORIGIN);
        check(cookies.some((c) => c.name === "nivibox_session" && c.httpOnly), "login did not set the HttpOnly cookie");
        delete pages.login;
        await ctx.close();
    });

    await step("Refreshing the page keeps the user logged in (GET /auth/me restores it)", async () => {
        await A.page.goto(`${APP}/users`);
        await A.page.getByRole("heading", { name: "People" }).waitFor();
        const meResponse = A.page.waitForResponse((r) => r.url().endsWith("/api/auth/me"));
        await A.page.reload();
        const me = await meResponse;
        check(me.status() === 200, `/auth/me returned ${me.status()}`);
        const body = await me.json();
        check(body.data.user.id === A.id, "/auth/me returned a different user");
        await A.page.getByRole("heading", { name: "People" }).waitFor();
        check(/\/users$/.test(A.page.url()), "was redirected away after refresh");
        await A.page.getByRole("link", { name: A.name }).waitFor();
    });

    // ------------------------------------------------------------------ MODERATION (Assignment 9)
    // Tests never call OpenAI, so automated moderation is off and every new
    // post and comment waits in pending_review for an admin, exactly as in the
    // real app without an AI key. User C acts as the admin: the role is set in
    // the TEST database (registration can never create an admin), and approval
    // goes through the real admin API / review page.
    const adminCookie = async () => {
        const cookie = (await C.context.cookies(API_ORIGIN)).find((c) => c.name === "nivibox_session");
        return `nivibox_session=${cookie.value}`;
    };
    async function approve(type, id) {
        const res = await fetch(`${API}/admin/moderation/${type}/${id}/decision`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Origin: APP, Cookie: await adminCookie() },
            body: JSON.stringify({ decision: "approved" })
        });
        check(res.status === 200, `admin approval of ${type} ${id} failed (${res.status})`);
    }
    /** Approves every pending post and comment written by the E2E users A and B. */
    async function approvePending() {
        const authors = [A.id, B.id];
        for (const { id } of await q("SELECT id FROM posts WHERE moderation_status = 'pending_review' AND user_id = ANY($1::int[])", [authors])) {
            await approve("post", id);
        }
        for (const { id } of await q("SELECT id FROM comments WHERE moderation_status = 'pending_review' AND user_id = ANY($1::int[]) ORDER BY id", [authors])) {
            await approve("comment", id);
        }
    }

    await step("User C is made an admin in the test database; the admin API accepts C and refuses A", async () => {
        await q("UPDATE users SET role = 'admin' WHERE id = $1", [C.id]);
        const asAdmin = await fetch(`${API}/admin/moderation/queue`, { headers: { Cookie: await adminCookie() } });
        check(asAdmin.status === 200, `admin queue answered ${asAdmin.status}`);
        expectHttp("GET", /\/api\/admin\/moderation\/queue/, 403, "ordinary user calls the admin API (intentional)");
        const asUser = await A.page.evaluate(async (api) => (await fetch(`${api}/admin/moderation/queue`, { credentials: "include" })).status, API);
        check(asUser === 403, `ordinary user got ${asUser} from the admin API`);
    });

    // ------------------------------------------------------------------ POSTS
    console.log("\n[Posts]");
    let postId;
    const title = `Hello from A ${STAMP}`;

    await step("Feed shows a loading state, then exactly the 20 newest posts from PostgreSQL (or the empty state)", async () => {
        // Delay (not alter) the real response so the loading state is observable.
        await A.page.route("**/api/posts?*", async (route) => { await new Promise((r) => setTimeout(r, 800)); await route.continue().catch(() => {}); });
        await A.page.goto(`${APP}/`);
        await A.page.getByText("Loading posts…").waitFor({ timeout: 5000 });
        await A.page.locator("article.post-card, .state-empty").first().waitFor({ timeout: 10000 });
        await A.page.unroute("**/api/posts?*");
        const newest = (await q("SELECT id FROM posts ORDER BY created_at DESC, id DESC LIMIT 20")).map((r) => r.id);
        const rendered = (await A.page.locator("article.post-card").evaluateAll((els) => els.map((e) => Number(e.dataset.postId))));
        if (newest.length === 0) {
            await A.page.getByText("No posts yet. Write the first one above.").waitFor();
        } else {
            check(JSON.stringify(rendered) === JSON.stringify(newest), `feed ${rendered} != database ${newest}`);
        }
    });

    await step("Creating a post adds it to the top of the feed and clears the form", async () => {
        await A.page.getByLabel("Post title").fill(title);
        await A.page.getByLabel("Post body").fill("My first E2E post");
        await A.page.getByRole("button", { name: "Publish" }).click();
        const first = A.page.locator("article.post-card").first();
        await first.getByRole("heading", { name: title }).waitFor({ timeout: 10000 });
        check(await A.page.getByLabel("Post title").inputValue() === "", "title not cleared");
        check(await A.page.getByLabel("Post body").inputValue() === "", "body not cleared");
        const rows = await q("SELECT id, user_id FROM posts WHERE title = $1", [title]);
        check(rows.length === 1 && rows[0].user_id === A.id, "post row missing or wrong author");
        postId = rows[0].id;
    });

    await step("Editing a post updates the card and the database", async () => {
        const card = A.page.locator(`article[data-post-id="${postId}"]`);
        await card.getByRole("button", { name: "Edit" }).click();
        await card.getByLabel("Post title").fill(`${title} (edited)`);
        await card.getByRole("button", { name: "Save changes" }).click();
        await card.getByRole("heading", { name: `${title} (edited)` }).waitFor({ timeout: 10000 });
        const rows = await q("SELECT title FROM posts WHERE id = $1", [postId]);
        check(rows[0].title === `${title} (edited)`, "DB not updated");
    });

    await step("Without AI moderation the post waits for review; the admin approves it on the Review queue page", async () => {
        check((await q("SELECT moderation_status FROM posts WHERE id = $1", [postId]))[0].moderation_status === "pending_review",
            "post was published without review");
        await C.page.goto(`${APP}/admin/review`);
        await C.page.getByRole("heading", { name: "Review queue" }).waitFor({ timeout: 10000 });
        const item = C.page.locator(`li[data-review="post-${postId}"]`);
        await item.getByRole("button", { name: "Approve" }).click();
        await item.waitFor({ state: "detached", timeout: 10000 });
        const rows = await q("SELECT moderation_status, reviewed_by FROM posts WHERE id = $1", [postId]);
        check(rows[0].moderation_status === "published" && rows[0].reviewed_by === C.id, "post not published by the admin");
    });

    await step("Another user sees the post without Edit/Delete; a direct API edit is refused (403)", async () => {
        await B.page.goto(`${APP}/`);
        const card = B.page.locator(`article[data-post-id="${postId}"]`);
        await card.waitFor({ timeout: 10000 });
        check(await card.getByRole("button", { name: "Edit" }).count() === 0, "B sees Edit on A's post");
        check(await card.getByRole("button", { name: "Delete" }).count() === 0, "B sees Delete on A's post");

        expectHttp("PUT", new RegExp(`/api/posts/${postId}$`), 403, "B tries to edit A's post via API (intentional)");
        expectHttp("DELETE", new RegExp(`/api/posts/${postId}$`), 403, "B tries to delete A's post via API (intentional)");
        const statuses = await B.page.evaluate(async ({ api, id }) => {
            const put = await fetch(`${api}/posts/${id}`, { method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "hijack", body: "hijack" }) });
            const del = await fetch(`${api}/posts/${id}`, { method: "DELETE", credentials: "include" });
            return [put.status, del.status];
        }, { api: API, id: postId });
        check(statuses[0] === 403 && statuses[1] === 403, `expected 403/403, got ${statuses}`);
        const rows = await q("SELECT title FROM posts WHERE id = $1", [postId]);
        check(rows[0].title === `${title} (edited)`, "post was changed by B");
    });

    // ------------------------------------------------------------------ COMMENTS
    console.log("\n[Comments and replies]");
    let commentId, replyId;

    await step("Post page shows the empty comments state, then a new comment appears and the form clears", async () => {
        await B.page.locator(`article[data-post-id="${postId}"]`).getByRole("link", { name: /edited/ }).click();
        await B.page.waitForURL(new RegExp(`/posts/${postId}$`));
        await B.page.getByText("No comments yet. Be the first to comment.").waitFor({ timeout: 10000 });
        await B.page.getByLabel("New comment").fill("Nice post, A!");
        await B.page.getByRole("button", { name: "Comment", exact: true }).click();
        await B.page.locator("li.comment").getByText("Nice post, A!").waitFor({ timeout: 10000 });
        check(await B.page.getByLabel("New comment").inputValue() === "", "comment form not cleared");
        await B.page.getByText("1 comment", { exact: true }).waitFor();
        const rows = await q("SELECT id, post_id, user_id, parent_comment_id FROM comments WHERE body = 'Nice post, A!' AND post_id = $1", [postId]);
        check(rows.length === 1 && rows[0].user_id === B.id && rows[0].parent_comment_id === null, "comment row wrong");
        commentId = rows[0].id;
    });

    await step("Comments load under the correct post (a second post shows none of them)", async () => {
        await B.page.goto(`${APP}/`);
        await B.page.getByLabel("Post title").fill(`B's other post ${STAMP}`);
        await B.page.getByLabel("Post body").fill("No comments here");
        await B.page.getByRole("button", { name: "Publish" }).click();
        await B.page.getByRole("heading", { name: `B's other post ${STAMP}` }).waitFor({ timeout: 10000 });
        const other = await q("SELECT id FROM posts WHERE title = $1", [`B's other post ${STAMP}`]);
        await B.page.goto(`${APP}/posts/${other[0].id}`);
        await B.page.getByRole("heading", { name: "Comments" }).waitFor();
        await B.page.waitForLoadState("networkidle");
        check(await B.page.getByText("Nice post, A!").count() === 0, "comment leaked onto another post");
    });

    await step("A replies to B's comment; the reply appears underneath that parent", async () => {
        await approvePending();
        await A.page.goto(`${APP}/posts/${postId}`);
        const parent = A.page.locator(`li.comment[data-comment-id="${commentId}"]`);
        await parent.waitFor({ timeout: 10000 });
        check(await parent.locator(":scope > .comment-box").getByRole("button", { name: "Edit" }).count() === 0, "A sees Edit on B's comment");
        check(await parent.locator(":scope > .comment-box").getByRole("button", { name: "Delete" }).count() === 0, "A sees Delete on B's comment");
        await parent.getByRole("button", { name: "Reply" }).first().click();
        await parent.getByLabel("Reply").fill("Thanks, B!");
        await parent.getByRole("button", { name: "Reply", exact: true }).last().click();
        await parent.locator(".replies li.comment").getByText("Thanks, B!").waitFor({ timeout: 10000 });
        const rows = await q("SELECT id, parent_comment_id, post_id FROM comments WHERE body = 'Thanks, B!'");
        check(rows.length === 1 && rows[0].parent_comment_id === commentId && rows[0].post_id === postId, "reply row wrong");
        replyId = rows[0].id;
        await A.page.getByText("2 comments", { exact: true }).waitFor();
    });

    await step("After reload, replies are hidden behind 'View replies (1)' and load under the right parent", async () => {
        await approvePending();
        await B.page.goto(`${APP}/posts/${postId}`);
        const parent = B.page.locator(`li.comment[data-comment-id="${commentId}"]`);
        await parent.getByRole("button", { name: "View replies (1)" }).click();
        const reply = parent.locator(`.replies li.comment[data-comment-id="${replyId}"]`);
        await reply.getByText("Thanks, B!").waitFor({ timeout: 10000 });
        check(await B.page.locator(`ul.comment-list > li.comment[data-comment-id="${replyId}"]`).count() === 1, "reply rendered once");
        check(await B.page.locator(`section.comments > ul.comment-list > li[data-comment-id="${replyId}"]`).count() === 0, "reply shown as top-level comment");
    });

    await step("Author edits their comment", async () => {
        const parentBox = B.page.locator(`li.comment[data-comment-id="${commentId}"] > .comment-box`);
        await parentBox.getByRole("button", { name: "Edit" }).click();
        await parentBox.getByLabel("Edit comment").fill("Nice post, A! (edited)");
        await parentBox.getByRole("button", { name: "Save" }).click();
        // The mention editor mirrors typed text, so wait for the editor to close first.
        await parentBox.getByLabel("Edit comment").waitFor({ state: "detached", timeout: 10000 });
        await parentBox.getByText("Nice post, A! (edited)", { exact: true }).first().waitFor({ timeout: 10000 });
        const rows = await q("SELECT body FROM comments WHERE id = $1", [commentId]);
        check(rows[0].body === "Nice post, A! (edited)", "DB not updated");
    });

    await step("Non-author editing/deleting a comment via API is refused (403)", async () => {
        await approvePending();   // the edit sent the comment back to review; hidden content answers 404
        expectHttp("PUT", new RegExp(`/api/comments/${commentId}$`), 403, "A edits B's comment via API (intentional)");
        expectHttp("DELETE", new RegExp(`/api/comments/${replyId}$`), 403, "B deletes A's reply via API (intentional)");
        const s1 = await A.page.evaluate(async ({ api, id }) => (await fetch(`${api}/comments/${id}`, { method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: "Hijacked by another user" }) })).status, { api: API, id: commentId });
        const s2 = await B.page.evaluate(async ({ api, id }) => (await fetch(`${api}/comments/${id}`, { method: "DELETE", credentials: "include" })).status, { api: API, id: replyId });
        check(s1 === 403 && s2 === 403, `expected 403/403, got ${s1}/${s2}`);
    });

    await step("Author deletes their reply; it disappears and the count updates", async () => {
        await approvePending();
        await A.page.goto(`${APP}/posts/${postId}`);
        const parent = A.page.locator(`li.comment[data-comment-id="${commentId}"]`);
        await parent.getByRole("button", { name: "View replies (1)" }).click();
        const reply = parent.locator(`li.comment[data-comment-id="${replyId}"]`);
        await reply.getByRole("button", { name: "Delete" }).click();
        await reply.waitFor({ state: "detached", timeout: 10000 });
        await A.page.getByText("1 comment", { exact: true }).waitFor();
        check((await q("SELECT count(*)::int n FROM comments WHERE id = $1", [replyId]))[0].n === 0, "reply still in DB");
    });

    await step("Author deletes their comment; the empty state returns", async () => {
        await B.page.goto(`${APP}/posts/${postId}`);
        await B.page.locator(`li.comment[data-comment-id="${commentId}"] > .comment-box`).getByRole("button", { name: "Delete" }).click();
        await B.page.getByText("No comments yet. Be the first to comment.").waitFor({ timeout: 10000 });
        await B.page.getByText("0 comments", { exact: true }).waitFor();
    });

    // ------------------------------------------------------------------ CHATS
    console.log("\n[Chats]");
    let chatId;

    await step("People page: search finds B; profile hides B's email; Message opens a chat", async () => {
        await A.page.goto(`${APP}/users`);
        await A.page.getByLabel("Search people by name").fill(B.name);
        await A.page.getByRole("button", { name: "Search" }).click();
        await A.page.getByRole("link", { name: B.name }).click();
        await A.page.getByRole("heading", { name: B.name, exact: true }).waitFor({ timeout: 10000 });
        check(await A.page.getByText(B.email).count() === 0, "B's email visible to A");
        await A.page.getByRole("button", { name: "Message" }).click();
        await A.page.waitForURL(/\/chats\/\d+$/, { timeout: 10000 });
        chatId = Number(A.page.url().split("/").pop());
        await A.page.getByRole("heading", { name: B.name, exact: true }).waitFor();
        await A.page.getByText("No messages yet. Say hello!").waitFor();
        const rows = await q("SELECT participant_one_id p1, participant_two_id p2 FROM chats WHERE id = $1", [chatId]);
        check(rows[0].p1 === Math.min(A.id, B.id) && rows[0].p2 === Math.max(A.id, B.id), "chat participants wrong");
    });

    await step("Own profile shows own email", async () => {
        await B.page.goto(`${APP}/users/${B.id}`);
        await B.page.getByText(`Your email: ${B.email}`).waitFor({ timeout: 10000 });
    });

    // ------------------------------------------------------------------ PROFILE PHOTO
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
    const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=", "base64");
    const photoKey = async (id) => (await q("SELECT storage_key FROM user_profile_photos WHERE user_id = $1", [id]))[0]?.storage_key;
    /** The <img> avatar matching `key` has actually loaded (the browser sent the session cookie). */
    async function imageLoaded(page, selector, key) {
        const img = page.locator(`${selector} img.avatar[src$="${key}"]`).first();
        await img.waitFor({ timeout: 10000 });
        await page.waitForFunction((el) => el.complete && el.naturalWidth > 0, await img.elementHandle(), { timeout: 10000 });
    }
    let firstKey;

    await step("Without a photo, the profile and navbar show the default avatar; settings appear only on your own profile", async () => {
        await B.page.locator(".profile-head [data-default-avatar]").waitFor({ timeout: 10000 });
        check(await B.page.locator(".navbar [data-default-avatar]").count() === 1, "navbar default avatar missing");
        await B.page.getByRole("heading", { name: "Account settings" }).waitFor();
        await A.page.goto(`${APP}/users/${B.id}`);
        await A.page.getByRole("heading", { name: B.name, exact: true }).waitFor({ timeout: 10000 });
        check(await A.page.getByRole("heading", { name: "Account settings" }).count() === 0, "settings shown on someone else's profile");
        check(await A.page.locator("#photo-input, #name-input").count() === 0, "photo/name inputs on someone else's profile");
        await A.page.goto(`${APP}/chats/${chatId}`);
        await A.page.getByLabel("Message").waitFor({ timeout: 10000 });
    });

    await step("Invalid photos are rejected with a clear error (browser check, then the server's check); nothing is stored", async () => {
        await B.page.locator("#photo-input").setInputFiles({ name: "anim.gif", mimeType: "image/gif", buffer: Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64") });
        await B.page.getByText("The photo must be a JPEG, PNG or WebP image.").waitFor({ timeout: 5000 });
        check(await B.page.getByRole("button", { name: "Upload photo" }).isDisabled(), "upload enabled for an invalid file");

        // Claims to be a PNG, so it passes the browser hint; the server inspects the bytes.
        expectHttp("PUT", /\/api\/users\/me\/photo$/, 400, "text file disguised as PNG (intentional)");
        await B.page.locator("#photo-input").setInputFiles({ name: "fake.png", mimeType: "image/png", buffer: Buffer.from("this is not an image") });
        await B.page.getByRole("button", { name: "Upload photo" }).click();
        await B.page.locator(".settings .field-error").getByText("JPEG, PNG or WebP").waitFor({ timeout: 10000 });
        check(await photoKey(B.id) === undefined, "a rejected file was stored");

        await B.page.locator("#photo-input").setInputFiles({ name: "big.png", mimeType: "image/png", buffer: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]) });
        await B.page.getByText("The photo must be 2 MB or smaller.").waitFor({ timeout: 5000 });
    });

    await step("Uploading a PNG shows it on the profile and in the navbar; the row holds only key + metadata", async () => {
        await B.page.locator("#photo-input").setInputFiles({ name: "me.png", mimeType: "image/png", buffer: PNG });
        await B.page.getByRole("button", { name: "Upload photo" }).click();
        await B.page.getByText("Your photo has been uploaded.").waitFor({ timeout: 10000 });
        firstKey = await photoKey(B.id);
        check(/^[0-9a-f-]{36}\.png$/.test(firstKey || ""), `stored key ${firstKey}`);
        await imageLoaded(B.page, ".profile-head", firstKey);
        await imageLoaded(B.page, ".navbar", firstKey);
        check(await B.page.locator(".navbar [data-default-avatar]").count() === 0, "navbar still shows the default avatar");
        await B.page.reload();
        await imageLoaded(B.page, ".profile-head", firstKey);
    });

    await step("Replacing the photo shows the new one everywhere and deletes the old file", async () => {
        await B.page.locator("#photo-input").setInputFiles({ name: "me.jpg", mimeType: "image/jpeg", buffer: JPEG });
        await B.page.getByRole("button", { name: "Replace photo" }).click();
        await B.page.getByText("Your photo has been replaced.").waitFor({ timeout: 10000 });
        const newKey = await photoKey(B.id);
        check(newKey && newKey !== firstKey && newKey.endsWith(".jpg"), `key not replaced: ${newKey}`);
        await imageLoaded(B.page, ".profile-head", newKey);
        await imageLoaded(B.page, ".navbar", newKey);
        const cookie = (await B.context.cookies(API_ORIGIN)).find((c) => c.name === "nivibox_session");
        const old = await fetch(`${API_ORIGIN}/api/uploads/avatars/${firstKey}`, { headers: { Cookie: `nivibox_session=${cookie.value}` } });
        check(old.status === 404, `old photo still served (${old.status})`);
        firstKey = newKey;
    });

    await step("Other users see the photo next to B's name: People card, chat header, chat list", async () => {
        await A.page.goto(`${APP}/users`);
        await A.page.getByLabel("Search people by name").fill(B.name);
        await A.page.getByRole("button", { name: "Search" }).click();
        await imageLoaded(A.page, ".user-card", firstKey);
        await A.page.goto(`${APP}/chats`);
        await imageLoaded(A.page, `.chat-row[data-chat-id="${chatId}"]`, firstKey);
        await A.page.goto(`${APP}/chats/${chatId}`);
        await imageLoaded(A.page, ".chat-title", firstKey);
        check(await A.page.locator(".chat-title [data-default-avatar], .user-card [data-default-avatar]").count() === 0, "default avatar shown instead");
    });

    await step("Sending a message shows it in the conversation and clears the input", async () => {
        await A.page.getByLabel("Message").fill("Hi B, this is A");
        await A.page.getByRole("button", { name: "Send" }).click();
        await A.page.locator(".message.mine").getByText("Hi B, this is A").waitFor({ timeout: 10000 });
        check(await A.page.getByLabel("Message").inputValue() === "", "message input not cleared");
        const rows = await q("SELECT sender_id FROM messages WHERE chat_id = $1", [chatId]);
        check(rows.length === 1 && rows[0].sender_id === A.id, "message row wrong");
    });

    await step("B's chat list shows A as the participant with the last message; opening it shows the message", async () => {
        await B.page.goto(`${APP}/chats`);
        const row = B.page.locator(`a.chat-row[data-chat-id="${chatId}"]`);
        await row.waitFor({ timeout: 10000 });
        await row.getByText(A.name).waitFor();
        await row.getByText("Hi B, this is A").waitFor();
        await row.click();
        await B.page.getByRole("heading", { name: A.name, exact: true }).waitFor();
        await B.page.locator(".message.theirs").getByText("Hi B, this is A").waitFor();
    });

    await step("B replies; A receives it through polling without reloading", async () => {
        await B.page.getByLabel("Message").fill("Hello A, B here");
        await B.page.getByRole("button", { name: "Send" }).click();
        await B.page.locator(".message.mine").getByText("Hello A, B here").waitFor({ timeout: 10000 });
        await A.page.locator(".message.theirs").getByText("Hello A, B here").waitFor({ timeout: 12000 });
    });

    await step("Starting the conversation again finds the same chat (no duplicate)", async () => {
        await B.page.goto(`${APP}/users/${A.id}`);
        await B.page.getByRole("button", { name: "Message" }).click();
        await B.page.waitForURL(new RegExp(`/chats/${chatId}$`), { timeout: 10000 });
        const rows = await q("SELECT count(*)::int n FROM chats WHERE participant_one_id = $1 AND participant_two_id = $2", [Math.min(A.id, B.id), Math.max(A.id, B.id)]);
        check(rows[0].n === 1, `found ${rows[0].n} chats`);
    });

    await step("A third user cannot open the conversation (403 explained in the UI)", async () => {
        expectHttp("GET", new RegExp(`/api/chats/${chatId}/messages`), 403, "C is not a participant (intentional)");
        await C.page.goto(`${APP}/chats/${chatId}`);
        await C.page.getByText("You are not a participant in this conversation.").waitFor({ timeout: 10000 });
        check(await C.page.getByText("Hi B, this is A").count() === 0, "C can see messages");
        await C.page.goto(`${APP}/chats`);
        await C.page.getByText(/No conversations yet/).waitFor({ timeout: 10000 });
    });

    // ------------------------------------------------------------------ BLOCKING
    console.log("\n[Blocking]");
    const countMessages = async () => (await q("SELECT count(*)::int n FROM messages WHERE chat_id = $1", [chatId]))[0].n;

    await step("A blocks B from B's profile; the button and the Blocked page update", async () => {
        await A.page.goto(`${APP}/users/${B.id}`);
        await A.page.getByRole("button", { name: "Block" }).click();
        await A.page.getByRole("button", { name: "Unblock" }).waitFor({ timeout: 10000 });
        await A.page.getByText(`You have blocked ${B.name}`).waitFor();
        await A.page.getByRole("link", { name: "Blocked" }).click();
        await A.page.getByRole("link", { name: B.name }).waitFor({ timeout: 10000 });
        check((await q("SELECT count(*)::int n FROM blocked_users WHERE blocker_id = $1 AND blocked_id = $2", [A.id, B.id]))[0].n === 1, "block row missing");
    });

    await step("B (page opened before the block) cannot send: clear explanation, text kept, nothing stored", async () => {
        expectHttp("POST", new RegExp(`/api/chats/${chatId}/messages$`), 403, "blocked user sends (intentional)");
        await B.page.goto(`${APP}/chats/${chatId}`);
        await B.page.getByRole("heading", { name: A.name, exact: true }).waitFor();
        const before = await countMessages();
        await B.page.getByLabel("Message").fill("Are you there?");
        await B.page.getByRole("button", { name: "Send" }).click();
        await B.page.getByText(/Your message was not sent\. You can't message .* because one of you has blocked the other/).waitFor({ timeout: 10000 });
        check(await B.page.getByLabel("Message").inputValue() === "Are you there?", "typed text was lost");
        check(await countMessages() === before, "a message was stored while blocked");
    });

    await step("The blocker also cannot send, sees the blocked notice, and history stays readable", async () => {
        await A.page.goto(`${APP}/chats/${chatId}`);
        await A.page.getByText(/Messaging is unavailable because one of you has blocked the other/).waitFor({ timeout: 10000 });
        await A.page.getByText("Hi B, this is A").waitFor();
        await A.page.getByText("Hello A, B here").waitFor();
        await A.page.getByLabel("Message").fill("blocked send");
        await A.page.getByRole("button", { name: "Send" }).click();
        await A.page.getByText(/Your message was not sent/).waitFor({ timeout: 10000 });
        await B.page.getByText("Hi B, this is A").waitFor();
        await A.page.goto(`${APP}/chats`);
        await A.page.locator(`a.chat-row[data-chat-id="${chatId}"]`).getByText("blocked").waitFor();
    });

    await step("Starting a chat while blocked is explained on the profile page", async () => {
        expectHttp("POST", /\/api\/chats$/, 403, "start chat while blocked (intentional)");
        await B.page.goto(`${APP}/users/${A.id}`);
        await B.page.getByRole("button", { name: "Message" }).click();
        await B.page.getByText(/You can't start a conversation with .* because one of you has blocked the other/).waitFor({ timeout: 10000 });
    });

    await step("A unblocks from the Blocked page; list shows the empty state", async () => {
        await A.page.goto(`${APP}/blocked`);
        await A.page.getByRole("button", { name: "Unblock" }).click();
        await A.page.getByText("You haven't blocked anyone.").waitFor({ timeout: 10000 });
        check((await q("SELECT count(*)::int n FROM blocked_users WHERE blocker_id = $1", [A.id]))[0].n === 0, "block row still present");
    });

    await step("After unblocking, B's kept text sends successfully and the explanation disappears", async () => {
        await B.page.goto(`${APP}/chats/${chatId}`);
        await B.page.getByLabel("Message").fill("Are you there?");
        await B.page.getByRole("button", { name: "Send" }).click();
        await B.page.locator(".message.mine").getByText("Are you there?").waitFor({ timeout: 10000 });
        check(await B.page.getByText(/Your message was not sent/).count() === 0, "rejection message still shown");
        check(await B.page.getByText(/Messaging is unavailable/).count() === 0, "blocked notice still shown");
        const bodies = (await q("SELECT body FROM messages WHERE chat_id = $1 ORDER BY id", [chatId])).map((r) => r.body);
        check(JSON.stringify(bodies) === JSON.stringify(["Hi B, this is A", "Hello A, B here", "Are you there?"]), `messages: ${bodies}`);
    });

    // ------------------------------------------------------------------ UI states & navigation
    console.log("\n[UI states and navigation]");

    await step("Network failure shows an error with Try again, which recovers with real data", async () => {
        await approvePending();
        await B.page.route("**/api/posts?*", (route) => { intentionallyAborted.add(route.request().url()); return route.abort("connectionrefused"); });
        await B.page.goto(`${APP}/`);
        await B.page.getByText(`Cannot reach the server at ${API}. Check that the backend is running and that CLIENT_ORIGIN in backend/.env matches this page's address (${APP}).`).waitFor({ timeout: 10000 });
        await B.page.unroute("**/api/posts?*");
        await B.page.getByRole("button", { name: "Try again" }).click();
        await B.page.locator(`article[data-post-id="${postId}"]`).waitFor({ timeout: 10000 });
    });

    await step("Unknown page shows 'Page not found' with a working link; nonexistent post shows a message", async () => {
        expectHttp("GET", /\/api\/posts\/2147483647$/, 404, "nonexistent post (intentional)");
        await B.page.goto(`${APP}/no-such-page`);
        await B.page.getByRole("heading", { name: "Page not found" }).waitFor();
        await B.page.getByRole("link", { name: "Go to the feed" }).click();
        await B.page.getByRole("heading", { name: "Feed" }).waitFor();
        await B.page.goto(`${APP}/posts/2147483647`);
        await B.page.getByText("This post does not exist or has been deleted.").waitFor({ timeout: 10000 });
    });

    await step("Every navbar link opens its page", async () => {
        for (const [link, heading] of [["People", "People"], ["Chats", "Chats"], ["Blocked", "Blocked users"], [B.name, B.name], ["Feed", "Feed"]]) {
            await B.page.getByRole("navigation").getByRole("link", { name: link, exact: true }).click();
            await B.page.getByRole("heading", { name: heading, exact: true }).first().waitFor({ timeout: 10000 });
        }
    });

    await step("Active nav link is correct: on your own profile only your name is highlighted, not People", async () => {
        await B.page.goto(`${APP}/users/${B.id}`);
        await B.page.getByRole("heading", { name: B.name, exact: true }).waitFor({ timeout: 10000 });
        const active = await B.page.locator("nav a.active").allInnerTexts();
        check(active.length === 1 && active[0].trim() === B.name, `active links: ${JSON.stringify(active)}`);
    });

    await step("Form validation: empty fields are blocked in the browser; whitespace-only input shows the API's message", async () => {
        const ctx = await browser.newContext();
        const p = await ctx.newPage();
        instrument("validation", p);
        pages.validation = p;
        let posted = 0;
        p.on("request", (r) => { if (r.method() === "POST" && r.url().includes("/api/auth/register")) posted++; });
        await p.goto(`${APP}/register`);
        await p.getByRole("button", { name: "Create account" }).click();
        await p.getByLabel("Email").fill("not-an-email");
        await p.getByLabel("Name").fill("X");
        await p.getByLabel(/Password/).fill("12345678");
        await p.getByRole("button", { name: "Create account" }).click();
        await p.waitForTimeout(300);
        check(posted === 0, "an invalid form was submitted to the API");
        const invalid = await p.locator("input:invalid").count();
        check(invalid >= 1, "browser did not flag the invalid email");
        delete pages.validation;
        await ctx.close();

        expectHttp("POST", /\/api\/posts$/, 400, "whitespace-only post (intentional)");
        await B.page.goto(`${APP}/`);
        await B.page.getByLabel("Post title").fill("   ");
        await B.page.getByLabel("Post body").fill("   ");
        await B.page.getByRole("button", { name: "Publish" }).click();
        await B.page.locator("form.post-form .field-error").waitFor({ timeout: 10000 });
        const msg = await B.page.locator("form.post-form .field-error").innerText();
        check(/title/i.test(msg), `unexpected message: ${msg}`);
    });

    // Design rules, checked on the rendered pages via computed styles.
    async function auditDesign(page) {
        return page.evaluate(() => {
            const problems = [];
            const neutral = (c) => {
                const m = c.match(/rgba?\(([^)]+)\)/);
                if (!m) return true;
                const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
                return a === 0 || Math.max(r, g, b) - Math.min(r, g, b) <= 16;
            };
            const name = (el) => el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\s+/).join(".") : "");
            for (const el of document.querySelectorAll("body *")) {
                const s = getComputedStyle(el);
                if (s.boxShadow !== "none") problems.push(`shadow on ${name(el)}`);
                if (/gradient/.test(s.backgroundImage)) problems.push(`gradient on ${name(el)}`);
                if (s.transitionDuration.split(",").some((d) => parseFloat(d) > 0)) problems.push(`transition on ${name(el)}`);
                if (s.animationName !== "none") problems.push(`animation on ${name(el)}`);
                if (s.transform !== "none") problems.push(`transform on ${name(el)}`);
                for (const side of ["Top", "Right", "Bottom", "Left"]) {
                    if (parseFloat(s[`border${side}Width`]) > 0 && s[`border${side}Style`] !== "none" && !neutral(s[`border${side}Color`])) {
                        problems.push(`coloured border-${side.toLowerCase()} ${s[`border${side}Color`]} on ${name(el)}`);
                    }
                }
            }
            if (/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(document.body.innerText)) problems.push("emoji in page text");
            if (document.querySelector("[class*='lucide']")) problems.push("lucide icon present");
            const svgs = [...document.querySelectorAll("svg")];
            const foreign = svgs.filter((svg) => !svg.classList.contains("icon"));
            if (foreign.length) problems.push(`${foreign.length} svg(s) not from the Icon component`);
            const overflow = document.documentElement.scrollWidth - window.innerWidth;
            return { problems: [...new Set(problems)], icons: svgs.length, overflow };
        });
    }

    const uiPages = () => [
        ["feed", `${APP}/`, "Feed"],
        ["post", `${APP}/posts/${postId}`, "Comments"],
        ["people", `${APP}/users`, "People"],
        ["profile", `${APP}/users/${A.id}`, A.name],
        ["own-profile-settings", `${APP}/users/${B.id}`, "Account settings"],
        ["chats", `${APP}/chats`, "Chats"],
        ["chatroom", `${APP}/chats/${chatId}`, A.name],
        ["blocked", `${APP}/blocked`, "Blocked users"],
        ["notfound", `${APP}/nope`, "Page not found"]
    ];

    for (const [label, width, height] of [["desktop", 1280, 900], ["mobile", 375, 812]]) {
        await step(`Design rules + layout at ${label} width (${width}px): no shadows/gradients/motion/coloured borders, Hugeicons only, no horizontal scroll`, async () => {
            await B.page.setViewportSize({ width, height });
            const failures = [];
            let iconTotal = 0;
            for (const [name, url, heading] of uiPages()) {
                await B.page.goto(url);
                await B.page.getByRole("heading", { name: heading, exact: true }).first().waitFor({ timeout: 10000 });
                await B.page.waitForLoadState("networkidle");
                const r = await auditDesign(B.page);
                iconTotal += r.icons;
                if (r.problems.length) failures.push(`${name}: ${r.problems.join("; ")}`);
                if (r.overflow > 0) failures.push(`${name}: horizontal overflow ${r.overflow}px`);
                await B.page.screenshot({ path: path.join(outDir, `ui-${label}-${name}.png`), fullPage: true });
            }
            // Logged-out pages
            const ctx = await browser.newContext({ viewport: { width, height } });
            const p = await ctx.newPage();
            for (const [name, url, heading] of [["login", `${APP}/login`, "Log in"], ["register", `${APP}/register`, "Create an account"]]) {
                await p.goto(url);
                await p.getByRole("heading", { name: heading }).waitFor({ timeout: 10000 });
                const r = await auditDesign(p);
                iconTotal += r.icons;
                if (r.problems.length) failures.push(`${name}: ${r.problems.join("; ")}`);
                if (r.overflow > 0) failures.push(`${name}: horizontal overflow ${r.overflow}px`);
                await p.screenshot({ path: path.join(outDir, `ui-${label}-${name}.png`), fullPage: true });
            }
            await ctx.close();
            await B.page.setViewportSize({ width: 1100, height: 900 });
            check(iconTotal > 0, "no icons rendered");
            check(failures.length === 0, failures.join(" | "));
        });
    }

    // ------------------------------------------------------------------ NAME CHANGE
    console.log("\n[Name change]");

    await step("Changing your name updates the profile and navbar, then the form shows the next eligible time (144 h)", async () => {
        const newName = `${C.name} Renamed`;
        await C.page.goto(`${APP}/users/${C.id}`);
        await C.page.getByRole("heading", { name: "Account settings" }).waitFor({ timeout: 10000 });
        check(!(await C.page.locator("#name-input").isDisabled()), "a new user is in a cooldown (registration counted as a change)");

        // An invalid attempt is refused in the UI and must not start a cooldown.
        await C.page.locator("#name-input").fill(C.name);
        await C.page.getByRole("button", { name: "Change name" }).click();
        await C.page.getByText("The new name must be different from your current name.").waitFor({ timeout: 5000 });
        check((await q("SELECT count(*)::int n FROM user_name_changes WHERE user_id = $1", [C.id]))[0].n === 0, "failed change recorded");

        await C.page.locator("#name-input").fill(newName);
        await C.page.getByRole("button", { name: "Change name" }).click();
        await C.page.getByText("Your name has been changed.").waitFor({ timeout: 10000 });
        await C.page.getByRole("heading", { name: newName, exact: true }).waitFor();
        await C.page.getByRole("navigation").getByRole("link", { name: newName, exact: true }).waitFor();

        const rows = await q("SELECT old_name, new_name, changed_at FROM user_name_changes WHERE user_id = $1", [C.id]);
        check(rows.length === 1 && rows[0].old_name === C.name && rows[0].new_name === newName, "history row wrong");
        check(await C.page.locator("#name-input").isDisabled(), "name input still enabled during the cooldown");
        check(await C.page.getByRole("button", { name: "Change name" }).isDisabled(), "button still enabled during the cooldown");
        const shown = await C.page.locator("[data-name-cooldown]").innerText();
        const expectedText = await C.page.evaluate((iso) => new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }),
            new Date(rows[0].changed_at.getTime() + 144 * 3600 * 1000).toISOString());
        check(shown.includes(expectedText), `cooldown text "${shown}" does not show ${expectedText}`);

        await C.page.reload();
        await C.page.locator("[data-name-cooldown]").waitFor({ timeout: 10000 });
        check((await users.C.page.locator("[data-name-cooldown]").innerText()).includes(expectedText), "cooldown lost after reload");
        C.name = newName;
    });

    await step("The backend enforces the cooldown: a change made in another tab makes this tab's attempt fail with the next time", async () => {
        await B.page.goto(`${APP}/users/${B.id}`);
        await B.page.getByRole("heading", { name: "Account settings" }).waitFor({ timeout: 10000 });
        check(!(await B.page.locator("#name-input").isDisabled()), "B unexpectedly in a cooldown");

        // "Another tab": the same session changes the name directly through the API.
        const cookie = (await B.context.cookies(API_ORIGIN)).find((c) => c.name === "nivibox_session");
        const other = await fetch(`${API}/users/me`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Cookie: `nivibox_session=${cookie.value}`, Origin: APP },
            body: JSON.stringify({ name: `${B.name} Elsewhere` })
        });
        check(other.status === 200, `direct change failed: ${other.status}`);
        const nextAt = (await other.json()).data.user.nameChangeAvailableAt;

        expectHttp("PATCH", /\/api\/users\/me$/, 429, "name change during the cooldown (intentional)");
        await B.page.locator("#name-input").fill(`${B.name} Too Soon`);
        await B.page.getByRole("button", { name: "Change name" }).click();
        await B.page.locator(".settings .field-error").getByText("You can change your name again on").waitFor({ timeout: 10000 });
        check(await B.page.locator("#name-input").isDisabled(), "form not locked after the 429");

        const rows = await q("SELECT new_name FROM user_name_changes WHERE user_id = $1", [B.id]);
        check(rows.length === 1 && rows[0].new_name === `${B.name} Elsewhere`, "refused change was stored");
        const profile = await fetch(`${API}/users/${B.id}`, { headers: { Cookie: `nivibox_session=${cookie.value}` } }).then((r) => r.json());
        check(profile.data.user.nameChangeAvailableAt === nextAt, "the refused attempt moved the cooldown");
        B.name = `${B.name} Elsewhere`;
    });

    await step("Owner deletes the post from the feed; it disappears and is gone from the DB", async () => {
        await A.page.goto(`${APP}/`);
        const card = A.page.locator(`article[data-post-id="${postId}"]`);
        await card.getByRole("button", { name: "Delete" }).click();
        await card.waitFor({ state: "detached", timeout: 10000 });
        check((await q("SELECT count(*)::int n FROM posts WHERE id = $1", [postId]))[0].n === 0, "post still in DB");
    });

    await step("Logout clears the session; protected pages redirect to login; the old cookie is dead", async () => {
        const oldCookie = (await A.context.cookies(API_ORIGIN)).find((c) => c.name === "nivibox_session");
        await A.page.getByRole("button", { name: "Log out" }).click();
        await A.page.waitForURL(/\/login$/, { timeout: 10000 });
        const after = (await A.context.cookies(API_ORIGIN)).find((c) => c.name === "nivibox_session");
        check(!after, "cookie still present in the browser");
        await A.page.goto(`${APP}/chats`);
        await A.page.waitForURL(/\/login$/, { timeout: 10000 });
        const res = await fetch(`${API}/auth/me`, { headers: { Cookie: `nivibox_session=${oldCookie.value}` } });
        check(res.status === 401, `old cookie still works (${res.status})`);
        const hash = require("crypto").createHash("sha256").update(oldCookie.value).digest("hex");
        const sessions = await q("SELECT count(*)::int n FROM sessions WHERE token_hash = $1", [hash]);
        check(sessions[0].n === 0, "logged-out session row not deleted");
    });

    await step("Logging back in returns the user to the page they asked for", async () => {
        await A.page.goto(`${APP}/blocked`);
        await A.page.waitForURL(/\/login$/);
        await A.page.getByLabel("Email").fill(A.email);
        await A.page.getByLabel("Password").fill(PASSWORD);
        await A.page.getByRole("button", { name: "Log in" }).click();
        await A.page.waitForURL(/\/blocked$/, { timeout: 10000 });
        await A.page.getByRole("heading", { name: "Blocked users" }).waitFor();
    });

    // ------------------------------------------------------------------ cleanup & report
    await browser.close();

    const ids = Object.values(users).map((u) => u.id).filter(Boolean);
    // Photo files live on disk (backend/uploads/avatars or UPLOAD_DIR), not in PostgreSQL.
    const { AVATAR_DIR } = require(path.join(backendDir, "utils", "avatar"));
    for (const { storage_key: key } of await q("SELECT storage_key FROM user_profile_photos WHERE user_id = ANY($1::int[])", [ids])) {
        fs.rmSync(path.join(AVATAR_DIR, path.basename(key)), { force: true });
    }
    const deleted = await db.query("DELETE FROM users WHERE (id = ANY($1::int[]) OR email ~ '^nivibox\.test\.e2e-[abc]\.[0-9]+@example\.com$') RETURNING id", [ids]);
    await db.end();

    const passed = results.filter((r) => r.ok).length;
    console.log(`\nRESULT: ${passed}/${results.length} steps passed`);
    for (const r of results.filter((x) => !x.ok)) console.log(`  FAILED: ${r.name} -> ${r.error}`);

    console.log(`\nConsole errors/warnings (excluding expected HTTP status lines): ${issues.consoleErrors.length}`);
    issues.consoleErrors.forEach((l) => console.log("  " + l));
    console.log(`Uncaught page errors: ${issues.pageErrors.length}`);
    issues.pageErrors.forEach((l) => console.log("  " + l));
    console.log(`Failed network requests (excluding intentional aborts / navigation cancels): ${issues.failedRequests.length}`);
    issues.failedRequests.forEach((l) => console.log("  " + l));
    console.log(`Unexpected HTTP error responses: ${issues.unexpectedHttp.length}`);
    issues.unexpectedHttp.forEach((l) => console.log("  " + l));
    console.log(`Expected (intentional) HTTP error responses: ${issues.expectedHttp.length}`);
    issues.expectedHttp.forEach((l) => console.log("  " + l));
    console.log(`\nCleanup: deleted ${deleted.rowCount} E2E test users (cascade removed their posts, comments, chats, messages, sessions).`);

    const clean = passed === results.length && !issues.consoleErrors.length && !issues.pageErrors.length && !issues.failedRequests.length && !issues.unexpectedHttp.length;
    process.exit(clean ? 0 : 1);
})().catch((err) => { console.error("E2E RUNNER ERROR:", err); process.exit(2); });
