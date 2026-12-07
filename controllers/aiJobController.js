const aiJobService = require("../services/aiJobService");
const ApiError = require("../utils/ApiError");
const { sendSuccess } = require("../utils/respond");

const MAX_INT4 = 2147483647;

// GET /api/ai-mention-jobs?postId=7 — jobs of a post and its visible comments
async function listJobs(req, res) {
    const raw = req.query.postId;
    if (typeof raw !== "string" || !/^[1-9]\d{0,9}$/.test(raw) || Number(raw) > MAX_INT4) {
        throw ApiError.validation([{ field: "postId", message: "postId must be a positive integer" }]);
    }
    const jobs = await aiJobService.listForPost(req.user.id, Number(raw));
    sendSuccess(res, 200, { jobs });
}

// GET /api/ai-mention-jobs/:id — requester only
async function getJob(req, res) {
    const job = await aiJobService.getJob(req.user.id, req.ids.id);
    sendSuccess(res, 200, { job });
}

// POST /api/ai-mention-jobs/:id/retry — requester only, failed jobs only
async function retryJob(req, res) {
    const job = await aiJobService.retryJob(req.user.id, req.ids.id);
    sendSuccess(res, 200, { job });
}

// GET /api/mentionables?query=g
async function listMentionables(req, res) {
    const query = typeof req.query.query === "string" ? req.query.query.slice(0, 50) : "";
    sendSuccess(res, 200, await aiJobService.listMentionables(query));
}

module.exports = { listJobs, getJob, retryJob, listMentionables };
