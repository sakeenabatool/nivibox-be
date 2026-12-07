const express = require("express");

const userController = require("../controllers/userController");
const authenticate = require("../middleware/authenticate");
const uploadPhoto = require("../middleware/uploadPhoto");
const { validateBody, validateIdParams } = require("../middleware/validate");
const { nameSchema } = require("../utils/schemas");

const router = express.Router();

const notificationSettingsSchema = {
    emailNotifications: { label: "emailNotifications", required: true, type: "boolean" }
};

router.use(authenticate);

// The caller's own account only ("me" = req.user.id). There is deliberately
// no route that takes another user's id for these actions.
router.patch("/me", validateBody(nameSchema), userController.updateMyName);
router.put("/me/photo", uploadPhoto, userController.uploadMyPhoto);
router.get("/me/notifications", userController.getMyNotificationSettings);
router.put("/me/notifications", validateBody(notificationSettingsSchema), userController.updateMyNotificationSettings);

router.get("/", userController.listUsers);
router.get("/:id", validateIdParams("id"), userController.getUser);
router.get("/:id/posts", validateIdParams("id"), userController.getUserPosts);

module.exports = router;
