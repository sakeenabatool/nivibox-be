const fs = require("fs");
const path = require("path");

const integrationService = require("../services/integrationService");
const ApiError = require("../utils/ApiError");
const { sendSuccess } = require("../utils/respond");

const PLUGIN_DIST = path.join(__dirname, "..", "nivibox-plugin", "dist");
const SERVER_FILE = path.join(PLUGIN_DIST, "nivibox-mcp.mjs");
const MCPB_FILE = path.join(PLUGIN_DIST, "nivibox-claude.mcpb");

/**
 * Where the built plugin is on this computer, for the copyable setup snippets.
 * Local development only: a server path means nothing (and should not be shown) anywhere else.
 */
function localSetup() {
    if (process.env.NODE_ENV === "production") return null;
    return { serverPath: SERVER_FILE, serverBuilt: fs.existsSync(SERVER_FILE), claudePackageBuilt: fs.existsSync(MCPB_FILE) };
}

// GET /api/integrations
async function list(req, res) {
    sendSuccess(res, 200, { connections: await integrationService.listConnections(req.user.id), setup: localSetup() });
}

// POST /api/integrations/pairing-codes  { provider }
async function createPairingCode(req, res) {
    const result = await integrationService.createPairingCode(req.user.id, req.sessionId, req.body.provider);
    res.set("Cache-Control", "no-store");
    sendSuccess(res, 201, result);
}

// POST /api/integrations/exchange  { code, provider }: the local installer only, no cookie
async function exchange(req, res) {
    const result = await integrationService.exchangeCode(req.body.code, req.body.provider);
    res.set("Cache-Control", "no-store");
    sendSuccess(res, 201, result);
}

// DELETE /api/integrations/:connectionId
async function disconnect(req, res) {
    sendSuccess(res, 200, await integrationService.disconnect(req.user.id, req.ids.connectionId));
}

// GET /api/integrations/claude-package: the private .mcpb file built from nivibox-plugin
function downloadClaudePackage(req, res) {
    if (!fs.existsSync(MCPB_FILE)) {
        throw ApiError.notFound("PACKAGE_NOT_BUILT", "The Claude extension is not built yet. Run npm run build in backend/nivibox-plugin.");
    }
    res.download(MCPB_FILE, "nivibox-claude.mcpb", { headers: { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
}

// GET /api/integrations/delete-approvals/:approvalId
async function getDeleteApproval(req, res) {
    sendSuccess(res, 200, { approval: await integrationService.getDeleteApproval(req.user.id, req.sessionId, req.ids.approvalId) });
}

// POST /api/integrations/delete-approvals/:approvalId/approve
async function approveDelete(req, res) {
    sendSuccess(res, 200, { approval: await integrationService.approveDelete(req.user.id, req.sessionId, req.ids.approvalId) });
}

// DELETE /api/integrations/delete-approvals/:approvalId
async function declineDelete(req, res) {
    sendSuccess(res, 200, await integrationService.declineDelete(req.user.id, req.sessionId, req.ids.approvalId));
}

module.exports = { list, createPairingCode, exchange, disconnect, downloadClaudePackage, getDeleteApproval, approveDelete, declineDelete };
