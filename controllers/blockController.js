const blockService = require("../services/blockService");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");

// POST /api/blocks/:userId
async function blockUser(req, res) {
    const block = await blockService.blockUser(req.user.id, req.ids.userId);
    sendSuccess(res, 201, { block });
}

// DELETE /api/blocks/:userId
async function unblockUser(req, res) {
    const result = await blockService.unblockUser(req.user.id, req.ids.userId);
    sendSuccess(res, 200, result);
}

// GET /api/blocks — users the caller has blocked
async function listBlocks(req, res) {
    const pagination = parsePagination(req.query);
    const { blocks, total } = await blockService.listBlocks(req.user.id, pagination);
    sendSuccess(res, 200, blocks, buildMeta(total, pagination));
}

module.exports = { blockUser, unblockUser, listBlocks };
