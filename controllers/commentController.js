const commentService = require("../services/commentService");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");
const { withRetryAfter } = require("./postController");

// GET /api/posts/:postId/comments — top-level comments only
async function listPostComments(req, res) {
    const pagination = parsePagination(req.query);
    const { comments, total } = await commentService.listTopLevelComments(req.user.id, req.ids.postId, pagination);
    sendSuccess(res, 200, comments, buildMeta(total, pagination));
}

// POST /api/posts/:postId/comments — 201 { comment, moderation }
async function createPostComment(req, res) {
    const { comment, moderation } = await commentService.createTopLevelComment(req.user, req.ids.postId, req.body);
    sendSuccess(res, 201, { comment, moderation });
}

// GET /api/comments/:commentId/replies — direct replies only
async function listReplies(req, res) {
    const pagination = parsePagination(req.query);
    const { replies, total } = await commentService.listReplies(req.user.id, req.ids.commentId, pagination);
    sendSuccess(res, 200, replies, buildMeta(total, pagination));
}

// POST /api/comments/:commentId/replies — 201 { comment, moderation }
async function createReply(req, res) {
    const { comment, moderation } = await commentService.createReply(req.user, req.ids.commentId, req.body);
    sendSuccess(res, 201, { comment, moderation });
}

// PUT /api/comments/:id — author only (comments and replies). 200 { comment, moderation }
async function updateComment(req, res) {
    const { comment, moderation } = await commentService.updateComment(req.user.id, req.ids.id, req.body);
    sendSuccess(res, 200, { comment, moderation });
}

// POST /api/comments/:id/moderation/recheck — author only, after a failed check.
async function recheckComment(req, res) {
    try {
        const { comment, moderation } = await commentService.recheckComment(req.user.id, req.ids.id);
        sendSuccess(res, 200, { comment, moderation });
    } catch (err) {
        withRetryAfter(res, err);
    }
}

// DELETE /api/comments/:id — author only; replies cascade
async function deleteComment(req, res) {
    const result = await commentService.deleteComment(req.user.id, req.ids.id);
    sendSuccess(res, 200, result);
}

module.exports = {
    listPostComments,
    createPostComment,
    listReplies,
    createReply,
    updateComment,
    recheckComment,
    deleteComment
};
