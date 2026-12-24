const adminModerationService = require("../services/adminModerationService");
const paymentService = require("../services/paymentService");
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

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date "YYYY-MM-DD" (rejects 2026-02-30), or undefined. */
function parseDate(raw, field, errors) {
    if (raw === undefined || raw === "") return undefined;
    if (typeof raw !== "string" || !DATE_PATTERN.test(raw)) {
        errors.push({ field, message: `${field} must be a date in the form YYYY-MM-DD` });
        return undefined;
    }
    const date = new Date(`${raw}T00:00:00Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== raw) {
        errors.push({ field, message: `${field} must be a real calendar date` });
        return undefined;
    }
    return raw;
}

/** ?status, ?from, ?to (YYYY-MM-DD, inclusive), ?userId for GET /api/admin/payments. */
function parsePaymentFilters(query) {
    const errors = [];
    let status;
    if (query.status !== undefined && query.status !== "") {
        if (typeof query.status !== "string" || !paymentService.STATUSES.includes(query.status)) {
            errors.push({ field: "status", message: `status must be one of: ${paymentService.STATUSES.join(", ")}` });
        } else {
            status = query.status;
        }
    }

    const from = parseDate(query.from, "from", errors);
    const to = parseDate(query.to, "to", errors);
    if (from && to && from > to) errors.push({ field: "to", message: "to must be on or after from" });

    let userId;
    if (query.userId !== undefined && query.userId !== "") {
        if (typeof query.userId !== "string" || !/^[1-9]\d{0,9}$/.test(query.userId) || Number(query.userId) > 2147483647) {
            errors.push({ field: "userId", message: "userId must be a positive integer" });
        } else {
            userId = Number(query.userId);
        }
    }

    if (errors.length > 0) throw ApiError.validation(errors);
    return { status, from, to, userId };
}

// GET /api/admin/payments?status&from&to&userId&limit&offset — newest first.
// meta.summary covers every row matching the filters (not only this page).
async function listPayments(req, res) {
    const pagination = parsePagination(req.query);
    const filters = parsePaymentFilters(req.query);
    const { items, total, summary } = await paymentService.listPayments(filters, pagination);

    res.set("Cache-Control", "private, no-store");
    sendSuccess(res, 200, items, { ...buildMeta(total, pagination), filters, summary });
}

// GET /api/admin/payments/:id — one payment with its processed Stripe events.
async function getPayment(req, res) {
    const payment = await paymentService.getPayment(req.ids.id);
    res.set("Cache-Control", "private, no-store");
    sendSuccess(res, 200, { payment });
}

module.exports = { getQueue, decide, listPayments, getPayment };
