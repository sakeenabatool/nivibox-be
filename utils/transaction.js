const pool = require("../config/db");

/**
 * Runs `work(client)` inside one database transaction on a dedicated client.
 * Commits if `work` resolves, rolls back if it throws, and always releases
 * the client back to the pool.
 */
async function withTransaction(work) {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
    } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Like withTransaction, but first tells PostgreSQL who is acting, so the
 * audit trigger (audit_row_update, migration 006) records them as
 * audit_logs.changed_by. set_config(..., true) is TRANSACTION-LOCAL: it ends
 * with COMMIT/ROLLBACK, so the value never leaks to the next request that
 * reuses this pooled connection.
 */
async function withUser(userId, work) {
    if (!Number.isInteger(userId) || userId < 1) {
        throw new TypeError("withUser: userId must be a positive integer");
    }

    return withTransaction(async (client) => {
        await client.query("SELECT set_config('app.current_user_id', $1, true)", [String(userId)]);
        return work(client);
    });
}

module.exports = { withTransaction, withUser };
