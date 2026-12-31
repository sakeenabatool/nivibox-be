const express = require("express");

const controller = require("../controllers/agentController");
const { authenticateIntegration, requireScope } = require("../middleware/authenticateIntegration");
const { agentLimiter } = require("../middleware/integrationRateLimit");
const { validateBody, validateIdParams } = require("../middleware/validate");
const ApiError = require("../utils/ApiError");
const { agentPostSchema, agentCommentSchema, agentEditSchema, agentDeleteSchema } = require("../utils/schemas");

const router = express.Router();

/** validateBody ignores a blank optional field; in an edit that would silently skip a requested change. */
function rejectBlankEdits(req, res, next) {
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const blank = ["title", "body", "category", "visibility"].filter((f) => f in body && (body[f] === null || String(body[f]).trim() === ""));
    if (blank.length > 0) throw ApiError.validation(blank.map((field) => ({ field, message: `${field} cannot be empty` })));
    next();
}

router.use(authenticateIntegration, agentLimiter);

const read = requireScope("post:read");
const write = requireScope("post:write");

router.get("/me", controller.me);
router.get("/my-posts", read, controller.myPosts);
router.get("/my-posts/:postId", read, validateIdParams("postId"), controller.myPost);
router.get("/users", read, controller.users);
router.get("/user-posts", read, controller.userPosts);
router.post("/posts", write, validateBody(agentPostSchema), controller.createPost);
router.put("/posts/:postId", write, validateIdParams("postId"), rejectBlankEdits, validateBody(agentEditSchema), controller.editPost);
router.post("/posts/:postId/delete-intents", write, validateIdParams("postId"), controller.requestDelete);
router.delete("/posts/:postId", write, validateIdParams("postId"), validateBody(agentDeleteSchema), controller.deletePost);
router.post("/posts/:postId/comments", requireScope("comment:write"), validateIdParams("postId"), validateBody(agentCommentSchema), controller.createComment);

module.exports = router;
