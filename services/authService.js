const bcrypt = require("bcryptjs");

const pool = require("../config/db");
const ApiError = require("../utils/ApiError");
const { generateSessionToken, hashToken } = require("../utils/tokens");
const { SESSION_TTL_MS } = require("../utils/sessionCookie");
const { withTransaction } = require("../utils/transaction");
const { USER_AVATAR_URL } = require("../utils/avatar");

// bcrypt work factor: 2^12 rounds (~200-300 ms per hash with bcryptjs).
const BCRYPT_COST = 12;

// bcrypt only uses the first 72 bytes of a password. Registration rejects
// longer passwords, and login treats them as wrong; otherwise "a 72-byte
// password + anything" would also be accepted.
const BCRYPT_MAX_BYTES = 72;

// Used when the email does not exist (or the account has no password), so
// that login takes roughly the same time either way and response timing does
// not reveal which emails are registered.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync("nivibox-timing-equaliser", BCRYPT_COST);

const INVALID_CREDENTIALS_MESSAGE = "Invalid email or password";

// Columns safe to return to the user themselves. password_hash is never selected here.
// role lets the frontend show admin navigation; it is NEVER trusted for
// authorization (requireAdmin re-reads it from the database on every call).
const PRIVATE_USER_COLUMNS = `u.id, u.name, u.email, u.created_at AS "createdAt", ${USER_AVATAR_URL} AS "avatarUrl", u.role`;

/**
 * Inserts a new session row (storing only the SHA-256 hash of the token)
 * and returns the raw token for the cookie.
 */
async function createSession(client, userId) {
    const token = generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

    await client.query(
        "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)",
        [userId, hashToken(token), expiresAt]
    );

    return { token, expiresAt };
}

/**
 * Registers a user and logs them in (one transaction).
 * Expects already-validated input: name trimmed, email trimmed + lowercased.
 * `previousToken` is any session cookie already on the request; that session
 * is ended so the browser is only ever logged in as the new account.
 */
async function register({ name, email, password }, previousToken) {
    // Case-insensitive duplicate check: the DB's UNIQUE(email) is case-sensitive,
    // so we compare lower(email) to also catch older rows stored in mixed case.
    const existing = await pool.query("SELECT 1 FROM users WHERE lower(email) = $1", [email]);

    if (existing.rowCount > 0) {
        throw ApiError.conflict("EMAIL_TAKEN", "An account with this email already exists");
    }

    const passwordHash = await bcrypt.hash(password, BCRYPT_COST);

    try {
        return await withTransaction(async (client) => {
            const { rows } = await client.query(
                // role is a constant, never request data: every new account is
                // an ordinary user (validateBody also drops any "role" field).
                `INSERT INTO users AS u (name, email, password_hash, role)
                 VALUES ($1, $2, $3, 'user')
                 RETURNING ${PRIVATE_USER_COLUMNS}`,
                [name, email, passwordHash]
            );

            const user = rows[0];

            if (previousToken) {
                await client.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(previousToken)]);
            }

            const { token, expiresAt } = await createSession(client, user.id);

            return { user, token, expiresAt };
        });
    } catch (err) {
        // Two simultaneous registrations with the same email: the second one
        // passes the pre-check but hits the UNIQUE constraint.
        if (err.code === "23505" && err.constraint === "users_email_key") {
            throw ApiError.conflict("EMAIL_TAKEN", "An account with this email already exists");
        }
        throw err;
    }
}

/**
 * Verifies credentials and creates a new session.
 * `previousToken` is the session cookie already present on the request (if
 * any); that session is replaced so old sessions do not accumulate.
 */
async function login({ email, password }, previousToken) {
    const { rows } = await pool.query(
        `SELECT ${PRIVATE_USER_COLUMNS}, u.password_hash
         FROM users u
         WHERE lower(u.email) = $1 AND u.account_type = 'human'`,
        [email]
    );

    const row = rows[0];
    const tooLong = Buffer.byteLength(password, "utf8") > BCRYPT_MAX_BYTES;

    // Always run one bcrypt comparison so the response time is the same for
    // unknown emails, password-less accounts and over-long passwords.
    const storedHash = row && row.password_hash && !tooLong ? row.password_hash : DUMMY_PASSWORD_HASH;
    const passwordMatches = await bcrypt.compare(password, storedHash);

    // Same error for unknown email, wrong password, over-long password and accounts with no password set.
    if (!row || !row.password_hash || tooLong || !passwordMatches) {
        throw new ApiError(401, "INVALID_CREDENTIALS", INVALID_CREDENTIALS_MESSAGE);
    }

    const user = { id: row.id, name: row.name, email: row.email, createdAt: row.createdAt, avatarUrl: row.avatarUrl, role: row.role };

    const session = await withTransaction(async (client) => {
        if (previousToken) {
            await client.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(previousToken)]);
        }

        // Housekeeping: remove this user's expired sessions.
        await client.query("DELETE FROM sessions WHERE user_id = $1 AND expires_at <= NOW()", [user.id]);

        return createSession(client, user.id);
    });

    return { user, token: session.token, expiresAt: session.expiresAt };
}

/** Deletes one session by id (logout). */
async function logout(sessionId) {
    await pool.query("DELETE FROM sessions WHERE id = $1", [sessionId]);
}

/**
 * Resolves a raw cookie token to its active session and user.
 * Returns null if the token is unknown or expired.
 */
async function findSessionByToken(token) {
    const { rows } = await pool.query(
        `SELECT s.id AS "sessionId", ${PRIVATE_USER_COLUMNS}
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = $1
           AND s.expires_at > NOW()
           AND u.account_type = 'human'`,
        [hashToken(token)]
    );

    if (rows.length === 0) {
        return null;
    }

    const { sessionId, ...user } = rows[0];
    return { sessionId, user };
}

module.exports = { register, login, logout, findSessionByToken };
