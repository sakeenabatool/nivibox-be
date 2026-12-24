/*
 * Sentry monitoring (Assignment 7).
 *
 * Sentry is initialised here with a FAKE transport: nothing is sent over the
 * network, every envelope the SDK would send is kept in memory and inspected.
 * (The rest of the suite runs without Sentry, as npm test does not preload
 * instrument.js.)
 *
 * Checks: one event for an unexpected 500 with the unchanged safe JSON; no
 * event for expected 400/401/403/404 outcomes; and no post text, e-mail,
 * cookie, token, query string or request body in what would be sent.
 */
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

process.env.SENTRY_DEBUG_ROUTES = "true";
const Sentry = require("@sentry/node");
const { initSentry, loadSentryConfig, SentryConfigError } = require("../config/sentry");
const { scrubText, stripUrl, scrubEvent, scrubSpan, scrubBreadcrumb } = require("../utils/telemetryScrub");
const { shouldReport } = require("../middleware/errorHandler");
const { cacheOutcome } = require("../controllers/dashboardController");
const ApiError = require("../utils/ApiError");

const FAKE_DSN = "https://0123456789abcdef0123456789abcdef@o1.ingest.sentry.invalid/42";
const sent = [];   // raw envelope strings

function makeFakeTransport(options) {
    return Sentry.createTransport(options, async (request) => {
        sent.push(typeof request.body === "string" ? request.body : Buffer.from(request.body).toString("utf8"));
        return { statusCode: 200 };
    });
}

initSentry({ dsn: FAKE_DSN, transport: makeFakeTransport, tracesSampleRate: 1.0 });

// Required after Sentry.init (like instrument.js before server.js).
const { setup } = require("./helpers");

/** Error events among everything sent so far. */
function errorEvents() {
    const events = [];
    for (const envelope of sent) {
        const lines = envelope.split("\n");
        for (let i = 1; i < lines.length - 1; i++) {
            let header;
            try { header = JSON.parse(lines[i]); } catch { continue; }
            if (header && header.type === "event") events.push(JSON.parse(lines[i + 1]));
        }
    }
    return events;
}

async function flushed() {
    await Sentry.flush(3000);
    return errorEvents();
}

let ctx;
before(async () => { ctx = await setup(); });
after(async () => {
    await ctx.teardown();
    await Sentry.close(2000);
});
beforeEach(async () => {
    await Sentry.flush(2000);
    sent.length = 0;
});

describe("Configuration", () => {
    test("no DSN means Sentry stays off", () => {
        const config = loadSentryConfig({});
        assert.equal(config.enabled, false);
        assert.equal(config.environment, "development");
        assert.equal(config.tracesSampleRate, 1);
    });

    test("production samples 10% of traces by default and never mounts debug routes", () => {
        const config = loadSentryConfig({ SENTRY_DSN: FAKE_DSN, NODE_ENV: "production", SENTRY_DEBUG_ROUTES: "true" });
        assert.equal(config.environment, "production");
        assert.equal(config.tracesSampleRate, 0.1);
        assert.equal(config.debugRoutes, false);
    });

    test("invalid values stop startup with a clear message", () => {
        assert.throws(() => loadSentryConfig({ SENTRY_DSN: "not-a-dsn" }), SentryConfigError);
        assert.throws(() => loadSentryConfig({ SENTRY_TRACES_SAMPLE_RATE: "2" }), SentryConfigError);
        assert.throws(() => loadSentryConfig({ SENTRY_TRACES_SAMPLE_RATE: "abc" }), SentryConfigError);
    });
});

describe("What is reported", () => {
    test("only unexpected server errors", () => {
        assert.equal(shouldReport(new ApiError(500, "INTERNAL_ERROR", "x")), true);
        assert.equal(shouldReport(new ApiError(502, "AI_BAD_RESPONSE", "x")), true);
        assert.equal(shouldReport(new ApiError(503, "AI_NOT_CONFIGURED", "x")), false);
        for (const status of [400, 401, 403, 404, 409, 413, 429]) {
            assert.equal(shouldReport(new ApiError(status, "X", "x")), false, `status ${status}`);
        }
    });

    test("dashboard cache outcomes map to hit / miss / fallback", () => {
        assert.equal(cacheOutcome("hit"), "hit");
        assert.equal(cacheOutcome("miss"), "miss");
        assert.equal(cacheOutcome("invalid"), "miss");
        assert.equal(cacheOutcome("unavailable"), "fallback");
    });

    test("expected 400/401/403/404 answers create no Sentry event", async () => {
        const user = await ctx.createUser("sentry-expected");

        assert.equal((await ctx.api("GET", "/api/auth/me")).status, 401);
        assert.equal((await ctx.api("POST", "/api/auth/login", { body: { email: user.email, password: "wrong-password-1" } })).status, 401);
        assert.equal((await ctx.api("POST", "/api/posts", { cookie: user.cookie, body: { title: "", body: "" } })).status, 400);
        assert.equal((await ctx.api("GET", "/api/no-such-route", { cookie: user.cookie })).status, 404);
        assert.equal((await ctx.api("POST", "/api/posts", { cookie: user.cookie, origin: "http://evil.test", body: { title: "t", body: "b" } })).status, 403);
        assert.equal((await ctx.api("GET", "/api/posts/2147483647", { cookie: user.cookie })).status, 404);

        assert.deepEqual(await flushed(), []);
    });

    test("an unexpected 500 is reported exactly once and the client gets the usual safe JSON", async () => {
        const user = await ctx.createUser("sentry-500");
        const secretText = "My private diary entry about the surprise party";

        const res = await ctx.api("POST", "/api/debug/sentry-error?email=leak%40example.com&token=abc123secret", {
            cookie: user.cookie,
            body: { privatePost: secretText, password: "Hunter2-password", apiKey: "sk-proj-abcdefghijklmnop" }
        });

        assert.equal(res.status, 500);
        assert.deepEqual(res.json, {
            success: false,
            error: { code: "INTERNAL_ERROR", message: "Something went wrong. Please try again later." }
        });

        const events = await flushed();
        assert.equal(events.length, 1, "exactly one event");
        const [event] = events;

        assert.equal(event.exception.values[0].value, "Controlled test error for Sentry monitoring (Assignment 7)");
        assert.equal(event.tags["error.code"], "INTERNAL_ERROR");
        assert.equal(event.tags.route, "POST /api/debug/sentry-error");
        assert.deepEqual(event.user, { id: String(user.id) });
        assert.equal(event.server_name, undefined);

        if (event.request) {
            assert.deepEqual(Object.keys(event.request).sort(), ["method", "url"].filter((k) => event.request[k] !== undefined).sort());
            assert.doesNotMatch(String(event.request.url), /\?/);
        }

        // Nothing personal anywhere in what would be sent.
        const raw = JSON.stringify(event);
        for (const forbidden of [secretText, "leak@example.com", "leak%40example.com", "abc123secret", "Hunter2-password",
            "sk-proj-abcdefghijklmnop", user.email, user.name, user.token, "nivibox_session"]) {
            assert.equal(raw.includes(forbidden), false, `event must not contain ${forbidden}`);
        }
    });
});

describe("Repeated failures", () => {
    test("the same bug hit by two requests gives two events (one per request)", async () => {
        const user = await ctx.createUser("sentry-repeat");
        for (let i = 0; i < 2; i++) {
            assert.equal((await ctx.api("POST", "/api/debug/sentry-error", { cookie: user.cookie, body: {} })).status, 500);
        }
        assert.equal((await flushed()).length, 2);
    });
});

describe("Demo failures (debug routes)", () => {
    test("a database error becomes one 500 event tagged with its route", async () => {
        const user = await ctx.createUser("sentry-db");
        const res = await ctx.api("POST", "/api/debug/db-error", { cookie: user.cookie, body: {} });
        assert.equal(res.status, 500);
        assert.equal(res.json.error.code, "INTERNAL_ERROR");

        const events = await flushed();
        assert.equal(events.length, 1);
        assert.equal(events[0].tags.route, "POST /api/debug/db-error");
        assert.match(events[0].exception.values[0].value, /sentry_demo_missing_table/);
    });

    test("a failure after the response is captured once and the server keeps serving", async () => {
        const user = await ctx.createUser("sentry-bg");
        const res = await ctx.api("POST", "/api/debug/background-error", { cookie: user.cookie, body: {} });
        assert.equal(res.status, 202);

        await new Promise((resolve) => setTimeout(resolve, 800));
        const events = await flushed();
        assert.equal(events.length, 1);
        assert.equal(events[0].tags.component, "background-demo");
        assert.equal((await ctx.api("GET", "/api/auth/me", { cookie: user.cookie })).status, 200);
    });

    test("debug routes need a session", async () => {
        assert.equal((await ctx.api("POST", "/api/debug/db-error", { body: {} })).status, 401);
        assert.deepEqual(await flushed(), []);
    });
});

describe("Scrubbing (second line of defence)", () => {
    test("free text: keys, tokens, e-mails and key=value secrets are masked", () => {
        const text = scrubText("user a.b@example.com key sk-proj-ABCDEFGH12345 brevo xkeysib-0123456789abcdef Bearer abc.def password=hunter2 token: xyz");
        assert.doesNotMatch(text, /example\.com|sk-proj|xkeysib-0|abc\.def|hunter2|xyz/);
    });

    test("URLs lose query strings, fragments and avatar file names", () => {
        assert.equal(stripUrl("http://localhost:5000/api/posts?category=Music&q=secret#x"), "http://localhost:5000/api/posts");
        assert.equal(stripUrl("/api/uploads/avatars/9f8e7d.png"), "/api/uploads/avatars/[file]");
    });

    test("events keep only safe fields", () => {
        const event = scrubEvent({
            request: { method: "POST", url: "http://x/api/posts?q=1", data: { body: "post text" }, cookies: { nivibox_session: "t" }, headers: { cookie: "t" }, query_string: "q=1" },
            user: { id: 7, email: "a@b.co", ip_address: "1.2.3.4", username: "Sam" },
            extra: { body: "post text" },
            contexts: { trace: { trace_id: "1" }, state: { post: "post text" } },
            breadcrumbs: [
                { category: "console", message: "post text" },
                { category: "http", data: { method: "GET", url: "http://x/api/chats/1?x=y", status_code: 200, response: "chat text" } }
            ],
            exception: { values: [{ value: "failed for a@b.co", stacktrace: { frames: [{ vars: { password: "p" } }] } }] }
        });

        assert.deepEqual(event.request, { method: "POST", url: "http://x/api/posts" });
        assert.deepEqual(event.user, { id: "7" });
        assert.equal(event.extra, undefined);
        assert.deepEqual(Object.keys(event.contexts), ["trace"]);
        assert.equal(event.breadcrumbs.length, 1);
        assert.deepEqual(event.breadcrumbs[0].data, { method: "GET", status_code: 200, url: "http://x/api/chats/1" });
        assert.equal(event.exception.values[0].value, "failed for [email]");
        assert.equal(event.exception.values[0].stacktrace.frames[0].vars, undefined);
    });

    test("spans: Redis values, headers, query strings and AI content are removed", () => {
        const span = scrubSpan({
            name: "GET http://localhost:5000/api/dashboard?period=7",
            attributes: {
                "db.system": "redis",
                "db.statement": "SETEX dashboard:12:7 300 {\"totals\":{\"posts\":3}}",
                "url.full": "http://localhost:5000/api/dashboard?period=7",
                "url.query": "period=7",
                "http.request.header.cookie": "nivibox_session=t",
                "gen_ai.input.messages": "post text",
                "dashboard.cache": "hit"
            }
        });
        assert.equal(span.name, "GET http://localhost:5000/api/dashboard");
        assert.equal(span.attributes["db.statement"], "SETEX dashboard:12:7");
        assert.equal(span.attributes["url.full"], "http://localhost:5000/api/dashboard");
        assert.equal(span.attributes["url.query"], undefined);
        assert.equal(span.attributes["http.request.header.cookie"], undefined);
        assert.equal(span.attributes["gen_ai.input.messages"], undefined);
        assert.equal(span.attributes["dashboard.cache"], "hit");
    });

    test("UI breadcrumbs drop attribute values (labels can contain names)", () => {
        const crumb = scrubBreadcrumb({ category: "ui.click", message: "button.btn[aria-label=\"Message Sam Smith\"]" });
        assert.equal(crumb.message, "button.btn[aria-label]");
    });
});
