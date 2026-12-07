/**
 * Central definition of the session cookie, so that setting and clearing
 * always use identical attributes (browsers only clear a cookie when the
 * name, path and domain match the ones it was set with).
 */

const SESSION_COOKIE_NAME = "nivibox_session";

const DEFAULT_TTL_DAYS = 7;
const ttlDays = Number(process.env.SESSION_TTL_DAYS);
const SESSION_TTL_MS =
    (Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000;

function baseCookieOptions() {
    return {
        httpOnly: true,                                  // not readable from JavaScript
        sameSite: "lax",                                 // not sent on cross-site POST/PUT/DELETE
        secure: process.env.NODE_ENV === "production",   // false for local http development
        path: "/"
    };
}

function setSessionCookie(res, token, expiresAt) {
    res.cookie(SESSION_COOKIE_NAME, token, {
        ...baseCookieOptions(),
        maxAge: Math.max(0, expiresAt.getTime() - Date.now())
    });
}

function clearSessionCookie(res) {
    res.clearCookie(SESSION_COOKIE_NAME, baseCookieOptions());
}

module.exports = {
    SESSION_COOKIE_NAME,
    SESSION_TTL_MS,
    setSessionCookie,
    clearSessionCookie
};
