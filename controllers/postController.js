const postService = require("../services/postService");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");
const ApiError = require("../utils/ApiError");
const summaryService = require("../services/summaryService");
// GET /api/posts

function parseCategory(query) {
    const raw = query.category;

    if (raw === undefined || raw === "") return undefined;

    // Repeated parameters (?category=a&category=b) arrive as arrays and are rejected.
    if (typeof raw !== "string") {
        throw ApiError.validation([{ field: "category", message: "category must be a single value" }]);
    }

    return raw;
}
// GET /api/posts?category=Music
async function listPosts(req, res) {
    const pagination = parsePagination(req.query);
    const category = parseCategory(req.query);
    const { posts, total } = await postService.listPosts(req.user.id, { ...pagination, category });
    sendSuccess(res, 200, posts, buildMeta(total, pagination));
}

// GET /api/categories
async function listCategories(req, res) {
    const categories = await postService.listCategories();
    sendSuccess(res, 200, { categories });
}

// GET /api/posts/:id
async function getPost(req, res) {
    const post = await postService.getPost(req.user.id, req.ids.id);
    sendSuccess(res, 200, { post });
}

// Retry hint for 503 MODERATION_UNAVAILABLE (seconds).
const MODERATION_RETRY_AFTER_SECONDS = "30";

/** Adds Retry-After to a moderation-unavailable error, then rethrows it. */
function withRetryAfter(res, err) {
    if (err instanceof ApiError && err.code === "MODERATION_UNAVAILABLE") {
        res.set("Retry-After", MODERATION_RETRY_AFTER_SECONDS);
    }
    throw err;
}

// POST /api/posts — author is always the authenticated user.
// 201 { post, moderation }: the post is saved even when moderation fails
// (then moderation.retryable is true and the post stays pending_review).
async function createPost(req, res) {
    const { post, moderation } = await postService.createPost(req.user, req.body);
    sendSuccess(res, 201, { post, moderation });
}

// PUT /api/posts/:id — owner only. 200 { post, moderation }
async function updatePost(req, res) {
    const { post, moderation } = await postService.updatePost(req.user.id, req.ids.id, req.body);
    sendSuccess(res, 200, { post, moderation });
}

// POST /api/posts/:id/moderation/recheck — owner only, after a failed check.
// 200 { post, moderation }, or 503 MODERATION_UNAVAILABLE with Retry-After.
async function recheckPost(req, res) {
    try {
        const { post, moderation } = await postService.recheckPost(req.user.id, req.ids.id);
        sendSuccess(res, 200, { post, moderation });
    } catch (err) {
        withRetryAfter(res, err);
    }
}

// DELETE /api/posts/:id — owner only
async function deletePost(req, res) {
    const result = await postService.deletePost(req.user.id, req.ids.id);
    sendSuccess(res, 200, result);
}

// PUT /api/posts/:id/like — idempotent
async function likePost(req, res) {
    const result = await postService.likePost(req.user.id, req.ids.id);
    sendSuccess(res, 200, result);
}

// DELETE /api/posts/:id/like — idempotent
async function unlikePost(req, res) {
    const result = await postService.unlikePost(req.user.id, req.ids.id);
    sendSuccess(res, 200, result);
}

// POST /api/posts/:id/shares — sends the post to one user as a chat message
async function sharePost(req, res) {
    const result = await postService.sharePost(req.user, req.ids.id, req.body.userId);
    sendSuccess(res, 201, result);
}

// PUT /api/posts/:id/summary  { summary, sourceHash? }: author only; saves the accepted summary.
async function saveSummary(req, res) {
    sendSuccess(res, 200, await summaryService.saveSummary(req.user, req.ids.id, req.body));
}

// DELETE /api/posts/:id/summary: author only; removes the summary (idempotent).
async function clearSummary(req, res) {
    sendSuccess(res, 200, await summaryService.clearSummary(req.user, req.ids.id));
}

module.exports = {
    listPosts, getPost, createPost, updatePost, recheckPost, deletePost, listCategories, likePost, unlikePost, sharePost,
    withRetryAfter, saveSummary, clearSummary
};