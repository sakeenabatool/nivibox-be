const express = require("express");

const aiJobController = require("../controllers/aiJobController");
const authenticate = require("../middleware/authenticate");

const router = express.Router();
router.get("/", authenticate, aiJobController.listMentionables);

module.exports = router;
