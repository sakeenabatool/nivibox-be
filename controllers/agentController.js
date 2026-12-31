const agentService = require("../services/agentService");
const ApiError = require("../utils/ApiError");
const { sendSuccess } = require("../utils/respond");

const MAX_LIMIT = 10;
const MAX_SEARCH = 100;

/** ?limit=1..10 (default 10). Smaller than the website's lists on purpose. */
function parseLimit(raw) {
    if (raw === undefined || raw === "") return MAX_LIMIT;
    if (typeof raw !== "string" || !/^\d{1,2}$/.test(raw) || Number(raw) < 1 || Number(raw) > MAX_LIMIT) {
        throw ApiError.validation([{ field: "limit", message: `limit must be an integer between 1 and ${MAX_LIMIT}` }]);
    }
    return Number(raw);
}

/** The author whose posts are listed (a target, never the caller's identity). */
function parseTargetUser(raw) {
    if (typeof raw !== "string" || !/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > 2147483647) {
        throw ApiError.validation([{ field: "userId", message: "userId must be a positive integer" }]);
    }
    return Number(raw);
}

function parseSearch(raw) {
    const search = typeof raw === "string" ? raw.trim() : "";
    if (!search || search.length > MAX_SEARCH) {
        throw ApiError.validation([{ field: "search", message: `search must be 1 to ${MAX_SEARCH} characters` }]);
    }
    return search;
}

const origin = (req) => req.app.locals.clientOrigin;

// GET /api/agent/me
async function me(req, res) {
    const { provider, scopes, expiresAt } = req.integration;
    sendSuccess(res, 200, { displayName: req.user.name, provider, scopes, expiresAt });
}

// GET /api/agent/my-posts?limit=10
async function myPosts(req, res) {
    sendSuccess(res, 200, await agentService.myPosts(req.user, parseLimit(req.query.limit), origin(req)));
}

// GET /api/agent/my-posts/:postId: full text + revision, for an edit
async function myPost(req, res) {
    sendSuccess(res, 200, { post: await agentService.myPost(req.user, req.ids.postId, origin(req)) });
}

// GET /api/agent/users?search=...
async function users(req, res) {
    sendSuccess(res, 200, await agentService.findUsers(req.user, parseSearch(req.query.search), parseLimit(req.query.limit)));
}

// GET /api/agent/user-posts?userId=...
async function userPosts(req, res) {
    const target = parseTargetUser(req.query.userId);
    sendSuccess(res, 200, await agentService.userPosts(req.user, target, parseLimit(req.query.limit), origin(req)));
}

// POST /api/agent/posts
async function createPost(req, res) {
    sendSuccess(res, 201, await agentService.createPost(req.user, req.integration, req.body, origin(req)));
}

// POST /api/agent/posts/:postId/comments
async function createComment(req, res) {
    sendSuccess(res, 201, await agentService.commentOnPost(req.user, req.integration, req.ids.postId, req.body.body, origin(req)));
}

// PUT /api/agent/posts/:postId  { revision, title?, body?, category?, visibility? }
async function editPost(req, res) {
    sendSuccess(res, 200, await agentService.editPost(req.user, req.integration, req.ids.postId, req.body, origin(req)));
}

// POST /api/agent/posts/:postId/delete-intents
async function requestDelete(req, res) {
    sendSuccess(res, 201, await agentService.requestDelete(req.user, req.integration, req.ids.postId, origin(req)));
}

// DELETE /api/agent/posts/:postId  { approvalId }
async function deletePost(req, res) {
    sendSuccess(res, 200, await agentService.deletePost(req.user, req.integration, req.ids.postId, req.body));
}

module.exports = { me, myPosts, myPost, users, userPosts, createPost, createComment, editPost, requestDelete, deletePost };
