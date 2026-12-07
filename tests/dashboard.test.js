/*
 * GET /api/dashboard (docs/DASHBOARD_API.md): the aggregates. Timestamps of
 * this run's own test rows are moved with SQL to place activity on specific
 * Karachi days.
 *
 * These tests change data and immediately expect fresh numbers, so the 60 s
 * Redis cache is taken out of the picture: REDIS_URL points at a port nothing
 * listens on (set before the app loads), and every request falls back to
 * PostgreSQL. That fallback is itself part of the contract. The cache is
 * tested in dashboard-cache.test.js.
 */
process.env.REDIS_URL = "redis://127.0.0.1:1";

const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode } = require("./helpers");

let ctx, A, B, C, today;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("dash-a");
    B = await ctx.createUser("dash-b");
    C = await ctx.createUser("dash-c");
    today = (await ctx.db.query("SELECT to_char((now() AT TIME ZONE 'Asia/Karachi')::date, 'YYYY-MM-DD') AS d")).rows[0].d;
});
after(async () => { await ctx.teardown(); });

const dashboard = async (user, query = "") => ctx.api("GET", `/api/dashboard${query}`, { cookie: user.cookie });
const data = async (user, query) => (await dashboard(user, query)).json.data;
const createPost = async (user, title, category, body = "Body") =>
    (await ctx.api("POST", "/api/posts", { cookie: user.cookie, body: { title, body, category } })).json.data.post;
const comment = async (user, postId, body = "c") =>
    (await ctx.api("POST", `/api/posts/${postId}/comments`, { cookie: user.cookie, body: { body } })).json.data.comment;
const like = (user, postId) => ctx.api("PUT", `/api/posts/${postId}/like`, { cookie: user.cookie });

/** 'YYYY-MM-DD' that many days before today (Karachi). */
function daysAgo(n) {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - n);
    return d.toISOString().slice(0, 10);
}
/** SQL timestamptz for a Karachi local time on a given day, e.g. at(daysAgo(1), "23:59"). */
const karachi = (day, time) => `('${day} ${time}'::timestamp AT TIME ZONE 'Asia/Karachi')`;
const countOn = (series, day) => series.find((d) => d.date === day).count;
const total = (series) => series.reduce((sum, d) => sum + d.count, 0);

describe("Request handling", () => {
    test("401 without a session, with the standard error body", async () => {
        const res = await ctx.api("GET", "/api/dashboard");
        assert.equal(res.status, 401);
        assert.deepEqual(res.json, { success: false, error: { code: "UNAUTHENTICATED", message: "Authentication required" } });
    });

    test("period defaults to 7; 7 and 30 are accepted; empty means 7", async () => {
        for (const [query, period] of [["", 7], ["?period=", 7], ["?period=7", 7], ["?period=30", 30]]) {
            const res = await dashboard(A, query);
            assert.equal(res.status, 200, query);
            assert.equal(res.json.data.period, period, query);
            for (const key of ["postsOverTime", "commentsOverTime", "likesOverTime"]) {
                assert.equal(res.json.data[key].length, period, `${query} ${key}`);
            }
        }
    });

    test("any other period is 400 VALIDATION_ERROR with field details", async () => {
        for (const bad of ["1", "14", "07", "7.0", "%207", "-7", "abc", "30days", "7&period=30"]) {
            const res = await dashboard(A, `?period=${bad}`);
            assert.equal(res.status, 400, bad);
            assert.deepEqual(res.json, {
                success: false,
                error: {
                    code: "VALIDATION_ERROR",
                    message: "Request validation failed",
                    details: [{ field: "period", message: "period must be 7 or 30" }]
                }
            }, bad);
        }
    });
});

describe("Shape for a user with no activity", () => {
    test("zero-filled series, all 10 categories, empty topPosts, every isEmpty flag true", async () => {
        const d = await data(C, "?period=7");
        assert.deepEqual(Object.keys(d), [
            "period", "timezone", "startDate", "endDate", "postsOverTime", "commentsOverTime",
            "likesOverTime", "postsByCategory", "topPosts", "isEmpty"
        ]);
        assert.equal(d.timezone, "Asia/Karachi");
        assert.equal(d.endDate, today);
        assert.equal(d.startDate, daysAgo(6));
        assert.deepEqual(d.postsOverTime.map((x) => x.date), Array.from({ length: 7 }, (_, i) => daysAgo(6 - i)));
        assert.ok([d.postsOverTime, d.commentsOverTime, d.likesOverTime].every((s) => s.every((x) => x.count === 0)));

        const categories = (await ctx.api("GET", "/api/categories", { cookie: C.cookie })).json.data.categories;
        assert.deepEqual(d.postsByCategory, categories.map((name) => ({ categoryId: name, name, count: 0 })));
        assert.equal(d.postsByCategory.length, 10);

        assert.deepEqual(d.topPosts, []);
        assert.deepEqual(d.isEmpty, {
            overall: true, postsOverTime: true, commentsOverTime: true,
            likesOverTime: true, postsByCategory: true, topPosts: true
        });
    });
});

describe("What is counted", () => {
    let p1, p2, bPost;

    before(async () => {
        p1 = await createPost(A, "Tech post", "Technology");
        p2 = await createPost(A, "Food post", "Food");
        bPost = await createPost(B, "B's post", "Music");

        await like(B, p1.id);
        await like(A, p1.id);                         // self-like
        await like(C, bPost.id);                      // on someone else's post
        const c1 = await comment(B, p1.id);
        await ctx.api("POST", `/api/comments/${c1.id}/replies`, { cookie: A.cookie, body: { body: "reply" } }); // own reply
        await comment(C, bPost.id);
        await ctx.api("POST", `/api/posts/${p1.id}/shares`, { cookie: A.cookie, body: { userId: B.id } });
    });

    test("only the caller's own posts are aggregated; activity from anyone on them counts", async () => {
        const a = await data(A);
        assert.equal(countOn(a.postsOverTime, today), 2);
        assert.equal(countOn(a.likesOverTime, today), 2, "B's like + A's self-like; C's like on B's post is not A's");
        assert.equal(countOn(a.commentsOverTime, today), 2, "B's comment + A's own reply");
        assert.equal(a.postsByCategory.find((c) => c.name === "Technology").count, 1);
        assert.equal(a.postsByCategory.find((c) => c.name === "Food").count, 1);
        assert.equal(a.postsByCategory.find((c) => c.name === "Music").count, 0, "B's Music post is not A's");
        assert.equal(a.isEmpty.overall, false);

        const b = await data(B);
        assert.equal(total(b.postsOverTime), 1);
        assert.equal(total(b.likesOverTime), 1);
        assert.equal(total(b.commentsOverTime), 1);
        assert.deepEqual(b.topPosts.map((p) => p.postId), [bPost.id]);
    });

    test("a userId in the query is ignored: always the caller's dashboard", async () => {
        assert.deepEqual(await data(A, `?userId=${B.id}`), await data(A));
    });

    test("shares change nothing and there is no shareCount", async () => {
        const before = await data(A);
        await ctx.api("POST", `/api/posts/${p1.id}/shares`, { cookie: A.cookie, body: { userId: C.id } });
        const afterShare = await data(A);
        assert.deepEqual(afterShare, before);
        assert.ok(!JSON.stringify(afterShare).includes("share"));
    });

    test("likes and comments from a user blocked later are still counted", async () => {
        const before = await data(A);
        await ctx.api("POST", `/api/blocks/${B.id}`, { cookie: A.cookie });
        assert.deepEqual(await data(A), before);
        // ...but B can no longer add any.
        assert.equal((await like(B, p2.id)).status, 404);
        await ctx.api("DELETE", `/api/blocks/${B.id}`, { cookie: A.cookie });
    });

    test("no other user's identity or content appears", async () => {
        const text = JSON.stringify(await data(A));
        for (const other of [B, C]) assert.ok(!text.includes(other.name), "no names of others");
        assert.ok(!text.includes("B's post"));
    });
});

describe("Daily buckets in Asia/Karachi", () => {
    let D, post;

    before(async () => {
        D = await ctx.createUser("dash-d");
        post = await createPost(D, "Boundary", "General");
    });

    test("00:30 Karachi (19:30 UTC the day before) counts on the Karachi day", async () => {
        await ctx.db.query(`UPDATE posts SET created_at = ${karachi(daysAgo(1), "00:30")} WHERE id = $1 AND user_id = $2`, [post.id, D.id]);
        const d = await data(D);
        assert.equal(countOn(d.postsOverTime, daysAgo(1)), 1);
        assert.equal(countOn(d.postsOverTime, daysAgo(2)), 0, "not the UTC date");
    });

    test("23:59:59 Karachi stays on that day; the range edges are inclusive", async () => {
        await ctx.db.query(`UPDATE posts SET created_at = ${karachi(daysAgo(6), "23:59:59")} WHERE id = $1`, [post.id]);
        assert.equal(countOn((await data(D)).postsOverTime, daysAgo(6)), 1, "first day of the 7-day range");

        await ctx.db.query(`UPDATE posts SET created_at = ${karachi(daysAgo(6), "00:00")} WHERE id = $1`, [post.id]);
        assert.equal(countOn((await data(D)).postsOverTime, daysAgo(6)), 1, "start of the first day");

        await ctx.db.query(`UPDATE posts SET created_at = ${karachi(daysAgo(6), "00:00")} - interval '1 second' WHERE id = $1`, [post.id]);
        const d7 = await data(D);
        assert.equal(total(d7.postsOverTime), 0, "one second earlier is outside the 7-day range");
        assert.equal(d7.postsByCategory.find((c) => c.name === "General").count, 0, "categories use the same range");
        const d30 = await data(D, "?period=30");
        assert.equal(countOn(d30.postsOverTime, daysAgo(7)), 1, "but inside the 30-day range");
        assert.equal(d30.postsByCategory.find((c) => c.name === "General").count, 1);
    });

    test("likes and comments are bucketed by their own timestamps", async () => {
        await like(A, post.id);
        const c = await comment(A, post.id);
        await ctx.db.query(`UPDATE post_likes SET created_at = ${karachi(daysAgo(3), "04:00")} WHERE post_id = $1 AND user_id = $2`, [post.id, A.id]);
        await ctx.db.query(`UPDATE comments SET created_at = ${karachi(daysAgo(2), "22:00")} WHERE id = $1`, [c.id]);

        const d = await data(D);
        assert.equal(countOn(d.likesOverTime, daysAgo(3)), 1);
        assert.equal(countOn(d.commentsOverTime, daysAgo(2)), 1);
        assert.equal(total(d.likesOverTime), 1);
        assert.equal(total(d.commentsOverTime), 1);
        // The post itself is older than the 7-day range but still a top post.
        assert.deepEqual(d.topPosts.map((p) => [p.postId, p.likeCount, p.commentCount]), [[post.id, 1, 1]]);
        assert.equal(total(d.postsOverTime), 0);
    });
});

describe("topPosts", () => {
    let E, posts;

    before(async () => {
        E = await ctx.createUser("dash-e");
        const others = [A, B, C];
        posts = [];
        for (let i = 0; i < 7; i++) posts.push(await createPost(E, `Post ${i}`, "General", `Body ${i}`));
        // likes: p0 1, p1 3, p2 2, p3 2, p4 0, p5 1, p6 0. comments: p2 2, p3 1, p4 1, p5 1.
        const likes = [1, 3, 2, 2, 0, 1, 0];
        const comments = [0, 0, 2, 1, 1, 1, 0];
        for (let i = 0; i < 7; i++) {
            for (let k = 0; k < likes[i]; k++) await like(others[k], posts[i].id);
            for (let k = 0; k < comments[i]; k++) await comment(others[k], posts[i].id);
        }
    });

    test("at most 5, by likes, then comments, then newest; posts without activity are left out", async () => {
        const top = (await data(E)).topPosts;
        // p1 (3), p2 (2 likes, 2 comments), p3 (2, 1), then p5 and p0 tie at 1 like:
        // p5 has a comment, so it ranks first. p4 (comment only) is 6th and is cut.
        assert.deepEqual(top.map((p) => p.postId), [1, 2, 3, 5, 0].map((i) => posts[i].id));
        assert.deepEqual(top.map((p) => [p.likeCount, p.commentCount]), [[3, 0], [2, 2], [2, 1], [1, 1], [1, 0]]);
        assert.deepEqual(Object.keys(top[0]), ["postId", "title", "snippet", "category", "createdAt", "likeCount", "commentCount"]);
    });

    test("equal counts: the newest post wins", async () => {
        const F = await ctx.createUser("dash-f");
        const older = await createPost(F, "Older", "General");
        const newer = await createPost(F, "Newer", "General");
        await like(A, older.id);
        await like(A, newer.id);
        assert.deepEqual((await data(F)).topPosts.map((p) => p.postId), [newer.id, older.id]);
    });

    test("snippet: whitespace collapsed, at most 120 characters, ellipsis only when cut", async () => {
        const G = await ctx.createUser("dash-g");
        const short = await createPost(G, "Short", "General", "  Hello\n\n   world  ");
        const long = await createPost(G, "Long", "General", "😀".repeat(200));
        await like(A, short.id);
        await like(A, long.id);
        const top = (await data(G)).topPosts;
        assert.equal(top.find((p) => p.postId === short.id).snippet, "Hello world");
        assert.equal(top.find((p) => p.postId === long.id).snippet, `${"😀".repeat(120)}…`);
    });

    test("deleting a post removes its activity everywhere", async () => {
        await ctx.api("DELETE", `/api/posts/${posts[1].id}`, { cookie: E.cookie });
        const d = await data(E);
        assert.ok(!d.topPosts.some((p) => p.postId === posts[1].id));
        assert.equal(total(d.likesOverTime), 6);
        assert.equal(total(d.postsOverTime), 6);
    });

    test("no secrets leak in any response", () => {
        assert.deepEqual(ctx.findLeaks(), []);
    });
});
