/**
 * Email notifications through Brevo. The Brevo transport is the fake from
 * tests/fakeEmail.js (installed by helpers.setup), so nothing is sent.
 */
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode } = require("./helpers");
const { FLAGGED_PHRASES } = require("./fakeModeration");
const { flushNotifications, resetThrottle } = require("../services/notificationService");
const { loadEmailConfig, EmailConfigError } = require("../config/email");
const { sendEmail, setEmailTransport, EmailError, BREVO_SEND_URL } = require("../services/emailClient");
const { fake: fakeEmail } = require("./fakeEmail");

let ctx, A, B, C, post;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("mail-a");
    B = await ctx.createUser("mail-b");
    C = await ctx.createUser("mail-c");
    post = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Hello <b>world</b>", body: "Body" } })).json.data.post;
    await flushNotifications();
});
after(async () => { await ctx.teardown(); });

beforeEach(async () => {
    await flushNotifications();
    fakeEmail.reset();
    resetThrottle();
});

/** Waits for background emails, then returns those sent to `user`. */
async function mailTo(user) {
    await flushNotifications();
    return fakeEmail.to(user.email);
}

describe("Configuration", () => {
    const KEY = "xkeysib-" + "a".repeat(64) + "-AbCdEf123456";

    test("disabled without BREVO_API_KEY", () => {
        const cfg = loadEmailConfig({});
        assert.equal(cfg.enabled, false);
        assert.equal(cfg.sender.name, "Nivibox");
        assert.equal(cfg.appBaseUrl, "http://localhost:5173");
    });

    test("enabled with a key and sender; the key is hidden from serialisation", () => {
        const cfg = loadEmailConfig({ BREVO_API_KEY: KEY, BREVO_SENDER_EMAIL: "news@nivibox.test", APP_BASE_URL: "https://app.test/" });
        assert.equal(cfg.enabled, true);
        assert.equal(cfg.appBaseUrl, "https://app.test");
        assert.ok(!JSON.stringify(cfg).includes(KEY));
        assert.ok(!Object.keys(cfg).includes("apiKey"));
    });

    test("invalid values stop startup without echoing the key", () => {
        assert.throws(() => loadEmailConfig({ BREVO_API_KEY: KEY }), /BREVO_SENDER_EMAIL is required/);
        assert.throws(() => loadEmailConfig({ BREVO_API_KEY: "xsmtpsib-secretvalue-1234567890abcdef", BREVO_SENDER_EMAIL: "a@b.co" }),
            (err) => err instanceof EmailConfigError && /SMTP key/.test(err.message) && !err.message.includes("secretvalue"));
        assert.throws(() => loadEmailConfig({ BREVO_API_KEY: "wrong" }), (err) => !err.message.includes("wrong\n"));
        assert.throws(() => loadEmailConfig({ APP_BASE_URL: "javascript:alert(1)" }), /APP_BASE_URL/);
    });
});

describe("Brevo client", () => {
    test("builds the v3 smtp/email payload", async () => {
        await sendEmail({ to: { email: "x@example.com", name: "X" }, subject: "S", html: "<p>H</p>", text: "T", tags: ["t"] });
        const [payload] = fakeEmail.sent;
        assert.equal(BREVO_SEND_URL, "https://api.brevo.com/v3/smtp/email");
        assert.deepEqual(payload.to, [{ email: "x@example.com", name: "X" }]);
        assert.equal(payload.subject, "S");
        assert.equal(payload.htmlContent, "<p>H</p>");
        assert.equal(payload.textContent, "T");
        assert.deepEqual(payload.tags, ["t"]);
        assert.ok(payload.sender && payload.sender.name);
    });

    test("without a transport or key, sending fails with EMAIL_NOT_CONFIGURED", async (t) => {
        if (loadEmailConfig().enabled) return t.skip("BREVO_API_KEY is set in backend/.env");
        setEmailTransport(null);
        try {
            await assert.rejects(sendEmail({ to: { email: "x@example.com" }, subject: "S", html: "", text: "" }),
                (err) => err instanceof EmailError && err.code === "EMAIL_NOT_CONFIGURED");
        } finally {
            setEmailTransport(fakeEmail.send);
        }
    });
});

describe("Events", () => {
    test("registration sends a welcome email", async () => {
        const D = await ctx.createUser("mail-d");
        const mails = await mailTo(D);
        assert.equal(mails.length, 1);
        assert.match(mails[0].subject, /Welcome/);
        assert.deepEqual(mails[0].tags, ["welcome"]);
    });

    test("a comment emails the post author, escaped, with a link; not the commenter", async () => {
        const res = await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: "Nice <script>x</script>" } });
        assert.equal(res.status, 201);

        const mails = await mailTo(A);
        assert.equal(mails.length, 1);
        assert.deepEqual(mails[0].tags, ["comment"]);
        assert.ok(mails[0].subject.includes(B.name));
        assert.ok(!mails[0].htmlContent.includes("<script>"));
        assert.ok(!mails[0].htmlContent.includes("<b>world</b>"));
        assert.ok(mails[0].htmlContent.includes("&lt;script&gt;"));
        assert.ok(mails[0].textContent.includes(`/posts/${post.id}`));
        assert.equal((await mailTo(B)).length, 0);
    });

    test("a reply emails the parent comment's author", async () => {
        const parent = (await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: "Parent" } })).json.data.comment;
        await flushNotifications();
        fakeEmail.reset();

        const res = await ctx.api("POST", `/api/comments/${parent.id}/replies`, { cookie: C.cookie, body: { body: "Reply" } });
        assert.equal(res.status, 201);

        const toB = await mailTo(B);
        assert.equal(toB.length, 1);
        assert.deepEqual(toB[0].tags, ["reply"]);
        assert.equal((await mailTo(A)).length, 0);
    });

    test("a comment held for review is not announced", async () => {
        const res = await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: FLAGGED_PHRASES[0].phrase } });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.comment.moderationStatus, "pending_review");
        assert.equal((await mailTo(A)).length, 0);
    });

    test("own actions never email yourself", async () => {
        await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: A.cookie, body: { body: "Self" } });
        await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: A.cookie });
        await ctx.api("DELETE", `/api/posts/${post.id}/like`, { cookie: A.cookie });
        assert.equal((await mailTo(A)).length, 0);
    });

    test("a like emails the author once, even after unlike and like again", async () => {
        await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: C.cookie });
        await ctx.api("DELETE", `/api/posts/${post.id}/like`, { cookie: C.cookie });
        await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: C.cookie });
        const mails = await mailTo(A);
        assert.equal(mails.length, 1);
        assert.deepEqual(mails[0].tags, ["like"]);
        await ctx.api("DELETE", `/api/posts/${post.id}/like`, { cookie: C.cookie });
    });

    test("chat messages email the other participant, throttled, without the message text", async () => {
        const chat = (await ctx.api("POST", "/api/chats", { cookie: B.cookie, body: { userId: C.id } })).json.data.chat;
        for (const body of ["first secret text", "second"]) {
            const res = await ctx.api("POST", `/api/chats/${chat.id}/messages`, { cookie: B.cookie, body: { body } });
            assert.equal(res.status, 201);
        }
        const mails = await mailTo(C);
        assert.equal(mails.length, 1);
        assert.deepEqual(mails[0].tags, ["message"]);
        assert.ok(!mails[0].htmlContent.includes("secret"));
        assert.ok(mails[0].textContent.includes(`/chats/${chat.id}`));
    });

    test("sharing a post emails the recipient", async () => {
        const res = await ctx.api("POST", `/api/posts/${post.id}/shares`, { cookie: B.cookie, body: { userId: C.id } });
        assert.equal(res.status, 201);
        const mails = await mailTo(C);
        assert.equal(mails.filter((m) => m.tags[0] === "share").length, 1);
    });

    test("a Brevo failure is logged, never fails the request", async (t) => {
        const warn = t.mock.method(console, "warn", () => {});
        fakeEmail.failWith(new EmailError("EMAIL_REJECTED", 401));

        const res = await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: C.cookie, body: { body: "Still works" } });
        assert.equal(res.status, 201);
        await flushNotifications();

        const lines = warn.mock.calls.map((c) => c.arguments.join(" "));
        assert.ok(lines.some((l) => l.includes("[email] comment failed: EMAIL_REJECTED (HTTP 401)")), lines.join("\n"));
    });
});

describe("Blocks and preferences", () => {
    test("no email across a block", async () => {
        assert.equal((await ctx.api("POST", `/api/blocks/${B.id}`, { cookie: C.cookie })).status, 201);
        try {
            const parent = (await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: C.cookie, body: { body: "C's comment" } })).json.data.comment;
            await flushNotifications();
            fakeEmail.reset();
            const res = await ctx.api("POST", `/api/comments/${parent.id}/replies`, { cookie: B.cookie, body: { body: "From B" } });
            if (res.status === 201) assert.equal((await mailTo(C)).length, 0);
        } finally {
            await ctx.api("DELETE", `/api/blocks/${B.id}`, { cookie: C.cookie });
        }
    });

    test("users can read and change their own setting; opting out stops emails", async () => {
        const initial = await ctx.api("GET", "/api/users/me/notifications", { cookie: A.cookie });
        assert.equal(initial.status, 200);
        assert.deepEqual(initial.json.data.settings, { emailNotifications: true });

        const bad = await ctx.api("PUT", "/api/users/me/notifications", { cookie: A.cookie, body: { emailNotifications: "false" } });
        assert.equal(bad.status, 400);
        assert.equal(errorCode(bad), "VALIDATION_ERROR");

        const off = await ctx.api("PUT", "/api/users/me/notifications", { cookie: A.cookie, body: { emailNotifications: false } });
        assert.equal(off.status, 200);
        assert.deepEqual(off.json.data.settings, { emailNotifications: false });

        await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: "Opted out" } });
        await ctx.api("PUT", `/api/posts/${post.id}/like`, { cookie: B.cookie });
        assert.equal((await mailTo(A)).length, 0);

        const on = await ctx.api("PUT", "/api/users/me/notifications", { cookie: A.cookie, body: { emailNotifications: true } });
        assert.deepEqual(on.json.data.settings, { emailNotifications: true });
    });

    test("the setting requires a session", async () => {
        const res = await ctx.api("GET", "/api/users/me/notifications");
        assert.equal(res.status, 401);
    });
});

describe("Moderation decisions on posts", () => {
    let ADMIN;
    const flagged = FLAGGED_PHRASES[0].phrase;

    before(async () => {
        ADMIN = await ctx.createUser("mail-admin");
        await ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [ADMIN.id]);
    });

    /** A post by `user` that moderation held for review. */
    async function heldPost(user, title) {
        const res = await ctx.api("POST", "/api/posts", { cookie: user.cookie, body: { title, body: flagged } });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.post.moderationStatus, "pending_review");
        await flushNotifications();
        fakeEmail.reset();
        return res.json.data.post;
    }

    const decide = (id, body) =>
        ctx.api("POST", `/api/admin/moderation/post/${id}/decision`, { cookie: ADMIN.cookie, body });

    test("approval emails the author with a link to the post", async () => {
        const post = await heldPost(B, "Held <i>title</i>");
        const res = await decide(post.id, { decision: "approved" });
        assert.equal(res.status, 200);

        const mails = await mailTo(B);
        assert.equal(mails.length, 1);
        assert.deepEqual(mails[0].tags, ["post-approved"]);
        assert.match(mails[0].subject, /was approved/);
        assert.ok(!mails[0].htmlContent.includes("<i>title</i>"));
        assert.ok(mails[0].textContent.includes(`/posts/${post.id}`));
        assert.equal((await mailTo(ADMIN)).length, 0);
    });

    test("rejection emails the author with the moderator's reason, escaped", async () => {
        const post = await heldPost(B, "Rejected one");
        const res = await decide(post.id, { decision: "rejected", reason: "Harassment <not allowed>" });
        assert.equal(res.status, 200);

        const mails = await mailTo(B);
        assert.equal(mails.length, 1);
        assert.deepEqual(mails[0].tags, ["post-rejected"]);
        assert.match(mails[0].subject, /was not approved/);
        assert.ok(mails[0].htmlContent.includes("Harassment &lt;not allowed&gt;"));
        assert.ok(mails[0].textContent.includes("Harassment <not allowed>"));
    });

    test("a failed decision sends nothing", async () => {
        const post = await heldPost(B, "Twice");
        assert.equal((await decide(post.id, { decision: "approved" })).status, 200);
        await flushNotifications();
        fakeEmail.reset();

        const again = await decide(post.id, { decision: "rejected", reason: "late" });
        assert.equal(again.status, 409);
        assert.equal((await mailTo(B)).length, 0);
    });

    test("comment decisions do not send the post-decision email", async () => {
        const res = await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: B.cookie, body: { body: flagged } });
        await flushNotifications();
        fakeEmail.reset();
        assert.equal((await ctx.api("POST", `/api/admin/moderation/comment/${res.json.data.comment.id}/decision`,
            { cookie: ADMIN.cookie, body: { decision: "approved" } })).status, 200);
        assert.equal((await mailTo(B)).filter((m) => /^post-/.test(m.tags[0])).length, 0);
    });

    test("an author who opted out gets no decision email", async () => {
        const post = await heldPost(C, "Quiet");
        await ctx.api("PUT", "/api/users/me/notifications", { cookie: C.cookie, body: { emailNotifications: false } });
        try {
            assert.equal((await decide(post.id, { decision: "rejected", reason: "No" })).status, 200);
            assert.equal((await mailTo(C)).length, 0);
        } finally {
            await ctx.api("PUT", "/api/users/me/notifications", { cookie: C.cookie, body: { emailNotifications: true } });
        }
    });
});
