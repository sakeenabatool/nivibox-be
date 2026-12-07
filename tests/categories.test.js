const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode } = require("./helpers");

const PREDEFINED = [
    "Education", "Food", "Gaming", "General", "Health & Fitness",
    "Movies & TV", "Music", "Sports", "Technology", "Travel"
];

let ctx, A, B;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("cat-a");
    B = await ctx.createUser("cat-b");
});
after(async () => { await ctx.teardown(); });

const create = (user, body) => ctx.api("POST", "/api/posts", { cookie: user.cookie, body });

describe("Category list", () => {
    test("GET /api/categories returns the 10 predefined names, alphabetical", async () => {
        const res = await ctx.api("GET", "/api/categories", { cookie: A.cookie });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data, { categories: PREDEFINED });
    });

    test("requires a session", async () => {
        assert.equal((await ctx.api("GET", "/api/categories")).status, 401);
    });
});

describe("Choosing a category", () => {
    test("a new post gets the chosen category", async () => {
        const res = await create(A, { title: "Ramen", body: "Recipe", category: "Food" });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.post.category, "Food");

        const loaded = await ctx.api("GET", `/api/posts/${res.json.data.post.id}`, { cookie: B.cookie });
        assert.equal(loaded.json.data.post.category, "Food");
    });

    test("every predefined category is accepted, including names with & and spaces", async () => {
        for (const category of PREDEFINED) {
            const res = await create(A, { title: `In ${category}`, body: "x", category });
            assert.equal(res.status, 201, category);
            assert.equal(res.json.data.post.category, category);
        }
    });

    test("without a category a post is General", async () => {
        const res = await create(A, { title: "Plain", body: "x" });
        assert.equal(res.json.data.post.category, "General");
        const blank = await create(A, { title: "Blank", body: "x", category: "   " });
        assert.equal(blank.json.data.post.category, "General", "a blank category counts as omitted");
    });

    test("an unknown or malformed category is rejected and nothing is created", async () => {
        const before = (await ctx.api("GET", `/api/users/${A.id}/posts?limit=1`, { cookie: A.cookie })).json.meta.total;

        // Names are exact and case-sensitive ("food" is not "Food").
        for (const category of ["Cooking", "food", 5, ["Food"], "x".repeat(31)]) {
            const res = await create(A, { title: "Bad", body: "x", category });
            assert.equal(res.status, 400, JSON.stringify(category));
            assert.equal(errorCode(res), "VALIDATION_ERROR");
            assert.equal(res.json.error.details[0].field, "category");
        }

        const after = (await ctx.api("GET", `/api/users/${A.id}/posts?limit=1`, { cookie: A.cookie })).json.meta.total;
        assert.equal(after, before);
    });
});

describe("Changing a post's category", () => {
    let post;

    before(async () => {
        post = (await create(A, { title: "Movable", body: "x", category: "Music" })).json.data.post;
    });

    test("the owner can change it", async () => {
        const res = await ctx.api("PUT", `/api/posts/${post.id}`, {
            cookie: A.cookie, body: { title: "Movable", body: "x", category: "Gaming" }
        });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.post.category, "Gaming");
    });

    test("an edit without a category keeps the current one", async () => {
        const res = await ctx.api("PUT", `/api/posts/${post.id}`, { cookie: A.cookie, body: { title: "Renamed", body: "y" } });
        assert.equal(res.json.data.post.title, "Renamed");
        assert.equal(res.json.data.post.category, "Gaming");
    });

    test("an unknown category is rejected and the post is unchanged", async () => {
        const res = await ctx.api("PUT", `/api/posts/${post.id}`, {
            cookie: A.cookie, body: { title: "Changed?", body: "z", category: "Nope" }
        });
        assert.equal(errorCode(res), "VALIDATION_ERROR");
        const loaded = (await ctx.api("GET", `/api/posts/${post.id}`, { cookie: A.cookie })).json.data.post;
        assert.equal(loaded.title, "Renamed");
        assert.equal(loaded.category, "Gaming");
    });

    test("only the owner can change it", async () => {
        const res = await ctx.api("PUT", `/api/posts/${post.id}`, {
            cookie: B.cookie, body: { title: "Mine", body: "x", category: "Food" }
        });
        assert.equal(errorCode(res), "FORBIDDEN");
    });
});

describe("Filtering the feed", () => {
    test("?category= returns only that category, newest first, with a matching total", async () => {
        const mine = (await create(B, { title: "Trip", body: "x", category: "Travel" })).json.data.post;

        const res = await ctx.api("GET", "/api/posts?category=Travel&limit=100", { cookie: A.cookie });
        assert.equal(res.status, 200);
        assert.ok(res.json.data.length > 0);
        assert.ok(res.json.data.every((p) => p.category === "Travel"));
        assert.equal(res.json.data[0].id, mine.id);
        assert.equal(res.json.meta.total, res.json.data.length);
    });

    test("names with & are matched when URL-encoded", async () => {
        const res = await ctx.api("GET", `/api/posts?category=${encodeURIComponent("Movies & TV")}`, { cookie: A.cookie });
        assert.equal(res.status, 200);
        assert.ok(res.json.data.every((p) => p.category === "Movies & TV"));
    });

    test("an unknown or repeated category is rejected; an empty one means All", async () => {
        assert.equal(errorCode(await ctx.api("GET", "/api/posts?category=Nope", { cookie: A.cookie })), "VALIDATION_ERROR");
        assert.equal(errorCode(await ctx.api("GET", "/api/posts?category=Food&category=Music", { cookie: A.cookie })), "VALIDATION_ERROR");

        const all = await ctx.api("GET", "/api/posts?category=&limit=100", { cookie: A.cookie });
        assert.equal(all.status, 200);
        assert.ok(new Set(all.json.data.map((p) => p.category)).size > 1);
    });
});
