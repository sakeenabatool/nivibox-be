const auditService = require("../services/auditService");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");

// GET /api/audit/:table/:recordId — change history of one record, newest first
async function getRecordHistory(req, res) {
    const pagination = parsePagination(req.query);
    const { entries, total } = await auditService.getRecordHistory(
        req.user.id,
        req.params.table,
        req.params.recordId,
        pagination
    );
    sendSuccess(res, 200, entries, buildMeta(total, pagination));
}

module.exports = { getRecordHistory };
