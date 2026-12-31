/** The plugin against a FAKE Nivibox API: no database, no real agent, no real credential store. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { checkApiUrl, createApi } from "../src/api.mjs";
import { createConnection, readCode } from "../src/connection.mjs";
import { createStore } from "../src/credentials.mjs";
import { createServer } from "../src/tools.mjs";

const TOKEN = `nvb_${"a".repeat(43)}`;
const CODE = "ABCD-EFGH-JKMN";
const POST = { id: 7, title: "Old title", body: "Old body", category: "General", visibility: "private", revision: "r".repeat(32) };

let http, apiUrl, requests, answers;

before(async () => {
    http = createHttpServer(async (req, res) => {
        let text = "";
        for await (const chunk of req) text += chunk;
        const request = { route: `${req.method} ${req.url}`, headers: req.headers, body: text ? JSON.parse(text) : undefined };
        requests.push(request);
        const answer = answers[request.route];
        const [status, data] = typeof answer === "function" ? answer(request) : answer ?? [404, { code: "NOT_FOUND", message: "no" }];
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(status < 400 ? { success: true, data } : { success: false, error: data }));
    });
    await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
    apiUrl = `http://127.0.0.1:${http.address().port}`;
});
after(() => http.close());
beforeEach(() => { requests = []; answers = {}; });

const memoryStore = (value = null) => ({ value, async read() { return this.value; }, async write(_p, v) { this.value = v; }, async remove() { this.value = null; } });
const paired = () => memoryStore(JSON.stringify({ token: TOKEN }));

async function connect({ store = paired(), code, provider = "claude", url = apiUrl } = {}) {
    const connection = createConnection({ apiUrl: url, provider, store, code });
    const server = createServer({ provider, call: createApi({ apiUrl: url, provider, getToken: connection.getToken }) });
    const client = new Client({ name: "test", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const use = async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args });
        const text = result.content[0].text;
        return { isError: Boolean(result.isError), text, data: result.isError && !text.startsWith("{") ? null : JSON.parse(text) };
    };
    return { client, use, connection, store };
}

describe("Tool list", () => {
    test("the same seven tools for every agent; only the three readers are marked read-only", async () => {
        for (const provider of ["chatgpt", "claude", "antigravity"]) {
            const { client } = await connect({ provider });
            const { tools } = await client.listTools();
            const readers = tools.filter((t) => t.annotations.readOnlyHint).map((t) => t.name);
            assert.equal(tools.length, 7);
            assert.deepEqual(readers, ["connection_status", "list_my_recent_posts", "find_user_posts"]);
            assert.equal(tools.find((t) => t.name === "delete_recent_post").annotations.destructiveHint, true);
            assert.ok(tools.every((t) => !JSON.stringify(t.inputSchema).match(/token|password|pairing/i)), "no tool asks for a secret");
        }
    });
});

describe("Connection", () => {
    test("sends the token and provider, and reports the display name", async () => {
        answers["GET /api/agent/me"] = [200, { displayName: "Alice", provider: "claude", expiresAt: "2027-01-01T00:00:00Z" }];
        const { use } = await connect();
        const { data, text } = await use("connection_status");
        assert.equal(data.connected, true);
        assert.equal(data.displayName, "Alice");
        assert.equal(requests[0].headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(requests[0].headers["x-nivibox-provider"], "claude");
        assert.ok(!text.includes(TOKEN));
    });

    test("not paired: LOGIN_REQUIRED without calling the server", async () => {
        const { use } = await connect({ store: memoryStore() });
        assert.equal((await use("connection_status")).data.status, "LOGIN_REQUIRED");
        const write = await use("create_post", { title: "t", body: "b" });
        assert.equal(write.isError, true);
        assert.equal(write.data.error, "LOGIN_REQUIRED");
        assert.equal(requests.length, 0);
    });

    test("revoked after a good status: the write reports it and is not repeated", async () => {
        answers["GET /api/agent/me"] = [200, { displayName: "Alice", provider: "claude" }];
        answers["POST /api/agent/posts"] = [401, { code: "CONNECTION_REVOKED", message: "Disconnected" }];
        const { use } = await connect();
        assert.equal((await use("connection_status")).data.connected, true);
        const result = await use("create_post", { title: "t", body: "b" });
        assert.equal(result.isError, true);
        assert.equal(result.data.error, "CONNECTION_REVOKED");
        assert.equal(requests.filter((r) => r.route.startsWith("POST")).length, 1);
    });

    test("paired again while running: the new saved token is picked up", async () => {
        const store = paired();
        const fresh = `nvb_${"b".repeat(43)}`;
        answers["GET /api/agent/me"] = (r) => (r.headers.authorization === `Bearer ${fresh}`
            ? [200, { displayName: "Alice", provider: "claude" }] : [401, { code: "CONNECTION_REVOKED", message: "Disconnected" }]);
        const { use } = await connect({ store });
        assert.equal((await use("connection_status")).data.connected, false);
        store.value = JSON.stringify({ token: fresh });
        assert.equal((await use("connection_status")).data.connected, true);
    });

    test("server not running: says so", async () => {
        const { use } = await connect({ url: "http://127.0.0.1:9" });
        const { data } = await use("connection_status");
        assert.equal(data.status, "LOCAL_SERVER_OFFLINE");
        assert.match(data.message, /Local server is offline/);
    });

    test("the address must be on this computer", () => {
        assert.equal(checkApiUrl(""), "http://127.0.0.1:5000");
        for (const bad of ["https://evil.example", "http://192.168.1.5:5000", "http://localhost.evil.example", "http://a:b@localhost", "file:///x", "x"]) {
            assert.throws(() => checkApiUrl(bad), /on this computer/, bad);
        }
    });
});

describe("Pairing", () => {
    const accept = () => { answers["POST /api/integrations/exchange"] = [201, { token: TOKEN, provider: "claude", expiresAt: "2027-01-01" }]; };

    test("a code from the agent's settings is exchanged once, not again on the next start", async () => {
        accept();
        answers["GET /api/agent/me"] = [200, { displayName: "Alice", provider: "claude" }];
        const store = memoryStore();
        for (let start = 0; start < 2; start += 1) {
            const { use } = await connect({ store, code: CODE });
            assert.equal((await use("connection_status")).data.connected, true);
        }
        const exchanges = requests.filter((r) => r.route.endsWith("/exchange"));
        assert.equal(exchanges.length, 1);
        assert.deepEqual(exchanges[0].body, { code: "ABCDEFGHJKMN", provider: "claude" });
        assert.equal(exchanges[0].headers.origin, undefined);
        assert.ok(!store.value.includes("ABCDEFGHJKMN"), "the code itself is not saved");
    });

    test("an expired code gives the recovery message, not a crash", async () => {
        answers["POST /api/integrations/exchange"] = [400, { code: "PAIRING_CODE_EXPIRED", message: "Code expired. Create a new code in Nivibox." }];
        const { use } = await connect({ store: memoryStore(), code: CODE });
        const { data } = await use("connection_status");
        assert.equal(data.status, "PAIRING_CODE_EXPIRED");
        assert.match(data.message, /Create a new code/);
    });

    test("unfilled settings are not codes", () => {
        for (const value of [undefined, "", "${user_config.pairing_code}", "ABC", "ABCD-EFGH-JKM!"]) assert.equal(readCode(value), null);
        assert.equal(readCode("abcd efgh jkmn"), "ABCDEFGHJKMN");
    });
});

describe("Actions", () => {
    test("create_post is private unless asked; bad input never reaches the server", async () => {
        answers["POST /api/agent/posts"] = [201, { post: { id: 1 }, message: "The post is saved but waiting for review." }];
        const { use } = await connect();
        const { text } = await use("create_post", { title: "My project update", body: "Done" });
        assert.match(text, /waiting for review/);
        assert.deepEqual(requests[0].body, { title: "My project update", body: "Done", visibility: "private" });
        for (const args of [{ title: "x".repeat(256), body: "b" }, { title: "t", body: "x".repeat(10001) }, { title: "t" }, { title: "t", body: "b", visibility: "friends" }]) {
            assert.equal((await use("create_post", args)).isError, true);
        }
        assert.equal(requests.length, 1);
    });

    test("a user id smuggled into the arguments is dropped", async () => {
        answers["POST /api/agent/posts"] = [201, { post: { id: 1 } }];
        const { use } = await connect();
        await use("create_post", { title: "t", body: "b", userId: 99, mentions: [{ userId: 1 }] });
        assert.ok(requests.length === 0 || !("userId" in requests[0].body || "mentions" in requests[0].body));
    });

    test("find_user_posts asks which person when several match", async () => {
        answers["GET /api/agent/users?search=ali&limit=10"] = [200, { users: [{ id: 1, name: "Alice" }, { id: 2, name: "Alina" }], total: 2 }];
        answers["GET /api/agent/users?search=bob&limit=10"] = [200, { users: [{ id: 3, name: "Bob" }], total: 1 }];
        answers["GET /api/agent/user-posts?userId=3&limit=10"] = [200, { posts: [{ id: 9, title: "Hi", author: { id: 3, name: "Bob" } }], total: 1 }];
        const { use } = await connect();
        const many = (await use("find_user_posts", { search: "ali" })).data;
        assert.equal(many.users.length, 2);
        assert.equal(many.posts, undefined);
        assert.equal((await use("find_user_posts", { search: "bob" })).data.posts[0].id, 9);
        assert.equal((await use("find_user_posts", {})).isError, true);
        assert.equal((await use("list_my_recent_posts", { limit: 11 })).isError, true);
    });

    test("edit: preview saves nothing; only the previewed change can be confirmed", async () => {
        answers["GET /api/agent/my-posts/7"] = [200, { post: POST }];
        answers["PUT /api/agent/posts/7"] = [200, { post: { id: 7 }, changed: ["title"] }];
        const { use } = await connect();
        const preview = (await use("edit_recent_post", { post_id: 7, title: "New title" })).data;
        assert.equal(preview.saved, false);
        assert.deepEqual([preview.before, preview.after], [{ title: "Old title" }, { title: "New title" }]);
        assert.ok(requests.every((r) => r.route.startsWith("GET")));

        const other = await use("edit_recent_post", { post_id: 7, title: "Something else", confirmation: preview.confirmation });
        assert.equal(other.data.error, "PREVIEW_REQUIRED");
        assert.equal((await use("edit_recent_post", { post_id: 7, title: "New title", confirmation: preview.confirmation })).isError, false);
        assert.deepEqual(requests.at(-1).body, { title: "New title", revision: POST.revision });
        assert.equal((await use("edit_recent_post", { post_id: 7 })).isError, true);
    });

    test("delete: first a link for the user, then only with the approval id", async () => {
        answers["POST /api/agent/posts/7/delete-intents"] = [201, { approvalId: 5, confirmUrl: "http://localhost:5173/integrations/delete-approvals/5" }];
        answers["DELETE /api/agent/posts/7"] = [409, { code: "APPROVAL_PENDING", message: "Not approved yet" }];
        const { use } = await connect();
        assert.match((await use("delete_recent_post", { post_id: 7 })).data.confirmUrl, /delete-approvals\/5$/);
        assert.ok(requests.every((r) => !r.route.startsWith("DELETE")));
        assert.equal((await use("delete_recent_post", { post_id: 7, approval_id: 5 })).data.error, "APPROVAL_PENDING");
        assert.deepEqual(requests.at(-1).body, { approvalId: 5 });
    });
});

describe("On this computer", () => {
    test("Windows: the saved credential is encrypted and readable again", { skip: process.platform !== "win32" }, async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), "nivibox-test-"));
        try {
            const store = createStore({ directory });
            assert.equal(await store.read("claude"), null);
            await store.write("claude", JSON.stringify({ token: TOKEN }));
            assert.ok(!(await readFile(path.join(directory, "claude.dpapi"), "utf8")).includes(TOKEN));
            assert.equal(JSON.parse(await store.read("claude")).token, TOKEN);
            await store.remove("claude");
            assert.equal(await store.read("claude"), null);
        } finally { await rm(directory, { recursive: true, force: true }); }
    });

    test("stdio: stdout carries only MCP messages", async () => {
        const entry = fileURLToPath(new URL("../src/index.mjs", import.meta.url));
        const child = spawn(process.execPath, [entry, "--provider", "antigravity"], { env: { ...process.env, NIVIBOX_API_URL: apiUrl, NIVIBOX_PAIRING_CODE: "" } });
        let out = "", err = "";
        child.stdout.on("data", (d) => { out += d; });
        child.stderr.on("data", (d) => { err += d; });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } })}\n`);
        for (let i = 0; i < 100 && !(out.includes("\n") && err.includes("ready")); i += 1) await new Promise((r) => setTimeout(r, 100));
        child.kill();
        const lines = out.trim().split("\n").map((line) => JSON.parse(line));
        assert.equal(lines[0].result.serverInfo.name, "nivibox");
        assert.match(err, /ready for antigravity/);
    });

    test("a code on the command line is refused", async () => {
        const entry = fileURLToPath(new URL("../src/index.mjs", import.meta.url));
        const child = spawn(process.execPath, [entry, "pair", CODE, "--provider", "claude"]);
        let err = "";
        child.stderr.on("data", (d) => { err += d; });
        assert.equal(await new Promise((r) => child.on("close", r)), 1);
        assert.match(err, /Do not put the pairing code in the command/);
        assert.ok(!err.includes(CODE));
    });
});
