const express = require("express");

const chatController = require("../controllers/chatController");
const authenticate = require("../middleware/authenticate");
const { validateBody, validateIdParams } = require("../middleware/validate");
const { createChatSchema, messageSchema } = require("../utils/schemas");

const router = express.Router();

router.use(authenticate);

router.post("/", validateBody(createChatSchema), chatController.createChat);
router.get("/", chatController.listChats);
router.get("/:chatId/messages", validateIdParams("chatId"), chatController.listMessages);
router.post(
    "/:chatId/messages",
    validateIdParams("chatId"),
    validateBody(messageSchema),
    chatController.sendMessage
);

module.exports = router;
