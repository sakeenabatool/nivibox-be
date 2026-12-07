const categorySuggestionService = require("../services/categorySuggestionService");
const summaryService = require("../services/summaryService");
const { sendSuccess } = require("../utils/respond");

// POST /api/ai/category-suggestions  { postText, visibility?, postId?, confirmPrivateSend? }
// Read only: returns suggestions, never saves or changes a post.
async function suggestCategories(req, res) {
    const result = await categorySuggestionService.suggestCategories(req.user, req.body);
    res.set("Cache-Control", "no-store");
    sendSuccess(res, 200, result);
}

// POST /api/ai/posts/:id/summary-suggestion  { confirmPrivateSend? }
// Author only. Returns a draft; nothing is written.
async function suggestSummary(req, res) {
    const result = await summaryService.suggestSummary(req.user, req.ids.id, req.body);
    res.set("Cache-Control", "no-store");
    sendSuccess(res, 200, result);
}

module.exports = { suggestCategories, suggestSummary };
