/*
 * Redis cache for GET /api/dashboard.
 *
 * The app talks to the real Redis (127.0.0.1:6379) through a small TCP proxy
 * started here, so the tests can make Redis disappear, hang, and come back
 * without touching the real server. Skipped (and reported as skipped) when no
 * Redis is reachable at 127.0.0.1:6379.
 *
 * Only keys of users created by this run are written; they are deleted at the end.
 */
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const net = require("net");
const { createClient } = require("redis");

const REAL_REDIS_PORT = 6379;

/**
 * TCP proxy to the real Redis that can be stopped, restarted on the same port,
 * or paused. While paused (proxy.hang = true), requests are HELD, not dropped:
 * the connection stays up but Redis does not answer, like a paused or
 * overloaded Redis. resume() delivers them in order, as TCP would.
 */
function createProxy() {
    const sockets = new Set();
    const held = [];   // [upstream socket, chunk] received while paused
    let server = null;
    const proxy = {
        port: 0,
        hang: false,
        resume() {
            proxy.hang = false;
            for (const [upstream, chunk] of held.splice(0)) if (!upstream.destroyed) upstream.write(chunk);
        },
        async start() {
            server = net.createServer((client) => {
                const upstream = net.connect(REAL_REDIS_PORT, "127.0.0.1");
                for (const s of [client, upstream]) {
                    sockets.add(s);
                    s.on("error", () => {});
                    s.on("close", () => { sockets.delete(s); client.destroy(); upstream.destroy(); });
                }
                client.on("data", (chunk) => { if (proxy.hang) held.push([upstream, chunk]); else upstream.write(chunk); });
                upstream.on("data", (chunk) => client.write(chunk));
            });
            await new Promise((resolve) => server.listen(proxy.port, "127.0.0.1", resolve));
            proxy.port = server.address().port;
        },
        async stop() {
            for (const s of sockets) s.destroy();
            await new Promise((resolve) => server.close(resolve));
        }
    };
    return proxy;
}

async function redisReachable() {
    return new Promise((resolve) => {
        const s = net.connect(REAL_REDIS_PORT, "127.0.0.1");
        s.setTimeout(500);
        s.on("connect", () => { s.destroy(); resolve(true); });
        s.on("error", () => resolve(false));
        s.on("timeout", () => { s.destroy(); resolve(false); });
    });
}

let available, proxy, ctx, direct, A, B, cacheKey, CACHE_TTL_SECONDS;
const logs = [];

before(async () => {
    available = await redisReachable();
    if (!available) return;

    proxy = createProxy();
    await proxy.start();
    // Must be set before the app (and config/redis.js) is loaded.
    process.env.REDIS_URL = `redis://127.0.0.1:${proxy.port}`;

    ({ cacheKey, CACHE_TTL_SECONDS } = require("../services/dashboardService"));
    ctx = await require("./helpers").setup();
    direct = createClient({ url: `redis://127.0.0.1:${REAL_REDIS_PORT}` });
    direct.on("error", () => {});
    await direct.connect();

    A = await ctx.createUser("cache-a");
    B = await ctx.createUser("cache-b");
    await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "A secret-ish title", body: "A body text", category: "Food" } });

    // Record console output so the log format can be checked.
    for (const method of ["log", "warn"]) {
        const original = console[method];
        console[method] = (...args) => { logs.push(args.join(" ")); original(...args); };
    }
});

after(async () => {
    if (!available) return;
    await direct.del([7, 30].flatMap((p) => [cacheKey(A.id, p), cacheKey(B.id, p)]));
    direct.destroy();
    await ctx.teardown();
    await proxy.stop().catch(() => {});
});

/** Calls the dashboard and returns { status, source, body, ms, logLines }. */
async function dash(user, query = "") {
    const from = logs.length;
    const started = Date.now();
    const res = await ctx.api("GET", `/api/dashboard${query}`, user ? { cookie: user.cookie } : {});
    return {
        status: res.status,
        source: res.headers.get("x-dashboard-source"),
        cacheControl: res.headers.get("cache-control"),
        json: res.json,
        text: res.text,
        ms: Date.now() - started,
        logLines: logs.slice(from).filter((line) => line.startsWith("[dashboard]"))
    };
}

/** Repeats the request until it is served from Redis (the client reconnects in the background). */
async function waitForRedis(user, timeoutMs = 10000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const r = await dash(user);
        if (r.source === "Redis") return r;
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("the Redis client did not reconnect in time");
}

describe("Dashboard cache", () => {
    test("miss → DB and SETEX with a 60 s TTL; then hit → Redis with an identical body", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        assert.equal(CACHE_TTL_SECONDS, 60);

        const key = cacheKey(A.id, 7);
        assert.equal(key, `dashboard:v2:user:${A.id}:period:7`);
        await waitForRedis(B); // make sure the app's client is connected before measuring a miss
        await direct.del(key);

        const first = await dash(A);
        assert.equal(first.status, 200);
        assert.equal(first.source, "DB");
        assert.equal(first.cacheControl, "private, no-store");
        const ttl = await direct.ttl(key);
        assert.ok(ttl > 50 && ttl <= 60, `ttl ${ttl}`);
        assert.deepEqual(JSON.parse(await direct.get(key)), first.json.data);

        const second = await dash(A);
        assert.equal(second.source, "Redis");
        assert.equal(second.text, first.text, "byte-identical response");
    });

    test("keys are per user and per period; a user only ever gets their own entry", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        await direct.del([cacheKey(B.id, 7), cacheKey(A.id, 30)]);

        const b = await dash(B);
        assert.equal(b.source, "DB", "A's cached entry is never used for B");
        assert.equal(b.json.data.postsByCategory.find((c) => c.name === "Food").count, 0);
        assert.equal((await dash(B)).source, "Redis");

        assert.equal((await dash(A, "?period=30")).source, "DB", "period 30 has its own key");
        assert.equal((await dash(A, "?period=30")).source, "Redis");

        // A userId in the query never selects another user's entry.
        const spoof = await dash(B, `?userId=${A.id}`);
        assert.equal(spoof.text, b.text);
        assert.ok(!(await direct.keys("dashboard:v2:user::*")).length, "no key without a user id");
        assert.throws(() => cacheKey(undefined, 7));
    });

    test("an unusable cached entry is treated as a miss and overwritten", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        const key = cacheKey(A.id, 7);
        await direct.setEx(key, 60, "{not json");
        const r = await dash(A);
        assert.equal(r.source, "DB");
        assert.match(r.logLines[0], /cache=invalid/);
        assert.equal(JSON.parse(await direct.get(key)).period, 7);
    });

    test("exactly one log line per request, with no secrets or content", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        const hit = await dash(A);
        assert.equal(hit.logLines.length, 1);
        assert.match(hit.logLines[0], new RegExp(`^\\[dashboard\\] userId=${A.id} period=7 source=Redis cache=hit ms=\\d+$`));

        const bad = await dash(A, "?period=14");
        assert.equal(bad.status, 400);
        assert.deepEqual(bad.logLines, [bad.logLines[0]]);
        assert.match(bad.logLines[0], new RegExp(`^\\[dashboard\\] userId=${A.id} period=invalid source=none error=VALIDATION_ERROR ms=\\d+$`));

        const all = logs.join("\n");
        for (const secret of [A.token, B.token, A.cookie, A.password, "A secret-ish title", "A body text"]) {
            assert.ok(!all.includes(secret), "log contains a secret or content");
        }
    });

    test("Redis hangs (connected, never answers): falls back to DB after the 250 ms command timeout", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        proxy.hang = true;
        try {
            const r = await dash(A);
            assert.equal(r.status, 200);
            assert.equal(r.source, "DB");
            assert.match(r.logLines[0], /source=DB cache=unavailable/);
            assert.ok(r.ms < 1500, `took ${r.ms} ms`);
        } finally {
            proxy.resume();
        }
    });

    test("Redis down: every request still succeeds from DB, fast; the server keeps running", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        await proxy.stop();

        for (let i = 0; i < 5; i++) {
            const r = await dash(i % 2 ? A : B);
            assert.equal(r.status, 200);
            assert.equal(r.source, "DB");
            assert.equal(r.logLines.length, 1);
            assert.match(r.logLines[0], /source=DB cache=unavailable/);
            assert.ok(r.ms < 1000, `took ${r.ms} ms`);
        }
        assert.equal((await ctx.api("GET", "/api/health")).status, 200);

        const outageWarnings = logs.filter((l) => l.startsWith("[redis] unavailable"));
        assert.ok(outageWarnings.length >= 1 && outageWarnings.length <= 2, "outage logged once, not per retry or request");
        assert.ok(!logs.some((l) => /:\/\/[^@\s]*@/.test(l)), "no credentials from REDIS_URL in logs");
    });

    test("Redis comes back: the client reconnects by itself and serves from cache again", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        await proxy.start(); // same port
        const r = await waitForRedis(A);
        assert.equal(r.status, 200);
        assert.ok(logs.some((l) => l.startsWith("[redis] reconnected")));
    });
});

describe("Invalidation on writes", () => {
    // O owns the posts; X is another user acting on them.
    let O, X, post;

    const write = (user, method, url, body) => ctx.api(method, url, { cookie: user.cookie, body });
    const fresh = async (user, query = "") => {
        const r = await dash(user, query);
        assert.equal(r.source, "DB", "expected a recomputed dashboard after the write");
        assert.equal((await dash(user, query)).source, "Redis", "and cached again right after");
        return r.json.data;
    };
    const stillCached = async (user) => assert.equal((await dash(user)).source, "Redis", "expected the entry to survive");
    const sum = (series) => series.reduce((n, d) => n + d.count, 0);
    const keysOf = (user) => [7, 30].map((p) => cacheKey(user.id, p));

    before(async () => {
        if (!available) return;
        O = await ctx.createUser("inval-owner");
        X = await ctx.createUser("inval-actor");
        await waitForRedis(X);
        await dash(O); await dash(O, "?period=30");
    });
    after(async () => {
        if (available) await direct.del([...keysOf(O), ...keysOf(X)]);
    });

    test("post created, category changed, and post deleted: the owner is invalidated", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        assert.equal((await dash(O)).source, "Redis");

        post = (await write(O, "POST", "/api/posts", { title: "Owner's post", body: "Body", category: "Food" })).json.data.post;
        assert.equal(sum((await fresh(O)).postsOverTime), 1);

        await write(O, "PUT", `/api/posts/${post.id}`, { title: "Owner's post", body: "Body", category: "Travel" });
        const moved = (await fresh(O)).postsByCategory;
        assert.equal(moved.find((c) => c.name === "Food").count, 0);
        assert.equal(moved.find((c) => c.name === "Travel").count, 1);
    });

    test("like and unlike invalidate the post OWNER (both periods), not the actor; no-op repeats invalidate nothing", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        await dash(X); await dash(O, "?period=30");
        assert.equal(await direct.exists(keysOf(O)), 2);

        assert.equal((await write(X, "PUT", `/api/posts/${post.id}/like`)).status, 200);
        assert.equal(await direct.exists(keysOf(O)), 0, "both of the owner's keys are deleted");
        assert.equal(sum((await fresh(O)).likesOverTime), 1);
        assert.equal(sum((await fresh(O, "?period=30")).likesOverTime), 1);
        await stillCached(X);

        await write(X, "PUT", `/api/posts/${post.id}/like`);   // already liked: nothing changes
        await stillCached(O);

        await write(X, "DELETE", `/api/posts/${post.id}/like`);
        assert.equal(sum((await fresh(O)).likesOverTime), 0);
        await write(X, "DELETE", `/api/posts/${post.id}/like`); // not liked: nothing changes
        await stillCached(O);
        await stillCached(X);
    });

    test("comments and replies invalidate the post owner; editing a comment or sharing does not", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        const comment = (await write(X, "POST", `/api/posts/${post.id}/comments`, { body: "Nice" })).json.data.comment;
        assert.ok(!("postOwnerId" in comment), "internal field is not exposed");
        assert.equal(sum((await fresh(O)).commentsOverTime), 1);
        await stillCached(X);

        await write(X, "POST", `/api/comments/${comment.id}/replies`, { body: "Reply" });
        assert.equal(sum((await fresh(O)).commentsOverTime), 2);

        // A clean edit keeps the comment published: no metric changes, no invalidation.
        await write(X, "PUT", `/api/comments/${comment.id}`, { body: "Edited" });
        await stillCached(O);

        // An edit that gets the comment flagged hides it: the owner's cached
        // count must drop at once, so the entry is invalidated.
        await write(X, "PUT", `/api/comments/${comment.id}`, { body: "You're worthless. Everyone should mock you." });
        assert.equal(sum((await fresh(O)).commentsOverTime), 1, "the hidden comment is no longer counted");
        await write(X, "PUT", `/api/comments/${comment.id}`, { body: "Edited" });
        assert.equal(sum((await fresh(O)).commentsOverTime), 2, "published again, counted again");
        await stillCached(O);
        await write(X, "POST", `/api/posts/${post.id}/shares`, { userId: O.id });
        await stillCached(O);

        // Deleting the comment also removes its reply (cascade): both disappear.
        await write(X, "DELETE", `/api/comments/${comment.id}`);
        assert.equal(sum((await fresh(O)).commentsOverTime), 0);
    });

    test("Redis hangs during a write: the write succeeds within the timeout and the failure is logged", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        proxy.hang = true;
        try {
            const from = logs.length;
            const started = Date.now();
            const res = await write(X, "PUT", `/api/posts/${post.id}/like`);
            assert.equal(res.status, 200);
            assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
            assert.ok(logs.slice(from).some((l) => l.startsWith(`[dashboard] cache invalidation failed userId=${O.id} (Redis command timed out`)));
        } finally {
            proxy.resume();
        }
        await direct.del(keysOf(O));
    });

    test("Redis down during writes: posting, commenting and liking still work; the TTL bounds the missed update", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        const before = await fresh(O);   // cached with the current numbers
        await proxy.stop();

        const from = logs.length;
        assert.equal((await write(X, "DELETE", `/api/posts/${post.id}/like`)).status, 200);
        assert.equal((await write(X, "POST", `/api/posts/${post.id}/comments`, { body: "During outage" })).status, 201);
        assert.equal((await write(O, "POST", "/api/posts", { title: "Outage post", body: "Body" })).status, 201);
        const failures = logs.slice(from).filter((l) => l.startsWith(`[dashboard] cache invalidation failed userId=${O.id}`));
        assert.equal(failures.length, 3, "each missed invalidation is logged");
        assert.ok(!logs.slice(from).some((l) => l.includes("During outage") || l.includes("Outage post")), "no content in logs");

        await proxy.start();
        const stale = await waitForRedis(O);
        // The entry written before the outage is still served: the invalidations were missed...
        assert.deepEqual(stale.json.data, before);
        // ...but it can live at most CACHE_TTL_SECONDS. Simulate its expiry:
        assert.ok((await direct.ttl(cacheKey(O.id, 7))) <= CACHE_TTL_SECONDS);
        await direct.del(keysOf(O));
        const after = await fresh(O);
        assert.equal(sum(after.postsOverTime), sum(before.postsOverTime) + 1);
        assert.equal(sum(after.commentsOverTime), sum(before.commentsOverTime) + 1);
        assert.equal(sum(after.likesOverTime), sum(before.likesOverTime) - 1);
    });

    test("deleting the post invalidates the owner", async (t) => {
        if (!available) return t.skip("no Redis at 127.0.0.1:6379");
        const before = (await dash(O)).json.data;   // cached or not
        await write(O, "DELETE", `/api/posts/${post.id}`);
        const after = await fresh(O);
        assert.equal(sum(after.postsOverTime), sum(before.postsOverTime) - 1);
        assert.equal(sum(after.commentsOverTime), 0, "its comments went with it");
    });
});
