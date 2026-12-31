const express = require("express");

const controller = require("../controllers/integrationController");
const authenticate = require("../middleware/authenticate");
const { pairingCodeLimiter, exchangeLimiter } = require("../middleware/integrationRateLimit");
const { validateBody, validateIdParams } = require("../middleware/validate");
const ApiError = require("../utils/ApiError");
const { pairingCodeSchema, exchangeSchema } = require("../utils/schemas");

const router = express.Router();

/** Only a local program may exchange a code. Browsers always send Origin on a POST. */
function rejectBrowsers(req, res, next) {
    if (req.headers.origin) throw ApiError.forbidden("Pairing codes are exchanged by the local installer, not by a web page", "FORBIDDEN_ORIGIN");
    next();
}

// Before authenticate: the one-time code is the credential here.
router.post("/exchange", rejectBrowsers, exchangeLimiter, validateBody(exchangeSchema), controller.exchange);

router.use(authenticate);

router.get("/", controller.list);
router.post("/pairing-codes", pairingCodeLimiter, validateBody(pairingCodeSchema), controller.createPairingCode);
router.get("/claude-package", controller.downloadClaudePackage);
router.get("/delete-approvals/:approvalId", validateIdParams("approvalId"), controller.getDeleteApproval);
router.post("/delete-approvals/:approvalId/approve", validateIdParams("approvalId"), controller.approveDelete);
router.delete("/delete-approvals/:approvalId", validateIdParams("approvalId"), controller.declineDelete);
router.delete("/:connectionId", validateIdParams("connectionId"), controller.disconnect);

module.exports = router;
