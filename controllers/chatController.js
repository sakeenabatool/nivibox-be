const chatService = require("../services/chatService");
const { sendSuccess } = require("../utils/respond");
const { parsePagination, buildMeta } = require("../utils/pagination");

// POST /api/chats — find or create; 201 if created, 200 if it already existed
async function createChat(req, res) {
    const { chat, created } = await chatService.findOrCreateChat(req.user.id, req.body.userId);
    sendSuccess(res, created ? 201 : 200, { chat });
}

// GET /api/chats
async function listChats(req, res) {
    const pagination = parsePagination(req.query);
    const { chats, total } = await chatService.listChats(req.user.id, pagination);
    sendSuccess(res, 200, chats, buildMeta(total, pagination));
}

// GET /api/chats/:chatId/messages — participants only
async function listMessages(req, res) {
    const pagination = parsePagination(req.query);
    const { messages, total } = await chatService.listMessages(req.user.id, req.ids.chatId, pagination);
    sendSuccess(res, 200, messages, buildMeta(total, pagination));
}

// POST /api/chats/:chatId/messages — participants only; sender is always req.user
async function sendMessage(req, res) {
    const message = await chatService.sendMessage(req.user, req.ids.chatId, req.body);
    sendSuccess(res, 201, { message });
}

module.exports = { createChat, listChats, listMessages, sendMessage };
