const express = require("express");

const auditController = require("../controllers/auditController");
const authenticate = require("../middleware/authenticate");

const router = express.Router();

router.use(authenticate);

// :table is checked against a whitelist and :recordId against that table's
// key format inside the service (see services/auditService.js).
router.get("/:table/:recordId", auditController.getRecordHistory);

module.exports = router;
