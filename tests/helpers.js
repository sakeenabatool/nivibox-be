/**
 * Shared helpers for the Nivibox backend test suite (node:test).
 *
 * - Starts the real Express app in-process on a random free port.
 * - Talks to it over real HTTP with fetch, carrying the session cookie the
 *   way a browser would.
 * - Records every response body so each test file can assert that no
 *   password hash, session token or token hash ever leaks.
 * - Creates uniquely named test users (email prefix "nivibox.test.") and
 *   deletes ONLY the users created by the current run when it finishes.
 *   ON DELETE CASCADE then removes their sessions, posts, comments, chats,
 *   messages, blocks, photo rows and name-change history; their photo FILES
 *   are deleted from disk as well. Sample data is never touched.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = require("../app");
const pool = require("../config/db");
const { AVATAR_DIR } = require("../utils/avatar");
const { closeRedis } = require("../config/redis");
const { setModerationClient } = require("../services/moderationService");
const { fake: fakeModeration } = require("./fakeModeration");
const { setAiClient } = require("../services/aiClient");
const { fake: fakeAi } = require("./fakeAi");
const { setEmailTransport } = require("../services/emailClient");
const { flushNotifications, resetThrottle } = require("../services/notificationService");
const { fake: fakeEmail } = require("./fakeEmail");
const { assertTestDatabase } = require("../scripts/migrateTest");

const ORIGIN = app.locals.clientOrigin;
const TEST_EMAIL_PREFIX = "nivibox.test.";
const PASSWORD = "Correct-Horse-9";

// Ids of the original sample data observed before development started.
const SAMPLE = { userIds: [2, 3, 4], postIds: [2, 5], comments1Ids: [3] };

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

function startServer() {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, (error) => (error ? reject(error) : resolve(server)));
    });
}

/**
 * Creates a test context: server, HTTP client, user factory and teardown.
 */
async function setup() {
    // Tests create and delete rows, so they only ever run against a dedicated
    // test database (nivibox_test locally and in CI), never the development
    // database. `npm test` loads backend/.env.test, which sets DB_NAME.
    assertTestDatabase(process.env.DB_NAME);

    // Every suite uses the fake OpenAI client: tests never make network calls.
    fakeModeration.reset();
    setModerationClient(fakeModeration);
    fakeAi.reset();
    setAiClient(fakeAi);
    // ...and the fake Brevo transport: no real email is ever sent, even when
    // backend/.env holds a real BREVO_API_KEY.
    fakeEmail.reset();
    resetThrottle();
    setEmailTransport(fakeEmail.send);

    const server = await startServer();
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const createdUserIds = [];
    const responses = [];   // { method, url, text } for leak checks
    const rawTokens = [];   // every session token the server has issued to us

    /**
     * HTTP request helper.
     * options: body (JSON-encoded), rawBody (sent as-is), formData (multipart,
     *          boundary set by fetch), cookie, origin, headers (extra), contentType
     */
    async function api(method, url, options = {}) {
        const headers = { ...(options.headers || {}) };

        if (options.origin !== null) headers.Origin = options.origin || ORIGIN;
        if (options.cookie) headers.Cookie = options.cookie;

        let body;
        if (options.formData !== undefined) {
            body = options.formData;
        } else if (options.rawBody !== undefined) {
            body = options.rawBody;
            headers["Content-Type"] = options.contentType || "application/json";
        } else if (options.body !== undefined) {
            body = JSON.stringify(options.body);
            headers["Content-Type"] = options.contentType || "application/json";
        }

        const res = await fetch(baseUrl + url, { method, headers, body });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }

        const setCookie = res.headers.getSetCookie();
        const sessionCookie = setCookie.find((c) => c.startsWith("nivibox_session=") && !c.startsWith("nivibox_session=;"));
        if (sessionCookie) rawTokens.push(decodeURIComponent(sessionCookie.split(";")[0].split("=")[1]));

        responses.push({ method, url, text });
        return { status: res.status, json, text, headers: res.headers, setCookie, sessionCookie };
    }

    /** Registers a fresh user and returns { id, name, email, password, cookie, token }. */
    async function createUser(label) {
        const unique = `${Date.now()}.${crypto.randomBytes(3).toString("hex")}`;
        const email = `${TEST_EMAIL_PREFIX}${label}.${unique}@example.com`;
        const name = `Test ${label} ${unique}`;

        const res = await api("POST", "/api/auth/register", { body: { name, email, password: PASSWORD } });
        if (res.status !== 201) {
            throw new Error(`Could not register test user ${label}: ${res.status} ${res.text}`);
        }

        createdUserIds.push(res.json.data.user.id);
        const pair = res.sessionCookie.split(";")[0];

        return {
            id: res.json.data.user.id,
            name,
            email,
            password: PASSWORD,
            cookie: pair,
            token: decodeURIComponent(pair.split("=")[1])
        };
    }

    /**
     * Returns any recorded response that contains a password-hash field or
     * value, a token-hash field, a raw session token or a token's SHA-256.
     * (Validation messages such as "Password is required" are allowed.)
     */
    function findLeaks() {
        return responses.filter(({ text }) =>
            /password_?hash|token_?hash|\$2[aby]\$\d\d\$/i.test(text) ||
            rawTokens.some((token) => token && text.includes(token)) ||
            rawTokens.some((token) => token && text.includes(sha256(token)))
        );
    }

    async function teardown() {
        await new Promise((resolve) => server.close(resolve));
        await flushNotifications();   // background emails still use the pool

        if (createdUserIds.length > 0) {
            // Photo files are on disk, not in the database: remove them first.
            const photos = await pool.query(
                "SELECT storage_key FROM user_profile_photos WHERE user_id = ANY($1::int[])",
                [createdUserIds]
            );
            for (const { storage_key: key } of photos.rows) {
                fs.rmSync(path.join(AVATAR_DIR, path.basename(key)), { force: true });
            }

            // Audit rows (migration 006) written by this run's test users, or
            // about their records (e.g. tests that backdate rows with raw SQL).
            await pool.query(
                `DELETE FROM audit_logs a
                 WHERE a.changed_by = ANY($1::int[])
                    OR (a.table_name = 'users' AND a.record_id = ANY($1::int[]::text[]))
                    OR (a.table_name = 'posts' AND a.record_id IN (SELECT id::text FROM posts WHERE user_id = ANY($1::int[])))
                    OR (a.table_name = 'comments' AND a.record_id IN (SELECT id::text FROM comments WHERE user_id = ANY($1::int[])))
                    OR (a.table_name = 'post_likes' AND a.record_id IN
                        (SELECT post_id || ':' || user_id FROM post_likes WHERE user_id = ANY($1::int[])))`,
                [createdUserIds]
            );

            // Moderation history of their posts and comments (migration 007).
            // content_id has no FK, so this must run before the cascade.
            for (const table of ["moderation_results", "moderation_decisions"]) {
                await pool.query(
                    `DELETE FROM ${table} m
                     WHERE (m.content_type = 'post' AND m.content_id IN (SELECT id FROM posts WHERE user_id = ANY($1::int[])))
                        OR (m.content_type = 'comment' AND m.content_id IN (
                            SELECT id FROM comments WHERE user_id = ANY($1::int[])
                               OR post_id IN (SELECT id FROM posts WHERE user_id = ANY($1::int[]))))`,
                    [createdUserIds]
                );
            }

            // Sandbox payment rows (migration 011) use ON DELETE RESTRICT so
            // the ledger outlives account edits; remove this run's rows first.
            await pool.query(
                `DELETE FROM stripe_webhook_events WHERE payment_transaction_id IN
                     (SELECT id FROM payment_transactions WHERE user_id = ANY($1::int[]))`,
                [createdUserIds]
            );
            await pool.query("DELETE FROM user_badges WHERE user_id = ANY($1::int[])", [createdUserIds]);
            // Test-signed events that matched no transaction (ids made by tests/payments.test.js).
            await pool.query("DELETE FROM stripe_webhook_events WHERE payment_transaction_id IS NULL AND stripe_event_id LIKE 'evt\\_test\\_%'");
            await pool.query("DELETE FROM payment_transactions WHERE user_id = ANY($1::int[])", [createdUserIds]);

            // Guarded: only users created by THIS run, and only test emails.
            await pool.query(
                "DELETE FROM users WHERE id = ANY($1::int[]) AND email LIKE $2",
                [createdUserIds, `${TEST_EMAIL_PREFIX}%`]
            );
        }

        setModerationClient(null);
        setAiClient(null);
        setEmailTransport(null);

        await pool.end();
        await closeRedis(); // otherwise its reconnect timer keeps the test process alive
    }

    // The development database contains the original sample rows; a fresh
    // database built from database/migrations does not. Tests about sample
    // data are skipped (and reported as skipped) when it is absent.
    const sample = await pool.query(
        `SELECT (SELECT count(*) FROM users WHERE id = ANY($1::int[]))::int AS users,
                (SELECT count(*) FROM posts WHERE id = ANY($2::int[]))::int AS posts,
                to_regclass('public.comments1') IS NOT NULL AS comments1`,
        [SAMPLE.userIds, SAMPLE.postIds]
    );
    const s = sample.rows[0];
    const hasSampleData = s.users === SAMPLE.userIds.length && s.posts === SAMPLE.postIds.length && s.comments1;

    return { api, createUser, findLeaks, teardown, db: pool, baseUrl, sha256, hasSampleData, fakeEmail };
}

const errorCode = (res) => (res.json && res.json.error ? res.json.error.code : undefined);
const keysOf = (obj) => Object.keys(obj || {}).sort();
const PUBLIC_USER_KEYS = ["avatarUrl", "createdAt", "id", "name"];

module.exports = { AVATAR_DIR, setup, errorCode, keysOf, PUBLIC_USER_KEYS, SAMPLE, PASSWORD, TEST_EMAIL_PREFIX, sha256 };
