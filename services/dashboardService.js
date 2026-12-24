const Sentry = require("@sentry/node");

const { withTransaction } = require("../utils/transaction");
const { getRedis, withRedisTimeout } = require("../config/redis");

/**
 * Personal dashboard (docs/DASHBOARD_API.md): activity on the signed-in
 * user's OWN posts over the last `period` days.
 *
 * - Every query is anchored on posts.user_id = $1 (the session user), so no
 *   other user's posts are ever aggregated, and other users appear only as
 *   counts (no ids, names or comment bodies).
 * - Days are calendar days in Asia/Karachi, applied explicitly in SQL (never
 *   relying on the server's or the database session's time zone).
 * - Comments and likes are counted whoever made them: self-likes, the
 *   author's own comments, and activity from users now blocked (it predates
 *   the block, and matches likeCount/commentCount on the posts).
 * - Moderation: the user's own posts count in every status (they are the
 *   user's own content). Comments by OTHER users count only when published,
 *   so pending or rejected comments never appear in a cached dashboard;
 *   the user's own comments count in every status. Every change of a
 *   comment's status invalidates the post owner's entries.
 *   Shares are not counted anywhere.
 *
 * Every query takes the same parameters:
 *   $1 user id, $2 startDate, $3 endDate (inclusive, 'YYYY-MM-DD'), $4 time zone.
 *
 * Results are cached in Redis per user and period (see getDashboard); Redis
 * is optional and every Redis failure falls back to PostgreSQL.
 */

const TIME_ZONE = "Asia/Karachi";
const PERIODS = [7, 30];
const DEFAULT_PERIOD = 7;
const SNIPPET_LENGTH = 120;

/*
 * Cache freshness: invalidation on writes + a TTL as a safety net.
 *
 * - Invalidation gives fresh data right after a write. Every write that
 *   changes a dashboard metric deletes the POST OWNER's entries (both periods)
 *   through invalidateDashboard(), after its transaction has committed. The
 *   owner is the user whose dashboard shows the change, not the actor: when B
 *   likes A's post, A's dashboard is invalidated. Writes that change no
 *   metric (editing a comment, sharing, blocking) invalidate nothing.
 *
 * - The TTL bounds staleness when an invalidation is missed: Redis was down
 *   or slow during the write (the DEL failed and was only logged), or a
 *   dashboard read that started before the write committed stored its older
 *   result just after the DEL. It also covers changes no write triggers, such
 *   as the date range moving at midnight. In every case an entry is at most
 *   CACHE_TTL_SECONDS old.
 */

/**
 * How long a cached dashboard is served, in seconds: the upper bound on
 * staleness when an invalidation is missed (see above). 60 s keeps repeated
 * loads (refreshing, switching 7 <-> 30 days) cheap while a missed update
 * shows up within a minute.
 */
const CACHE_TTL_SECONDS = 60;

/**
 * Cache key: always scoped to ONE user and ONE period; there is no key without
 * a user id. The version ("v2" since moderation filtering) is bumped whenever the cached shape or meaning changes, so old entries
 * are simply never read again (and expire within CACHE_TTL_SECONDS).
 */
function cacheKey(userId, period) {
    if (!Number.isInteger(userId) || userId <= 0) {
        throw new Error("dashboard cache key requires a positive integer user id");
    }
    return `dashboard:v2:user:${userId}:period:${period}`;
}

// The range [startDate, endDate] ends today in the time zone. Run inside the
// transaction, so now() is the transaction's start time.
const RANGE_SQL = `
    SELECT to_char(r.end_date - ($1::int - 1), 'YYYY-MM-DD') AS "startDate",
           to_char(r.end_date, 'YYYY-MM-DD')                AS "endDate"
    FROM (SELECT (now() AT TIME ZONE $2::text)::date AS end_date) r`;

// Posts, comments and likes per local day in one pass. The day list comes
// from generate_series, so days without activity are present with 0.
// Each event source is limited to the range by a half-open timestamptz
// interval (index friendly), then bucketed by its local calendar day.
const DAILY_SQL = `
    WITH bounds AS (
        SELECT ($2::date::timestamp AT TIME ZONE $4::text)       AS from_ts,
               (($3::date + 1)::timestamp AT TIME ZONE $4::text) AS to_ts
    ),
    days AS (
        SELECT g::date AS day
        FROM generate_series($2::date, $3::date, interval '1 day') AS g
    ),
    events AS (
        SELECT 'post' AS kind, p.created_at AS at
        FROM posts p CROSS JOIN bounds b
        WHERE p.user_id = $1 AND p.created_at >= b.from_ts AND p.created_at < b.to_ts
        UNION ALL
        SELECT 'comment', c.created_at
        FROM comments c
        JOIN posts p ON p.id = c.post_id
        CROSS JOIN bounds b
        WHERE p.user_id = $1 AND c.created_at >= b.from_ts AND c.created_at < b.to_ts
          AND (c.moderation_status = 'published' OR c.user_id = $1)
        UNION ALL
        SELECT 'like', pl.created_at
        FROM post_likes pl
        JOIN posts p ON p.id = pl.post_id
        CROSS JOIN bounds b
        WHERE p.user_id = $1 AND pl.created_at >= b.from_ts AND pl.created_at < b.to_ts
    )
    SELECT to_char(d.day, 'YYYY-MM-DD')                        AS date,
           count(e.at) FILTER (WHERE e.kind = 'post')::int    AS posts,
           count(e.at) FILTER (WHERE e.kind = 'comment')::int AS comments,
           count(e.at) FILTER (WHERE e.kind = 'like')::int    AS likes
    FROM days d
    LEFT JOIN events e ON (e.at AT TIME ZONE $4::text)::date = d.day
    GROUP BY d.day
    ORDER BY d.day`;

// The user's posts written in the range, per category. LEFT JOIN from
// post_categories so every category appears, with 0 when unused.
// Categories have no numeric id: the name is the primary key.
const CATEGORIES_SQL = `
    SELECT pc.name AS "categoryId",
           pc.name,
           count(p.id)::int AS count
    FROM post_categories pc
    LEFT JOIN posts p
           ON p.category = pc.name
          AND p.user_id = $1
          AND p.created_at >= ($2::date::timestamp AT TIME ZONE $4::text)
          AND p.created_at <  (($3::date + 1)::timestamp AT TIME ZONE $4::text)
    GROUP BY pc.name
    ORDER BY pc.name`;

// The user's posts (written at any time) ranked by likes, then comments,
// received in the range; newest post first on ties. At most 5; posts with
// no activity in the range are left out.
const TOP_POSTS_SQL = `
    WITH bounds AS (
        SELECT ($2::date::timestamp AT TIME ZONE $4::text)       AS from_ts,
               (($3::date + 1)::timestamp AT TIME ZONE $4::text) AS to_ts
    )
    SELECT p.id         AS "postId",
           p.title,
           p.body,
           p.category,
           p.created_at AS "createdAt",
           l.n          AS "likeCount",
           c.n          AS "commentCount"
    FROM posts p
    CROSS JOIN bounds b
    CROSS JOIN LATERAL (
        SELECT count(*)::int AS n FROM post_likes pl
        WHERE pl.post_id = p.id AND pl.created_at >= b.from_ts AND pl.created_at < b.to_ts
    ) l
    CROSS JOIN LATERAL (
        SELECT count(*)::int AS n FROM comments cm
        WHERE cm.post_id = p.id AND cm.created_at >= b.from_ts AND cm.created_at < b.to_ts
          AND (cm.moderation_status = 'published' OR cm.user_id = $1)
    ) c
    WHERE p.user_id = $1 AND l.n + c.n > 0
    ORDER BY l.n DESC, c.n DESC, p.created_at DESC, p.id DESC
    LIMIT 5`;

/** Body text collapsed to single spaces, cut to SNIPPET_LENGTH characters (code points), "…" only when cut. */
function makeSnippet(body) {
    const chars = Array.from(body.replace(/\s+/g, " ").trim());
    return chars.length <= SNIPPET_LENGTH ? chars.join("") : `${chars.slice(0, SNIPPET_LENGTH).join("").trimEnd()}…`;
}

const allZero = (rows) => rows.every((r) => r.count === 0);

/**
 * The dashboard of `userId` for the last `period` days (7 or 30, validated
 * by the controller), always from PostgreSQL. All queries run in one read-only
 * REPEATABLE READ transaction: the five graphs share one range (even across
 * midnight) and one consistent snapshot of the data.
 */
async function loadDashboard(userId, period) {
    return withTransaction(async (client) => {
        await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");

        const { rows: [range] } = await client.query(RANGE_SQL, [period, TIME_ZONE]);
        const params = [userId, range.startDate, range.endDate, TIME_ZONE];

        const daily = (await client.query(DAILY_SQL, params)).rows;
        const postsByCategory = (await client.query(CATEGORIES_SQL, params)).rows;
        const topPosts = (await client.query(TOP_POSTS_SQL, params)).rows.map((row) => ({
            postId: row.postId,
            title: row.title,
            snippet: makeSnippet(row.body),
            category: row.category,
            createdAt: row.createdAt,
            likeCount: row.likeCount,
            commentCount: row.commentCount
        }));

        const postsOverTime = daily.map((d) => ({ date: d.date, count: d.posts }));
        const commentsOverTime = daily.map((d) => ({ date: d.date, count: d.comments }));
        const likesOverTime = daily.map((d) => ({ date: d.date, count: d.likes }));

        const isEmpty = {
            postsOverTime: allZero(postsOverTime),
            commentsOverTime: allZero(commentsOverTime),
            likesOverTime: allZero(likesOverTime),
            postsByCategory: allZero(postsByCategory),
            topPosts: topPosts.length === 0
        };
        isEmpty.overall = Object.values(isEmpty).every(Boolean);

        return {
            period,
            timezone: TIME_ZONE,
            startDate: range.startDate,
            endDate: range.endDate,
            postsOverTime,
            commentsOverTime,
            likesOverTime,
            postsByCategory,
            topPosts,
            isEmpty: {
                overall: isEmpty.overall,
                postsOverTime: isEmpty.postsOverTime,
                commentsOverTime: isEmpty.commentsOverTime,
                likesOverTime: isEmpty.likesOverTime,
                postsByCategory: isEmpty.postsByCategory,
                topPosts: isEmpty.topPosts
            }
        };
    });
}

/**
 * Deletes `userId`'s cached dashboards for every period (the two known keys,
 * never KEYS/SCAN). Call it AFTER the write has committed, with the post
 * owner's id. Never throws: a Redis failure is logged and the write still
 * succeeds; the stale entry then expires within CACHE_TTL_SECONDS.
 * A missing owner (e.g. the post was deleted concurrently) is ignored.
 */
async function invalidateDashboard(userId) {
    if (!Number.isInteger(userId) || userId <= 0) return;

    try {
        await withRedisTimeout(getRedis().del(PERIODS.map((period) => cacheKey(userId, period))));
    } catch (err) {
        // err.message comes from the driver or our timeout, never from request data.
        console.warn(`[dashboard] cache invalidation failed userId=${userId} (${err.message}); stale entries expire within ${CACHE_TTL_SECONDS} s`);
    }
}

/** A cached entry is used only if it parses and has the expected shape. */
function parseCached(text, period) {
    try {
        const data = JSON.parse(text);
        const ok = data && data.period === period && Array.isArray(data.postsOverTime) && Array.isArray(data.topPosts);
        return ok ? data : null;
    } catch {
        return null;
    }
}

/**
 * The dashboard of `userId` (the session user) for `period` days, cache first.
 *
 * Returns { data, source, cache }:
 *   source: "Redis" (served from the cache) or "DB" (computed in PostgreSQL).
 *   cache:  "hit" | "miss" | "invalid" (unusable entry, recomputed and
 *           overwritten) | "unavailable" (Redis failed or timed out).
 *
 * Every Redis error, including a command that takes longer than 250 ms, is
 * caught here and never reaches the caller: the request then simply uses
 * PostgreSQL. After a failed GET the SETEX is skipped, so a
 * dead or hung Redis costs at most one fast-failing command per request.
 * The JSON written to Redis is exactly the response data, so a cached
 * response is identical to the computed one.
 */
async function getDashboard(userId, period) {
    const key = cacheKey(userId, period);
    let cache;

    try {
        // A cache.get span (Sentry's cache convention) shows hit/miss and its duration.
        const cached = await Sentry.startSpan(
            { name: "dashboard cache lookup", op: "cache.get", attributes: { "cache.key": [key], "dashboard.period": period } },
            async (span) => {
                const value = await withRedisTimeout(getRedis().get(key));
                span.setAttribute("cache.hit", value !== null);
                return value;
            }
        );

        if (cached !== null) {
            const data = parseCached(cached, period);
            if (data) return { data, source: "Redis", cache: "hit" };
            cache = "invalid";
        } else {
            cache = "miss";
        }
    } catch {
        cache = "unavailable";
    }

    const data = await Sentry.startSpan(
        { name: "dashboard load from PostgreSQL", op: "db.query.dashboard", attributes: { "dashboard.period": period } },
        () => loadDashboard(userId, period)
    );

    if (cache !== "unavailable") {
        try {
            await withRedisTimeout(getRedis().setEx(key, CACHE_TTL_SECONDS, JSON.stringify(data)));
        } catch {
            cache = "unavailable";
        }
    }

    return { data, source: "DB", cache };
}

module.exports = { getDashboard, invalidateDashboard, cacheKey, CACHE_TTL_SECONDS, PERIODS, DEFAULT_PERIOD, TIME_ZONE };
