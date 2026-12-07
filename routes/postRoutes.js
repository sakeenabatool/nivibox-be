const express = require("express");

const postController = require("../controllers/postController");
const commentController = require("../controllers/commentController");
const authenticate = require("../middleware/authenticate");
const { validateBody, validateIdParams } = require("../middleware/validate");
const { postSchema, commentBodySchema, shareSchema, summarySchema } = require("../utils/schemas");

const router = express.Router();

router.use(authenticate);

router.get("/", postController.listPosts);
router.post("/", validateBody(postSchema), postController.createPost);
router.get("/:id", validateIdParams("id"), postController.getPost);
router.put("/:id", validateIdParams("id"), validateBody(postSchema), postController.updatePost);
router.delete("/:id", validateIdParams("id"), postController.deletePost);

// Repeat automated moderation of your own post after it failed (pending_review only)
router.post("/:id/moderation/recheck", validateIdParams("id"), postController.recheckPost);

// The post's summary (author only): save the accepted one, or clear it.
// Drafts come from POST /api/ai/posts/:id/summary-suggestion.
router.put("/:id/summary", validateIdParams("id"), validateBody(summarySchema), postController.saveSummary);
router.delete("/:id/summary", validateIdParams("id"), postController.clearSummary);

// Likes (the caller's own like only) and shares
router.put("/:id/like", validateIdParams("id"), postController.likePost);
router.delete("/:id/like", validateIdParams("id"), postController.unlikePost);
router.post("/:id/shares", validateIdParams("id"), validateBody(shareSchema), postController.sharePost);

// Top-level comments on a post
router.get("/:postId/comments", validateIdParams("postId"), commentController.listPostComments);
router.post(
    "/:postId/comments",
    validateIdParams("postId"),
    validateBody(commentBodySchema),
    commentController.createPostComment
);

module.exports = router;
