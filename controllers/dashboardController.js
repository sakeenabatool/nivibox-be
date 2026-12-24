const Sentry = require("@sentry/node");

const dashboardService = require("../services/dashboardService");
const { sendSuccess } = require("../utils/respond");
const ApiError = require("../utils/ApiError");

/**
 * ?period: exactly "7" or "30"; missing or empty means 7. Anything else
 * (including "07", "7.0", " 7" and a repeated parameter, which arrives as an
 * array) is 400 VALIDATION_ERROR.
 */
function parsePeriod(query) {
    const raw = query.period;

    if (raw === undefined || raw === "") return dashboardService.DEFAULT_PERIOD;

    const period = dashboardService.PERIODS.find((p) => String(p) === raw);

    if (period === undefined) {
        throw ApiError.validation([{ field: "period", message: "period must be 7 or 30" }]);
    }

    return period;
}

/**
 * GET /api/dashboard — always the caller's own dashboard; any userId in the query is ignored.
 *
 * Response header X-Dashboard-Source: "Redis" or "DB" (where THIS caller's
 * data came from). Cache-Control: private, no-store keeps the personal
 * dashboard out of shared and browser caches.
 *
 * Logs exactly one line per request, whatever the outcome, e.g.
 *   [dashboard] userId=12 period=7 source=Redis cache=hit ms=3
 *   [dashboard] userId=12 period=invalid source=none error=VALIDATION_ERROR ms=0
 * Only ids, the validated period, fixed words and a duration are logged:
 * never tokens, cookies, request text or post/comment content.
 */
/**
 * Cache outcome for Sentry (Assignment 7): hit (Redis), miss (loaded from the
 * DB and cached) or fallback (Redis unavailable, served from the DB). Set as a
 * tag (errors) and on the request's root span (traces), so a warm and a cold
 * request can be compared in Sentry.
 */
function cacheOutcome(cache) {
    if (cache === "hit") return "hit";
    if (cache === "unavailable") return "fallback";
    return "miss";   // "miss" or an unreadable cached value ("invalid")
}

function tagCacheOutcome(source, cache) {
    const outcome = cacheOutcome(cache);
    Sentry.setTag("dashboard.cache", outcome);
    Sentry.setTag("dashboard.source", source);
    const span = Sentry.getActiveSpan();
    if (span) {
        const root = Sentry.getRootSpan(span);
        root.setAttribute("dashboard.cache", outcome);
        root.setAttribute("dashboard.source", source);
    }
}

async function getDashboard(req, res) {
    const started = Date.now();
    const userId = req.user.id;
    let period = "invalid";
    let outcome = "source=none error=INTERNAL_ERROR";

    try {
        period = parsePeriod(req.query);
        const { data, source, cache } = await dashboardService.getDashboard(userId, period);
        outcome = `source=${source} cache=${cache}`;
        tagCacheOutcome(source, cache);

        res.set({ "X-Dashboard-Source": source, "Cache-Control": "private, no-store" });
        sendSuccess(res, 200, data);
    } catch (err) {
        if (err instanceof ApiError) outcome = `source=none error=${err.code}`;
        throw err;
    } finally {
        console.log(`[dashboard] userId=${userId} period=${period} ${outcome} ms=${Date.now() - started}`);
    }
}

module.exports = { getDashboard, cacheOutcome };
