/**
 * Assignment 5: POST /api/ai/category-suggestions with a mocked OpenAI client
 * (tests/fakeAi.js). No network calls.
 */
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, keysOf } = require("./helpers");
const { fake, completed, rawText, refusal, incomplete } = require("./fakeAi");
const { LEAKY_KEY } = require("./fakeModeration");
const { aiConfig } = require("../config/ai");
const { validateSuggestions } = require("../services/categorySuggestionService");

const URL = "/api/ai/category-suggestions";
const GUITAR = "Just learned my first song on the guitar, and I wrote a small app to track my practice.";

// U: a fresh user for every test, so no test spends another's rate-limit budget.
let ctx, U, B;
let categories;   // the database's category ids, as the service reads them

const suggest = (user, body) => ctx.api("POST", URL, { cookie: user.cookie, body });

before(async () => {
    ctx = await setup();
    B = await ctx.createUser("ai-b");
    categories = (await ctx.db.query("SELECT name FROM post_categories ORDER BY name")).rows.map((r) => r.name);
});

beforeEach(async () => {
    fake.reset();
    U = await ctx.createUser("ai-u");
});

after(async () => {
    const leaks = ctx.findLeaks();
    await ctx.teardown();
    assert.equal(leaks.length, 0, "no password or session material in any response");
});

describe("1. Suggestions are validated against the database", () => {
    test("valid ids come back with their reasons; the request uses strict Structured Outputs with the DB categories", async () => {
        fake.respondWith(() => completed({ suggestions: [
            { categoryId: "Music", reason: "The post is about learning a song on the guitar." },
            { categoryId: "Technology", reason: "It mentions writing a practice-tracking app." }
        ] }));

        const res = await suggest(U, { postText: `  ${GUITAR}  ` });
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("cache-control"), "no-store");
        assert.deepEqual(res.json.data, { suggestions: [
            { categoryId: "Music", reason: "The post is about learning a song on the guitar." },
            { categoryId: "Technology", reason: "It mentions writing a practice-tracking app." }
        ] });

        assert.equal(fake.calls.length, 1);
        const { params, options } = fake.calls[0];
        assert.equal(params.model, aiConfig.model);
        assert.equal(params.store, false);
        const format = params.text.format;
        assert.equal(format.type, "json_schema");
        assert.equal(format.strict, true);
        const items = format.schema.properties.suggestions;
        assert.equal(items.maxItems, 3);
        assert.deepEqual(items.items.required, ["categoryId", "reason"]);
        assert.equal(items.items.additionalProperties, false);
        assert.deepEqual(items.items.properties.categoryId.enum, categories, "ids come from the database");

        const input = JSON.parse(params.input);
        assert.equal(input.postText, GUITAR, "trimmed text is sent");
        assert.deepEqual(input.allowedCategories.map((c) => c.categoryId), categories);
        assert.ok(input.allowedCategories.every((c) => keysOf(c).join() === "categoryId,name"));
        assert.ok(options.signal, "the call has an overall timeout");
    });

    test("categories are re-read on every request (a new category is offered immediately)", async () => {
        const name = `Zz Test ${process.pid}`.slice(0, 30);
        await ctx.db.query("INSERT INTO post_categories (name) VALUES ($1)", [name]);
        try {
            fake.respondWith(() => completed({ suggestions: [{ categoryId: name, reason: "Fits." }] }));
            const res = await suggest(U, { postText: GUITAR });
            assert.deepEqual(res.json.data.suggestions, [{ categoryId: name, reason: "Fits." }]);
            assert.ok(fake.calls[0].params.text.format.schema.properties.suggestions.items.properties.categoryId.enum.includes(name));
        } finally {
            await ctx.db.query("DELETE FROM post_categories WHERE name = $1", [name]);
        }

        // Removed again: the same answer is now dropped.
        const res = await suggest(U, { postText: GUITAR });
        assert.deepEqual(res.json.data.suggestions, []);
    });

    test("hallucinated, wrong-case, duplicate and malformed ids are dropped; at most 3 are returned", async () => {
        fake.respondWith(() => completed({ suggestions: [
            { categoryId: "Guitars", reason: "Invented category." },
            { categoryId: "music", reason: "Wrong case." },
            { categoryId: "Music", reason: "  Learning   a\nsong. " },
            { categoryId: "Music", reason: "Duplicate." },
            { categoryId: 7, reason: "Not a string." },
            { categoryId: "Sports" },
            { categoryId: "Education", reason: "Learning something new." },
            { categoryId: "Technology", reason: "An app." },
            { categoryId: "Gaming", reason: "Fourth valid one." }
        ] }));

        const res = await suggest(U, { postText: GUITAR });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data.suggestions, [
            { categoryId: "Music", reason: "Learning a song." },
            { categoryId: "Education", reason: "Learning something new." },
            { categoryId: "Technology", reason: "An app." }
        ]);
        assert.ok(res.json.data.suggestions.every((s) => categories.includes(s.categoryId)));
    });

    test("no valid match -> an empty list (never an invented or default category)", async () => {
        fake.respondWith(() => completed({ suggestions: [] }));
        assert.deepEqual((await suggest(U, { postText: "asdf qwer" })).json.data, { suggestions: [] });

        fake.respondWith(() => completed({ suggestions: [{ categoryId: "Astrology", reason: "x" }, { categoryId: "Politics", reason: "y" }] }));
        assert.deepEqual((await suggest(U, { postText: "asdf qwer" })).json.data, { suggestions: [] });

        fake.respondWith(() => completed({ wrong: "shape" }));
        assert.deepEqual((await suggest(U, { postText: "asdf qwer" })).json.data, { suggestions: [] });

        fake.respondWith(() => refusal());
        const refused = await suggest(U, { postText: "asdf qwer" });
        assert.equal(refused.status, 200);
        assert.deepEqual(refused.json.data, { suggestions: [] });
    });

    test("long reasons are shortened", () => {
        const [s] = validateSuggestions({ suggestions: [{ categoryId: "Music", reason: "a".repeat(500) }] }, ["Music"]);
        assert.equal(Array.from(s.reason).length, 200);
        assert.ok(s.reason.endsWith("…"));
    });

    test("nothing is saved: the post's category and the database are unchanged", async () => {
        const post = (await ctx.api("POST", "/api/posts", { cookie: U.cookie, body: { title: "Practice", body: GUITAR, category: "Food" } })).json.data.post;
        const audit = async () => (await ctx.db.query("SELECT count(*)::int AS n FROM audit_logs")).rows[0].n;
        const before = await audit();

        fake.respondWith(() => completed({ suggestions: [{ categoryId: "Music", reason: "Guitar." }] }));
        const res = await suggest(U, { postText: GUITAR, postId: post.id });
        assert.equal(res.status, 200);

        const { rows: [row] } = await ctx.db.query("SELECT category FROM posts WHERE id = $1", [post.id]);
        assert.equal(row.category, "Food");
        assert.equal(await audit(), before, "no row was written or changed");
    });
});

describe("2. Input validation", () => {
    test("empty, whitespace-only, non-string and too-long postText -> 400, OpenAI not called", async () => {
        const max = aiConfig.maxInputChars;
        for (const postText of [undefined, "", "   \n ", 42, ["a"], "x".repeat(max + 1)]) {
            const res = await suggest(U, { postText });
            assert.equal(res.status, 400, JSON.stringify(postText)?.slice(0, 40));
            assert.equal(errorCode(res), "VALIDATION_ERROR");
            assert.equal(res.json.error.details[0].field, "postText");
        }
        assert.match((await suggest(U, { postText: "x".repeat(max + 1) })).json.error.details[0].message, new RegExp(`at most ${max}`));
        assert.equal(fake.calls.length, 0);

        // The limit applies to the trimmed text.
        const exact = await suggest(U, { postText: `  ${"x".repeat(max)}  ` });
        assert.equal(exact.status, 200);
    });

    test("bad optional fields -> 400", async () => {
        assert.equal((await suggest(U, { postText: GUITAR, visibility: "friends" })).status, 400);
        assert.equal((await suggest(U, { postText: GUITAR, postId: "12" })).status, 400);
        assert.equal((await suggest(U, { postText: GUITAR, visibility: "private", confirmPrivateSend: "true" })).status, 400);
        assert.equal(fake.calls.length, 0);
    });

    test("unauthenticated -> 401", async () => {
        const res = await ctx.api("POST", URL, { body: { postText: GUITAR } });
        assert.equal(res.status, 401);
        assert.equal(fake.calls.length, 0);
    });
});

describe("3. Private posts need explicit confirmation", () => {
    test("a private post without confirmPrivateSend: true is rejected before anything is sent", async () => {
        for (const extra of [{}, { confirmPrivateSend: false }]) {
            const res = await suggest(U, { postText: GUITAR, visibility: "private", ...extra });
            assert.equal(res.status, 400);
            assert.equal(errorCode(res), "PRIVATE_SEND_NOT_CONFIRMED");
            assert.match(res.json.error.message, /private/i);
            assert.match(res.json.error.message, /confirm/i);
        }
        assert.equal(fake.calls.length, 0, "no private text reached the AI service");

        fake.respondWith(() => completed({ suggestions: [{ categoryId: "Music", reason: "Guitar." }] }));
        const ok = await suggest(U, { postText: GUITAR, visibility: "private", confirmPrivateSend: true });
        assert.equal(ok.status, 200);
        assert.equal(fake.calls.length, 1);
    });

    test("a saved private post (postId) counts as private even if the form omits visibility", async () => {
        const post = (await ctx.api("POST", "/api/posts", {
            cookie: U.cookie, body: { title: "Diary", body: GUITAR, visibility: "private" }
        })).json.data.post;

        const res = await suggest(U, { postText: GUITAR, postId: post.id });
        assert.equal(errorCode(res), "PRIVATE_SEND_NOT_CONFIRMED");
        const asPublic = await suggest(U, { postText: GUITAR, postId: post.id, visibility: "public" });
        assert.equal(errorCode(asPublic), "PRIVATE_SEND_NOT_CONFIRMED", "the saved setting cannot be talked around");
        assert.equal(fake.calls.length, 0);

        assert.equal((await suggest(U, { postText: GUITAR, postId: post.id, confirmPrivateSend: true })).status, 200);

        // Someone else's post id reveals nothing.
        const other = await suggest(B, { postText: GUITAR, postId: post.id });
        assert.equal(other.status, 404);
        assert.equal(errorCode(other), "POST_NOT_FOUND");
    });
});

describe("4. Provider failures become normal errors", () => {
    const cases = [
        ["timeout", () => fake.failWith("timeout"), 504, "AI_TIMEOUT"],
        ["provider 500 quoting a key", () => fake.failWith("server"), 503, "AI_UNAVAILABLE"],
        ["provider 429", () => fake.failWith("rate"), 503, "AI_UNAVAILABLE"],
        ["unparseable output", () => fake.respondWith(() => rawText("{not json")), 502, "AI_BAD_RESPONSE"],
        ["incomplete response", () => fake.respondWith(() => incomplete()), 502, "AI_BAD_RESPONSE"],
        ["unexpected exception", () => fake.respondWith(() => { throw new Error(`boom ${LEAKY_KEY}`); }), 503, "AI_UNAVAILABLE"]
    ];

    for (const [name, arrange, status, code] of cases) {
        test(`${name} -> ${status} ${code}, nothing secret in the response`, async () => {
            const user = await ctx.createUser(`ai-fail-${code.toLowerCase()}`);
            arrange();
            const res = await suggest(user, { postText: GUITAR });
            assert.equal(res.status, status);
            assert.equal(res.json.success, false);
            assert.equal(errorCode(res), code);
            assert.deepEqual(keysOf(res.json.error), ["code", "message"]);
            assert.equal(res.text.includes(LEAKY_KEY), false);
            assert.equal(res.text.includes("sk-"), false);
            assert.doesNotMatch(res.text, /Upstream|boom|Rate limit reached|max_output_tokens/);
        });
    }
});

describe("5. Per-user rate limit", () => {
    test(`the ${aiConfig.rateLimitMax + 1}th request in a window gets 429 RATE_LIMITED; other users are unaffected`, async () => {
        const user = await ctx.createUser("ai-rate");
        // Cheap requests count too (validation fails without calling OpenAI).
        for (let i = 0; i < aiConfig.rateLimitMax - 1; i += 1) {
            assert.equal((await suggest(user, { postText: "" })).status, 400);
        }
        const last = await suggest(user, { postText: GUITAR });
        assert.equal(last.status, 200, "the last request within the limit still works");
        assert.ok(last.headers.get("ratelimit"), "standard RateLimit header");
        assert.ok(last.headers.get("ratelimit-policy"));

        const limited = await suggest(user, { postText: GUITAR });
        assert.equal(limited.status, 429);
        assert.equal(errorCode(limited), "RATE_LIMITED");
        assert.deepEqual(keysOf(limited.json.error), ["code", "message"]);
        const retryAfter = Number(limited.headers.get("retry-after"));
        assert.ok(retryAfter >= 1 && retryAfter <= aiConfig.rateLimitWindowSeconds, `Retry-After ${retryAfter}`);

        const callsBefore = fake.calls.length;
        assert.equal((await suggest(user, { postText: GUITAR })).status, 429);
        assert.equal(fake.calls.length, callsBefore, "limited requests never reach OpenAI");

        // Keyed by user, not IP: another user on the same address still gets through.
        assert.equal((await suggest(B, { postText: GUITAR })).status, 200);
    });
});
