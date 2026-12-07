const express = require("express");

const postController = require("../controllers/postController");
const authenticate = require("../middleware/authenticate");

const router = express.Router();

router.use(authenticate);

router.get("/", postController.listCategories);

module.exports = router;