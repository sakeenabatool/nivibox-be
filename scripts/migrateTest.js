/**
 * Builds the TEST database from nothing: drops and recreates the public
 * schema, then applies every forward migration in migrations/ in filename
 * order (001 … 011; *.down.sql files are skipped).
 *
 *   npm run db:migrate:test
 *
 * Used locally and in GitHub Actions, so both run the same steps.
 *
 * Safety: this is destructive, so it refuses to run unless DB_NAME ends in
 * "_test" (for example nivibox_test). It can never touch the development
 * database nivibox_sql_practice. Settings come from the environment, which
 * `npm run` fills from backend/.env.test (gitignored) when that file exists.
 */
const fs = require("fs");
const path = require("path");
const { Client } = require("pg");

const MIGRATIONS_DIR = path.join(__dirname, "..", "migrations");

function assertTestDatabase(name) {
    if (!name || !/_test$/.test(name)) {
        throw new Error(
            `Refusing to migrate database "${name || "(DB_NAME not set)"}": ` +
            "db:migrate:test only runs against a database whose name ends in _test. " +
            "Create backend/.env.test from .env.test.example."
        );
    }
}

function forwardMigrations() {
    return fs.readdirSync(MIGRATIONS_DIR)
        .filter((file) => /^\d+_.*\.sql$/.test(file) && !file.endsWith(".down.sql"))
        .sort();
}

async function main() {
    assertTestDatabase(process.env.DB_NAME);

    const client = new Client({
        host: process.env.DB_HOST,
        port: process.env.DB_PORT,
        database: process.env.DB_NAME,
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD
    });
    await client.connect();

    try {
        // Fresh start on every run: no leftovers from an earlier run.
        await client.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");

        for (const file of forwardMigrations()) {
            const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
            await client.query(sql);
            console.log(`applied ${file}`);
        }
        console.log(`Test database ${process.env.DB_NAME} is ready.`);
    } finally {
        await client.end();
    }
}

if (require.main === module) {
    main().catch((error) => {
        console.error(error.message);
        process.exit(1);
    });
}

module.exports = { assertTestDatabase, forwardMigrations };
