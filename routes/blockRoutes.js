const express = require("express");

const blockController = require("../controllers/blockController");
const authenticate = require("../middleware/authenticate");
const { validateIdParams } = require("../middleware/validate");

const router = express.Router();

router.use(authenticate);

router.get("/", blockController.listBlocks);
router.post("/:userId", validateIdParams("userId"), blockController.blockUser);
router.delete("/:userId", validateIdParams("userId"), blockController.unblockUser);

module.exports = router;
