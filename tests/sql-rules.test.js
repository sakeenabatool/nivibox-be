/**
 * The visibility rules (services/visibility.js) and the name-change cooldown
 * (utils/nameChange.js) are SQL fragments evaluated by PostgreSQL, so they are
 * tested against the real test database rather than as JavaScript strings.
 *
 * Every case runs inside ONE transaction that is rolled back at the end:
 * the rows below never become visible to other tests and nothing is left
 * behind. Inside a transaction now() is fixed, which makes the time
 * boundaries exact.
 */
const crypto = require("crypto");
const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const { setup } = require("./helpers");
const visibility = require("../services/visibility");
const { NAME_CHANGE_AVAILABLE_AT, NAME_CHANGE_COOLDOWN_HOURS } = require("../utils/nameChange");

let ctx, client;
const U = {};    // owner, viewer, blockedByOwner, blockerOfOwner
const P = {};    // published public, published private, pending, rejected

async function insertUser(label) {
    const email = `nivibox.test.sql-${label}.${crypto.randomBytes(4).toString("hex")}@example.com`;
    const { rows } = await client.query("INSERT INTO users (name, email) VALUES ($1, $2) RETURNING id", [`SQL ${label}`, email]);
    return rows[0].id;
}

async function insertPost(userId, status, visibilityValue) {
    const { rows } = await client.query(
        `INSERT INTO posts (user_id, title, body, moderation_status, visibility)
         VALUES ($1, 'SQL rule post', 'Body', $2, $3) RETURNING id`,
        [userId, status, visibilityValue]
    );
    return rows[0].id;
}

before(async () => {
    ctx = await setup();
    client = await ctx.db.connect();
    await client.query("BEGIN");

    for (const label of ["owner", "viewer", "blockedByOwner", "blockerOfOwner"]) U[label] = await insertUser(label);
    await client.query("INSERT INTO blocked_users (blocker_id, blocked_id) VALUES ($1, $2), ($3, $1)",
        [U.owner, U.blockedByOwner, U.blockerOfOwner]);

    P.public = await insertPost(U.owner, "published", "public");
    P.private = await insertPost(U.owner, "published", "private");
    P.pending = await insertPost(U.owner, "pending_review", "public");
    P.rejected = await insertPost(U.owner, "rejected", "public");
});

after(async () => {
    await client.query("ROLLBACK");
    client.release();
    await ctx.teardown();
});

const allPostIds = () => Object.values(P);
const nameOf = (id) => Object.keys(P).find((key) => P[key] === id);

/** Names of the owner's posts that match a visibility condition for the viewer in $1. */
async function matching(condition, viewerId) {
    const { rows } = await client.query(
        `SELECT p.id FROM posts p WHERE p.id = ANY($2::int[]) AND ${condition} ORDER BY p.id`,
        [viewerId, allPostIds()]
    );
    return rows.map((row) => nameOf(row.id));
}

describe("Post visibility (POST_VISIBLE_TO_VIEWER)", () => {
    test("the owner sees all of their own posts: public, private, pending and rejected", async () => {
        assert.deepEqual(await matching(visibility.POST_VISIBLE_TO_VIEWER, U.owner), ["public", "private", "pending", "rejected"]);
    });

    test("another user sees only the published public post", async () => {
        assert.deepEqual(await matching(visibility.POST_VISIBLE_TO_VIEWER, U.viewer), ["public"]);
    });

    test("a block in either direction hides every post, even the public one", async () => {
        assert.deepEqual(await matching(visibility.POST_VISIBLE_TO_VIEWER, U.blockedByOwner), []);
        assert.deepEqual(await matching(visibility.POST_VISIBLE_TO_VIEWER, U.blockerOfOwner), []);
    });
});

describe("Post interaction (POST_OPEN_TO_VIEWER: like, comment)", () => {
    test("the owner can interact with their published posts only, including the private one", async () => {
        assert.deepEqual(await matching(visibility.POST_OPEN_TO_VIEWER, U.owner), ["public", "private"]);
    });

    test("another user can interact only with the published public post; blocked users with none", async () => {
        assert.deepEqual(await matching(visibility.POST_OPEN_TO_VIEWER, U.viewer), ["public"]);
        assert.deepEqual(await matching(visibility.POST_OPEN_TO_VIEWER, U.blockedByOwner), []);
        assert.deepEqual(await matching(visibility.POST_OPEN_TO_VIEWER, U.blockerOfOwner), []);
    });
});

describe("Sharing (POST_OPEN_TO_RECIPIENT)", () => {
    async function shareable(recipientId) {
        const { rows } = await client.query(
            `SELECT p.id FROM posts p WHERE $1::int IS NOT NULL AND p.id = ANY($3::int[]) AND ${visibility.POST_OPEN_TO_RECIPIENT} ORDER BY p.id`,
            [U.owner, recipientId, allPostIds()]
        );
        return rows.map((row) => nameOf(row.id));
    }

    test("only the published public post can be shared, and never with a blocked user", async () => {
        assert.deepEqual(await shareable(U.viewer), ["public"]);
        assert.deepEqual(await shareable(U.blockedByOwner), []);
        assert.deepEqual(await shareable(U.blockerOfOwner), []);
    });

    test("a private post cannot be shared even with its own author as recipient", async () => {
        assert.deepEqual(await shareable(U.owner), ["public"]);
    });
});

describe("Comment visibility (COMMENT_VISIBLE_TO_VIEWER)", () => {
    test("a pending comment is visible only to its author; a published one to everyone", async () => {
        const insert = async (userId, status) => (await client.query(
            "INSERT INTO comments (post_id, user_id, body, moderation_status) VALUES ($1, $2, 'c', $3) RETURNING id",
            [P.public, userId, status])).rows[0].id;
        const published = await insert(U.owner, "published");
        const pending = await insert(U.viewer, "pending_review");

        const visibleTo = async (viewerId) => (await client.query(
            `SELECT c.id FROM comments c WHERE c.id = ANY($2::int[]) AND ${visibility.COMMENT_VISIBLE_TO_VIEWER} ORDER BY c.id`,
            [viewerId, [published, pending]])).rows.map((row) => row.id);

        assert.deepEqual(await visibleTo(U.viewer), [published, pending]);
        assert.deepEqual(await visibleTo(U.owner), [published]);
    });
});

describe("Name-change cooldown (NAME_CHANGE_AVAILABLE_AT, 6 days = 144 hours)", () => {
    async function availableAfter(interval) {
        const userId = await insertUser(`name-${interval.replace(/\W+/g, "-")}`);
        if (interval !== "never") {
            await client.query(
                "INSERT INTO user_name_changes (user_id, old_name, new_name, changed_at) VALUES ($1, 'Old', 'New', now() - $2::interval)",
                [userId, interval]
            );
        }
        const { rows } = await client.query(
            `SELECT ${NAME_CHANGE_AVAILABLE_AT} AS available_at, now() AS now FROM users u WHERE u.id = $1`, [userId]);
        return rows[0];
    }

    test("the cooldown is 144 hours", () => {
        assert.equal(NAME_CHANGE_COOLDOWN_HOURS, 144);
    });

    test("a user who never changed their name may change it now", async () => {
        assert.equal((await availableAfter("never")).available_at, null);
    });

    test("5 days 23 hours after a change: still blocked, available exactly 1 hour later", async () => {
        const { available_at: availableAt, now } = await availableAfter("5 days 23 hours");
        assert.ok(availableAt instanceof Date);
        assert.equal(availableAt.getTime() - now.getTime(), 3600 * 1000);
    });

    test("1 second before 6 days: still blocked", async () => {
        assert.notEqual((await availableAfter("143 hours 59 minutes 59 seconds")).available_at, null);
    });

    test("exactly 6 days after a change, and later: allowed", async () => {
        assert.equal((await availableAfter("6 days")).available_at, null);
        assert.equal((await availableAfter("30 days")).available_at, null);
    });

    test("only the NEWEST change counts", async () => {
        const userId = await insertUser("name-two-changes");
        await client.query(
            `INSERT INTO user_name_changes (user_id, old_name, new_name, changed_at)
             VALUES ($1, 'A', 'B', now() - interval '30 days'), ($1, 'B', 'C', now() - interval '1 day')`, [userId]);
        const { rows } = await client.query(`SELECT ${NAME_CHANGE_AVAILABLE_AT} AS available_at, now() AS now FROM users u WHERE u.id = $1`, [userId]);
        assert.equal(rows[0].available_at.getTime() - rows[0].now.getTime(), 5 * 24 * 3600 * 1000);
    });
});
