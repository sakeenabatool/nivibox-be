/**
 * Unit tests for utils/pagination.js (no database, no server).
 * Edge cases a client could send through ?limit= and ?offset=.
 */
const { describe, test } = require("node:test");
const assert = require("node:assert/strict");

const { parsePagination, buildMeta, DEFAULT_LIMIT, MAX_LIMIT } = require("../../utils/pagination");

/** Runs parsePagination and returns the 400 error's field names. */
function rejectedFields(query) {
    try {
        parsePagination(query);
    } catch (error) {
        assert.equal(error.status, 400);
        assert.equal(error.code, "VALIDATION_ERROR");
        return error.details.map((d) => d.field).sort();
    }
    assert.fail(`expected ${JSON.stringify(query)} to be rejected`);
}

describe("parsePagination: defaults", () => {
    test("no query, or empty values, gives limit 20 and offset 0", () => {
        assert.deepEqual(parsePagination(), { limit: DEFAULT_LIMIT, offset: 0 });
        assert.deepEqual(parsePagination({}), { limit: 20, offset: 0 });
        assert.deepEqual(parsePagination({ limit: "", offset: "" }), { limit: 20, offset: 0 });
    });

    test("valid values are returned as numbers", () => {
        assert.deepEqual(parsePagination({ limit: "5", offset: "40" }), { limit: 5, offset: 40 });
    });
});

describe("parsePagination: limits", () => {
    test("limit 1 and limit 100 (the maximum) are accepted", () => {
        assert.equal(parsePagination({ limit: "1" }).limit, 1);
        assert.equal(parsePagination({ limit: String(MAX_LIMIT) }).limit, 100);
    });

    test("limit 0 and limit 101 are rejected, not silently clamped", () => {
        assert.deepEqual(rejectedFields({ limit: "0" }), ["limit"]);
        assert.deepEqual(rejectedFields({ limit: "101" }), ["limit"]);
    });

    test("offset 0 is accepted; a huge offset beyond int4 is rejected", () => {
        assert.equal(parsePagination({ offset: "0" }).offset, 0);
        assert.equal(parsePagination({ offset: "2147483647" }).offset, 2147483647);
        assert.deepEqual(rejectedFields({ offset: "2147483648" }), ["offset"]);
    });
});

describe("parsePagination: invalid input", () => {
    for (const raw of ["-1", "1.5", "abc", "10abc", " 10", "1e2", "0x10"]) {
        test(`limit ${JSON.stringify(raw)} is rejected`, () => {
            assert.deepEqual(rejectedFields({ limit: raw }), ["limit"]);
        });
    }

    test("a repeated parameter (?limit=1&limit=2 arrives as an array) is rejected", () => {
        assert.deepEqual(rejectedFields({ limit: ["1", "2"] }), ["limit"]);
    });

    test("both invalid fields are reported together", () => {
        assert.deepEqual(rejectedFields({ limit: "x", offset: "-5" }), ["limit", "offset"]);
    });
});

describe("buildMeta", () => {
    test("echoes the total and the parsed page", () => {
        assert.deepEqual(buildMeta(57, { limit: 20, offset: 40 }), { total: 57, limit: 20, offset: 40 });
    });
});
