const userService = require("../services/userService");
const postService = require("../services/postService");
const profileService = require("../services/profileService");
const notificationService = require("../services/notificationService");
const ApiError = require("../utils/ApiError");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");

/** Optional ?search: a string of at most 100 characters (trimmed). */
function parseSearch(raw) {
    if (raw === undefined) return undefined;

    if (typeof raw !== "string" || raw.trim().length > 100) {
        throw ApiError.validation([{ field: "search", message: "search must be a string of at most 100 characters" }]);
    }

    return raw.trim() || undefined;
}

// GET /api/users
async function listUsers(req, res) {
    const pagination = parsePagination(req.query);
    const search = parseSearch(req.query.search);

    const { users, total } = await userService.listUsers(req.user.id, { search, ...pagination });
    sendSuccess(res, 200, users, buildMeta(total, pagination));
}

// GET /api/users/:id
async function getUser(req, res) {
    const user = await userService.getUserProfile(req.user.id, req.ids.id);
    sendSuccess(res, 200, { user });
}

// GET /api/users/:id/posts
async function getUserPosts(req, res) {
    const pagination = parsePagination(req.query);
    const { posts, total } = await postService.listPostsByUser(req.user.id, req.ids.id, pagination);
    sendSuccess(res, 200, posts, buildMeta(total, pagination));
}

// PATCH /api/users/me — change own display name (144-hour cooldown)
async function updateMyName(req, res) {
    const user = await profileService.changeName(req.user.id, req.body.name);
    sendSuccess(res, 200, { user });
}

// PUT /api/users/me/photo — upload or replace own profile photo
async function uploadMyPhoto(req, res) {
    const user = await profileService.setProfilePhoto(req.user.id, req.file.buffer);
    sendSuccess(res, 200, { user });
}

// GET /api/users/me/notifications — own email notification setting
async function getMyNotificationSettings(req, res) {
    const settings = await notificationService.getPreferences(req.user.id);
    sendSuccess(res, 200, { settings });
}

// PUT /api/users/me/notifications — turn notification emails on or off
async function updateMyNotificationSettings(req, res) {
    const settings = await notificationService.setPreferences(req.user.id, req.body);
    sendSuccess(res, 200, { settings });
}

module.exports = {
    listUsers, getUser, getUserPosts, updateMyName, uploadMyPhoto,
    getMyNotificationSettings, updateMyNotificationSettings
};
