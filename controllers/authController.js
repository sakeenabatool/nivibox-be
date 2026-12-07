const authService = require("../services/authService");
const notifications = require("../services/notificationService");
const { sendSuccess } = require("../utils/respond");
const {
    SESSION_COOKIE_NAME,
    setSessionCookie,
    clearSessionCookie
} = require("../utils/sessionCookie");

/** The session cookie already on the request, if it looks like a real token. */
function existingToken(req) {
    const token = req.cookies ? req.cookies[SESSION_COOKIE_NAME] : undefined;
    return typeof token === "string" && token.length > 0 && token.length <= 128 ? token : undefined;
}

// POST /api/auth/register
async function register(req, res) {
    const { user, token, expiresAt } = await authService.register(req.body, existingToken(req));

    // The raw token goes ONLY into the HttpOnly cookie, never into the JSON body.
    setSessionCookie(res, token, expiresAt);
    sendSuccess(res, 201, { user, expiresAt });

    // Background: the response above never waits for the email.
    notifications.notifyWelcome(user);
}

// POST /api/auth/login
async function login(req, res) {
    const { user, token, expiresAt } = await authService.login(req.body, existingToken(req));

    setSessionCookie(res, token, expiresAt);
    sendSuccess(res, 200, { user, expiresAt });
}

// POST /api/auth/logout (requires authenticate)
async function logout(req, res) {
    await authService.logout(req.sessionId);
    clearSessionCookie(res);
    sendSuccess(res, 200, { message: "Logged out" });
}

// GET /api/auth/me (requires authenticate)
async function me(req, res) {
    sendSuccess(res, 200, { user: req.user });
}

module.exports = { register, login, logout, me };
