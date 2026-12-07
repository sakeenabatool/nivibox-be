const express = require("express");

const commentController = require("../controllers/commentController");
const authenticate = require("../middleware/authenticate");
const { validateBody, validateIdParams } = require("../middleware/validate");
const { commentBodySchema, replySchema } = require("../utils/schemas");

const router = express.Router();

router.use(authenticate);

router.get("/:commentId/replies", validateIdParams("commentId"), commentController.listReplies);
router.post(
    "/:commentId/replies",
    validateIdParams("commentId"),
    validateBody(replySchema),
    commentController.createReply
);
router.put("/:id", validateIdParams("id"), validateBody(commentBodySchema), commentController.updateComment);
router.delete("/:id", validateIdParams("id"), commentController.deleteComment);
router.post("/:id/moderation/recheck", validateIdParams("id"), commentController.recheckComment);

module.exports = router;
