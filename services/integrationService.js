/**
 * Local agent connections (Assignment 10): pairing codes, the limited agent
 * credential, its revocation, and browser approval of agent deletions.
 *
 * - A pairing code and an agent token are returned exactly once and stored
 *   only as SHA-256 hashes.
 * - A connection belongs to the browser session that created its code. It works
 *   only while that session row exists and has not expired; logging out deletes
 *   the row, so the agent is signed out immediately.
 * - lockLiveConnection() re-checks all of this INSIDE each write transaction and
 *   locks the rows, so a disconnect or logout can never interleave with a write.
 */
const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { withTransaction } = require("../utils/transaction");
const { hashToken } = require("../utils/tokens");
const { generatePairingCode, normalizePairingCode, generateIntegrationToken, TOKEN_PATTERN } = require("../utils/pairingCode");
const { USER_AVATAR_URL } = require("../utils/avatar");
const { integrationConfig, PROVIDERS, SCOPES } = require("../config/integrations");

const EXCERPT_LENGTH = 200;

function excerpt(text) {
    const chars = Array.from(String(text));
    return chars.length <= EXCERPT_LENGTH ? chars.join("") : `${chars.slice(0, EXCERPT_LENGTH).join("")}…`;
}

const loginRequired = (message = "Log in to Nivibox and connect this agent again.") =>
    new ApiError(401, "LOGIN_REQUIRED", message);
const connectionRevoked = () =>
    new ApiError(401, "CONNECTION_REVOKED", "This agent was disconnected in Nivibox. Pair it again to continue.");

// ---------------------------------------------------------------- browser side

/** The three provider statuses for the settings page. Never includes a code, token or hash. */
async function listConnections(userId) {
    const { rows } = await pool.query(
        `SELECT DISTINCT ON (c.provider)
                c.id, c.provider, c.scopes, c.created_at AS "connectedAt", c.last_used_at AS "lastUsedAt",
                c.expires_at AS "expiresAt", c.revoked_at IS NOT NULL AS revoked,
                (c.expires_at <= now() OR s.expires_at <= now()) AS expired
         FROM integration_connections c
         JOIN sessions s ON s.id = c.session_id
         WHERE c.user_id = $1
         ORDER BY c.provider, c.created_at DESC, c.id DESC`,
        [userId]
    );
    const latest = new Map(rows.map((r) => [r.provider, r]));

    return PROVIDERS.map((provider) => {
        const row = latest.get(provider);
        if (!row) return { provider, status: "setup_needed", connectionId: null, scopes: [], connectedAt: null, lastUsedAt: null, expiresAt: null };
        const status = row.revoked ? "disconnected" : row.expired ? "expired" : "connected";
        return {
            provider,
            status,
            connectionId: Number(row.id),
            scopes: row.scopes,
            connectedAt: row.connectedAt,
            lastUsedAt: row.lastUsedAt,
            expiresAt: row.expiresAt
        };
    });
}

/** A new one-time code for one provider. Any earlier unused code of this session and provider stops working. */
async function createPairingCode(userId, sessionId, provider) {
    const code = generatePairingCode();

    const expiresAt = await withTransaction(async (client) => {
        await client.query(
            `DELETE FROM integration_pairing_codes
             WHERE consumed_at IS NULL AND (expires_at <= now() OR (session_id = $1 AND provider = $2))`,
            [sessionId, provider]
        );
        const { rows } = await client.query(
            `INSERT INTO integration_pairing_codes (user_id, session_id, provider, code_hash, expires_at)
             VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
             RETURNING expires_at AS "expiresAt"`,
            [userId, sessionId, provider, hashToken(normalizePairingCode(code)), integrationConfig.codeTtlSeconds]
        );
        return rows[0].expiresAt;
    });

    return { provider, code, expiresAt };
}

/** Disconnects one of the caller's own connections. Idempotent; 404 for anyone else's. */
async function disconnect(userId, connectionId) {
    const { rowCount } = await pool.query(
        "UPDATE integration_connections SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 AND user_id = $2",
        [connectionId, userId]
    );
    if (rowCount === 0) throw ApiError.notFound("CONNECTION_NOT_FOUND", "Connection not found");
    return { connectionId, status: "disconnected" };
}

// ---------------------------------------------------------------- local installer

/**
 * Exchanges a pairing code for the agent token (returned once, never stored
 * raw). The UPDATE consumes the code atomically: of two simultaneous requests
 * only one can match. A code used for the wrong provider is not consumed.
 * The new connection replaces the user's previous one for that provider.
 */
async function exchangeCode(rawCode, provider) {
    const code = normalizePairingCode(rawCode);
    const invalid = () => new ApiError(400, "PAIRING_CODE_INVALID", "This code is not valid for this agent. Create a new code in Nivibox.");
    if (!code) throw invalid();

    const codeHash = hashToken(code);
    const token = generateIntegrationToken();

    const connection = await withTransaction(async (client) => {
        const { rows: [used] } = await client.query(
            `UPDATE integration_pairing_codes pc SET consumed_at = now()
             FROM sessions s
             WHERE pc.code_hash = $1 AND pc.provider = $2 AND pc.consumed_at IS NULL AND pc.expires_at > now()
               AND s.id = pc.session_id AND s.expires_at > now()
             RETURNING pc.user_id AS "userId", pc.session_id AS "sessionId", s.expires_at AS "expiresAt"`,
            [codeHash, provider]
        );
        if (!used) return null;

        await client.query(
            "UPDATE integration_connections SET revoked_at = now() WHERE user_id = $1 AND provider = $2 AND revoked_at IS NULL",
            [used.userId, provider]
        );
        const { rows } = await client.query(
            `INSERT INTO integration_connections (user_id, session_id, provider, token_hash, scopes, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, scopes, expires_at AS "expiresAt"`,
            [used.userId, used.sessionId, provider, hashToken(token), SCOPES, used.expiresAt]
        );
        return rows[0];
    });

    if (!connection) {
        const { rows } = await pool.query(
            "SELECT 1 FROM integration_pairing_codes WHERE code_hash = $1 AND provider = $2 AND consumed_at IS NULL AND expires_at <= now()",
            [codeHash, provider]
        );
        if (rows.length > 0) throw new ApiError(400, "PAIRING_CODE_EXPIRED", "Code expired. Create a new code in Nivibox.");
        throw invalid();
    }

    return { token, provider, connectionId: Number(connection.id), scopes: connection.scopes, expiresAt: connection.expiresAt };
}

// ---------------------------------------------------------------- agent side

/**
 * Resolves an agent token to { user, connection }. The user always comes from
 * the connection row. 401 LOGIN_REQUIRED when the token is missing, unknown
 * (e.g. logged out), expired or used by another provider's bridge;
 * 401 CONNECTION_REVOKED after a disconnect.
 */
async function authenticateToken(token, provider) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) throw loginRequired();

    const { rows } = await pool.query(
        `SELECT c.id AS "connectionId", c.session_id AS "sessionId", c.provider, c.scopes,
                c.expires_at AS "connectionExpiresAt", c.revoked_at IS NOT NULL AS revoked,
                (c.expires_at <= now() OR s.expires_at <= now()) AS expired,
                u.id, u.name, u.created_at AS "createdAt", ${USER_AVATAR_URL} AS "avatarUrl"
         FROM integration_connections c
         JOIN sessions s ON s.id = c.session_id AND s.user_id = c.user_id
         JOIN users u ON u.id = c.user_id AND u.account_type = 'human'
         WHERE c.token_hash = $1`,
        [hashToken(token)]
    );
    const row = rows[0];

    if (!row || row.provider !== provider) throw loginRequired();
    if (row.revoked) throw connectionRevoked();
    if (row.expired) throw loginRequired("Session ended, reconnect. Log in to Nivibox and pair this agent again.");

    await pool.query("UPDATE integration_connections SET last_used_at = now() WHERE id = $1", [row.connectionId]);

    return {
        user: { id: row.id, name: row.name, createdAt: row.createdAt, avatarUrl: row.avatarUrl },
        connection: {
            id: Number(row.connectionId), sessionId: row.sessionId, provider: row.provider,
            scopes: row.scopes, expiresAt: row.connectionExpiresAt
        }
    };
}

/**
 * Run inside a write transaction: fails unless the session and connection are
 * still live, and holds both rows so logout / disconnect wait for the commit.
 * The session is locked first, the same order logout's cascade uses.
 */
async function lockLiveConnection(client, connection) {
    const session = await client.query(
        "SELECT 1 FROM sessions WHERE id = $1 AND expires_at > clock_timestamp() FOR SHARE", [connection.sessionId]
    );
    if (session.rowCount === 0) throw loginRequired();

    const { rows } = await client.query(
        `SELECT revoked_at IS NOT NULL AS revoked, expires_at <= clock_timestamp() AS expired
         FROM integration_connections WHERE id = $1 FOR SHARE`,
        [connection.id]
    );
    if (rows.length === 0 || rows[0].expired) throw loginRequired();
    if (rows[0].revoked) throw connectionRevoked();
}

// ---------------------------------------------------------------- delete approvals

/** Records that the agent wants to delete `postId` (ownership already checked). Approves nothing. */
async function createDeleteApproval(connection, postId) {
    return withTransaction(async (client) => {
        await lockLiveConnection(client, connection);
        const { rows } = await client.query(
            `INSERT INTO integration_delete_approvals (connection_id, session_id, post_id, expires_at)
             VALUES ($1, $2, $3, now() + make_interval(secs => $4))
             RETURNING id, expires_at AS "expiresAt"`,
            [connection.id, connection.sessionId, postId, integrationConfig.approvalTtlSeconds]
        );
        return { approvalId: Number(rows[0].id), expiresAt: rows[0].expiresAt };
    });
}

const approvalNotFound = () => ApiError.notFound("APPROVAL_NOT_FOUND",
    "This delete request was not found. It may have been used already, or it belongs to another login session.");

/** What the confirmation page shows: the exact post and everything deleted with it. Same browser session only. */
async function getDeleteApproval(userId, sessionId, approvalId) {
    const { rows } = await pool.query(
        `SELECT a.id, a.expires_at AS "expiresAt", a.approved_at IS NOT NULL AS approved,
                a.consumed_at IS NOT NULL AS consumed, a.expires_at <= now() AS expired,
                c.provider, c.revoked_at IS NOT NULL AS revoked,
                p.id AS "postId", p.title, p.body, p.created_at AS "createdAt", p.visibility,
                (SELECT count(*)::int FROM comments cm WHERE cm.post_id = p.id) AS comments,
                (SELECT count(*)::int FROM post_likes pl WHERE pl.post_id = p.id) AS likes,
                (SELECT count(*)::int FROM post_shares ps WHERE ps.post_id = p.id) AS shares
         FROM integration_delete_approvals a
         JOIN integration_connections c ON c.id = a.connection_id
         JOIN posts p ON p.id = a.post_id AND p.user_id = c.user_id
         WHERE a.id = $1 AND a.session_id = $2 AND c.user_id = $3`,
        [approvalId, sessionId, userId]
    );
    const row = rows[0];
    if (!row) throw approvalNotFound();

    const status = row.revoked ? "disconnected" : row.consumed ? "used" : row.expired ? "expired" : row.approved ? "approved" : "pending";
    return {
        id: Number(row.id),
        provider: row.provider,
        status,
        expiresAt: row.expiresAt,
        post: { id: row.postId, title: row.title, excerpt: excerpt(row.body), createdAt: row.createdAt, visibility: row.visibility },
        impact: { comments: row.comments, likes: row.likes, shares: row.shares }
    };
}

/** The user approves in the browser. Idempotent while pending or approved. */
async function approveDelete(userId, sessionId, approvalId) {
    const { rowCount } = await pool.query(
        `UPDATE integration_delete_approvals a SET approved_at = COALESCE(a.approved_at, now())
         FROM integration_connections c
         WHERE a.id = $1 AND a.session_id = $2 AND c.id = a.connection_id AND c.user_id = $3
           AND c.revoked_at IS NULL AND a.consumed_at IS NULL AND a.expires_at > now()`,
        [approvalId, sessionId, userId]
    );
    const approval = await getDeleteApproval(userId, sessionId, approvalId);   // 404 when not theirs
    if (rowCount === 0) {
        throw ApiError.conflict("APPROVAL_NOT_ACTIVE", "This delete request is no longer active. Ask the agent to start again.");
    }
    return approval;
}

/** The user refuses: the request disappears and the agent can no longer use it. */
async function declineDelete(userId, sessionId, approvalId) {
    const { rowCount } = await pool.query(
        `DELETE FROM integration_delete_approvals a USING integration_connections c
         WHERE a.id = $1 AND a.session_id = $2 AND c.id = a.connection_id AND c.user_id = $3 AND a.consumed_at IS NULL`,
        [approvalId, sessionId, userId]
    );
    if (rowCount === 0) throw approvalNotFound();
    return { id: approvalId, declined: true };
}

/** Inside the delete transaction: uses up the approval for exactly this connection, session and post. */
async function consumeDeleteApproval(client, connection, postId, approvalId) {
    const params = [approvalId, connection.id, connection.sessionId, postId];
    const { rowCount } = await client.query(
        `UPDATE integration_delete_approvals SET consumed_at = now()
         WHERE id = $1 AND connection_id = $2 AND session_id = $3 AND post_id = $4
           AND approved_at IS NOT NULL AND consumed_at IS NULL AND expires_at > clock_timestamp()`,
        params
    );
    if (rowCount === 1) return;

    const { rows: [row] } = await client.query(
        `SELECT approved_at IS NULL AS pending, consumed_at IS NOT NULL AS consumed, expires_at <= clock_timestamp() AS expired
         FROM integration_delete_approvals
         WHERE id = $1 AND connection_id = $2 AND session_id = $3 AND post_id = $4`,
        params
    );
    if (row && !row.consumed && row.expired) {
        throw ApiError.conflict("APPROVAL_EXPIRED", "The delete approval expired. Request a new one.");
    }
    if (row && !row.consumed && row.pending) {
        throw ApiError.conflict("APPROVAL_PENDING", "The user has not approved this deletion in Nivibox yet.");
    }
    throw ApiError.forbidden("This approval is not valid for this post.", "APPROVAL_INVALID");
}

module.exports = {
    listConnections, createPairingCode, disconnect, exchangeCode, authenticateToken, lockLiveConnection,
    createDeleteApproval, getDeleteApproval, approveDelete, declineDelete, consumeDeleteApproval, excerpt
};
