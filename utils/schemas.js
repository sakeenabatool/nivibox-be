/**
 * Request-body schemas for validateBody (see middleware/validate.js).
 * Only the fields listed here reach controllers; anything else in the body
 * (for example a client-supplied user_id) is discarded.
 */
const { aiConfig } = require("../config/ai");
const { PROVIDERS } = require("../config/integrations");

// POST /api/posts and PUT /api/posts/:id (title and body are replaced in full).
// category is optional: one of the predefined post_categories names (checked
// by the service). Omitted on create → "General"; omitted on edit → unchanged.
// visibility is optional: "public" (default on create) or "private"; omitted
// on edit -> unchanged. Changing only visibility does not re-run moderation.
const postSchema = {
    title: { label: "Title", required: true, type: "string", minLength: 1, maxLength: 255 },
    body: { label: "Body", required: true, type: "string", minLength: 1, maxLength: 10000 },
    category: { label: "Category", required: false, type: "string", minLength: 1, maxLength: 30 },
    visibility: { label: "Visibility", required: false, type: "string", lowercase: true, oneOf: ["public", "private"] },
    // Assignment 6: mentions the author SELECTED in the editor ([{ userId }],
    // GPT only), and the owner's opt-in to send a private post to GPT.
    // mentions omitted = no mentions (an edit replaces them); gptConsent
    // omitted on edit = unchanged.
    mentions: { label: "mentions", required: false, type: "mentions" },
    gptConsent: { label: "gptConsent", required: false, type: "boolean" }
};

// POST /api/admin/moderation/:type/:id/decision. A reason is required for a
// rejection (checked by the service: it depends on the decision). contentHash
// is optional; when sent, the decision applies only if the content is still
// exactly what the admin reviewed (the queue returns it).
const MODERATION_REASON_MAX = 1000;

// POST /api/ai/category-suggestions. postText is trimmed; its limit is
// AI_MAX_INPUT_CHARS (config/ai.js). visibility / postId say whether the post
// is private (the form's choice, or the saved post's); private text needs
// confirmPrivateSend: true.
// POST /api/ai/posts/:id/summary-suggestion. The text comes from the database;
// the body only confirms sending a private post.
const summarySuggestionSchema = {
    confirmPrivateSend: { label: "confirmPrivateSend", required: false, type: "boolean" }
};

// PUT /api/posts/:id/summary: the summary the author accepted (possibly
// edited). sourceHash, from the draft, makes the save fail with 409 if the
// post was edited since the draft was generated. The limit matches drafts
// (summaryService imports SUMMARY_MAX_CHARS from here).
const SUMMARY_MAX_CHARS = 500;
const summarySchema = {
    summary: { label: "Summary", required: true, type: "string", minLength: 1, maxLength: SUMMARY_MAX_CHARS },
    sourceHash: { label: "sourceHash", required: false, type: "string", lowercase: true, minLength: 64, maxLength: 64 }
};

const categorySuggestionSchema = {
    postText: { label: "postText", required: true, type: "string", minLength: 1, maxLength: aiConfig.maxInputChars },
    visibility: { label: "visibility", required: false, type: "string", lowercase: true, oneOf: ["public", "private"] },
    postId: { label: "postId", required: false, type: "id" },
    confirmPrivateSend: { label: "confirmPrivateSend", required: false, type: "boolean" }
};
const decisionSchema = {
    decision: { label: "Decision", required: true, type: "string", lowercase: true, oneOf: ["approved", "rejected"] },
    reason: { label: "Reason", required: false, type: "string", minLength: 1, maxLength: MODERATION_REASON_MAX },
    contentHash: { label: "contentHash", required: false, type: "string", lowercase: true, minLength: 64, maxLength: 64 }
};

// POST /api/posts/:postId/comments and PUT /api/comments/:id
const commentBodySchema = {
    body: { label: "Body", required: true, type: "string", minLength: 1, maxLength: 2000 },
    mentions: { label: "mentions", required: false, type: "mentions" }
};

// POST /api/comments/:commentId/replies
// postId is optional; when present the server verifies the parent comment
// belongs to that post.
const replySchema = {
    ...commentBodySchema,
    postId: { label: "postId", required: false, type: "id" }
};

// POST /api/chats — the other participant. The caller is always req.user.
const createChatSchema = {
    userId: { label: "userId", required: true, type: "id" }
};

// POST /api/chats/:chatId/messages — any senderId in the body is discarded.
const messageSchema = {
    body: { label: "Body", required: true, type: "string", minLength: 1, maxLength: 2000 }
};

// POST /api/posts/:id/shares — the recipient. The sender is always req.user.
const shareSchema = {
    userId: { label: "userId", required: true, type: "id" }
};

// PATCH /api/users/me: same rules as the name at registration.
const nameSchema = {
    name: { label: "Name", required: true, type: "string", minLength: 1, maxLength: 100 }
};

// Agent connections (Assignment 10). Agents get the website's own limits, but
// cannot send mentions or gptConsent: typing @GPT is only text.
const provider = { label: "provider", required: true, type: "string", oneOf: [...PROVIDERS] };
const pairingCodeSchema = { provider };
const exchangeSchema = { provider, code: { label: "code", required: true, type: "string", maxLength: 64 } };
const agentPostSchema = {
    title: postSchema.title, body: postSchema.body, category: postSchema.category, visibility: postSchema.visibility
};
const agentCommentSchema = { body: commentBodySchema.body };
const agentEditSchema = {
    title: { ...postSchema.title, required: false },
    body: { ...postSchema.body, required: false },
    category: postSchema.category,
    visibility: postSchema.visibility,
    revision: { label: "revision", required: true, type: "string", minLength: 32, maxLength: 32 }
};
const agentDeleteSchema = { approvalId: { label: "approvalId", required: true, type: "id" } };

module.exports = {
    pairingCodeSchema, exchangeSchema, agentPostSchema, agentCommentSchema, agentEditSchema, agentDeleteSchema,
    postSchema, commentBodySchema, replySchema, createChatSchema, messageSchema, shareSchema, nameSchema,
    decisionSchema, MODERATION_REASON_MAX, categorySuggestionSchema,
    summarySuggestionSchema, summarySchema, SUMMARY_MAX_CHARS
};
