#!/usr/bin/env node
/**
 * Promotes an EXISTING user to admin, by email. Local CLI only: there is no
 * HTTP endpoint that can grant admin.
 *
 *   npm run seed:admin -- someone@example.com
 *   ADMIN_EMAIL=someone@example.com npm run seed:admin      (bash)
 *   $env:ADMIN_EMAIL="someone@example.com"; npm run seed:admin   (PowerShell)
 *
 * The command-line argument wins over ADMIN_EMAIL. The email is matched
 * case-insensitively, like login. The account must already exist (register it
 * in the app first); this script never creates users or sets passwords.
 *
 * Idempotent: an existing admin is reported and left unchanged. The UPDATE is
 * audited by the audit_logs trigger with changed_by = NULL (a system change,
 * not made by a signed-in user).
 *
 * Exit codes: 0 promoted or already admin, 1 bad input or user not found,
 * 2 database error. Only the user id and the result are printed; the
 * database password is never printed.
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });

const { EMAIL_PATTERN } = require("../middleware/validate");

function readEmail(argv, env) {
    const fromArg = argv.find((a) => !a.startsWith("-"));
    const raw = fromArg ?? env.ADMIN_EMAIL;
    if (typeof raw !== "string") return null;
    const email = raw.trim().toLowerCase();
    return email.length > 0 && email.length <= 255 && EMAIL_PATTERN.test(email) ? email : null;
}

async function main() {
    const email = readEmail(process.argv.slice(2), process.env);

    if (!email) {
        console.error("Usage: npm run seed:admin -- <email>   (or set ADMIN_EMAIL)");
        console.error("The email must be a valid address of an existing account.");
        return 1;
    }

    // Required lazily so a usage error does not open a database connection.
    const pool = require("../config/db");
    const { withTransaction } = require("../utils/transaction");

    try {
        return await withTransaction(async (client) => {
            const { rows } = await client.query(
                "SELECT id, role FROM users WHERE lower(email) = $1 FOR UPDATE",
                [email]
            );

            if (rows.length === 0) {
                console.error("No user with that email. Register the account in the app first, then run this again.");
                return 1;
            }

            // users_email_key is case-sensitive, so very old rows could differ
            // only in case. Refuse rather than promote the wrong account.
            if (rows.length > 1) {
                console.error(`${rows.length} accounts match that email ignoring case (ids ${rows.map((r) => r.id).join(", ")}). Promote one with SQL instead.`);
                return 1;
            }

            const [user] = rows;

            if (user.role === "admin") {
                console.log(`User ${user.id} is already an admin. Nothing changed.`);
                return 0;
            }

            await client.query("UPDATE users SET role = 'admin' WHERE id = $1", [user.id]);
            console.log(`User ${user.id} is now an admin (was "${user.role}").`);
            return 0;
        });
    } catch (err) {
        if (err.code === "42703") {
            console.error('Column users.role does not exist. Run database/migrations/007_ai_moderation_and_roles.sql first.');
        } else {
            console.error(`Database error: ${err.message}`);
        }
        return 2;
    } finally {
        await pool.end();
    }
}

if (require.main === module) {
    main().then((code) => { process.exitCode = code; });
}

module.exports = { readEmail };
