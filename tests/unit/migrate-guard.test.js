/**
 * Unit tests for the test-database guard (scripts/migrateTest.js), which
 * also protects every API test through tests/helpers.js.
 */
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

const { assertTestDatabase, forwardMigrations } = require("../../scripts/migrateTest");

describe("Test database guard", () => {
    test("only databases whose name ends in _test are accepted", () => {
        assert.doesNotThrow(() => assertTestDatabase("nivibox_test"));
        for (const name of ["nivibox_sql_practice", "nivibox", "nivibox_test_copy", "test", "", undefined]) {
            assert.throws(() => assertTestDatabase(name), /Refusing/, String(name));
        }
    });

    test("migrations run in filename order and skip *.down.sql", () => {
        const files = forwardMigrations();
        assert.equal(files[0], "001_create_tables.sql");
        assert.deepEqual(files, [...files].sort());
        assert.ok(files.every((file) => !file.endsWith(".down.sql")));
    });
});
