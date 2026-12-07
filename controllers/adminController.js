const adminModerationService = require("../services/adminModerationService");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");
const ApiError = require("../utils/ApiError");

/** :type and ?type: exactly "post" or "comment" (a repeated ?type arrives as an array and is rejected). */
function parseType(raw, { field, optional }) {
    if (optional && (raw === undefined || raw === "")) return undefined;

    if (typeof raw !== "string" || !adminModerationService.CONTENT_TYPES.includes(raw)) {
        throw ApiError.validation([{ field, message: `${field} must be "post" or "comment"` }]);
    }
    return raw;
}

// GET /api/admin/moderation/queue?type=post|comment&limit&offset — oldest first.
// Never cached: the queue changes with every decision.
async function getQueue(req, res) {
    const pagination = parsePagination(req.query);
    const type = parseType(req.query.type, { field: "type", optional: true });
    const { items, total } = await adminModerationService.listQueue({ ...pagination, type });

    res.set("Cache-Control", "private, no-store");
    sendSuccess(res, 200, items, buildMeta(total, pagination));
}

// POST /api/admin/moderation/:type/:id/decision  { decision, reason?, contentHash? }
// The reviewer is always the session user (req.user), never a body field.
async function decide(req, res) {
    const type = parseType(req.params.type, { field: "type", optional: false });
    const result = await adminModerationService.decide(req.user, type, req.ids.id, req.body);
    sendSuccess(res, 200, { decision: result });
}

module.exports = { getQueue, decide };
