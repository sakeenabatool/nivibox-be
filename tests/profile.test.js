const { describe, test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const { setup, errorCode, keysOf, AVATAR_DIR } = require("./helpers");

let ctx, A, B, C;

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("profile-a");
    B = await ctx.createUser("profile-b");
    C = await ctx.createUser("profile-c");
});
after(async () => { await ctx.teardown(); });

// Real, minimal 1x1 images.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.from("/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/yQALCAABAAEBAREA/8wABgAQEAX/2gAIAQEAAD8A0s8g/9k=", "base64");
const WEBP = Buffer.from("UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAwA0JaQAA3AA/vuUAAA=", "base64");
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const MAX = 2 * 1024 * 1024;

function form(buffer, { field = "photo", filename = "photo.png", type = "image/png", extra } = {}) {
    const fd = new FormData();
    fd.append(field, new Blob([buffer], { type }), filename);
    if (extra) for (const [k, v] of Object.entries(extra)) fd.append(k, v);
    return fd;
}
const upload = (user, fd, options = {}) => ctx.api("PUT", "/api/users/me/photo", { cookie: user.cookie, formData: fd, ...options });
const photoRow = async (userId) => (await ctx.db.query("SELECT storage_key, mime_type, size_bytes FROM user_profile_photos WHERE user_id = $1", [userId])).rows[0];
const fileFor = (url) => path.join(AVATAR_DIR, path.basename(url));
const me = async (user) => (await ctx.api("GET", `/api/users/${user.id}`, { cookie: user.cookie })).json.data.user;

describe("Profile photo", () => {
    let firstUrl;

    test("a new user has no photo: avatarUrl is null everywhere", async () => {
        assert.equal((await ctx.api("GET", "/api/auth/me", { cookie: A.cookie })).json.data.user.avatarUrl, null);
        assert.equal((await me(A)).avatarUrl, null);
        assert.equal(await photoRow(A.id), undefined);
    });

    test("upload a PNG: 200, file on disk, only reference + metadata in PostgreSQL", async () => {
        const res = await upload(A, form(PNG));
        assert.equal(res.status, 200, res.text);
        firstUrl = res.json.data.user.avatarUrl;
        assert.match(firstUrl, /^\/api\/uploads\/avatars\/[0-9a-f-]{36}\.png$/);

        const row = await photoRow(A.id);
        assert.deepEqual(row, { storage_key: path.basename(firstUrl), mime_type: "image/png", size_bytes: PNG.length });
        assert.ok(fs.readFileSync(fileFor(firstUrl)).equals(PNG), "stored bytes are the uploaded bytes");
        assert.notEqual(path.basename(firstUrl), "photo.png", "the uploaded file name is never used");
    });

    test("the photo is served to signed-in users with safe headers, and never without a session", async () => {
        for (const user of [A, B]) {
            const res = await fetch(ctx.baseUrl + firstUrl, { headers: { Cookie: user.cookie } });
            assert.equal(res.status, 200);
            assert.equal(res.headers.get("content-type"), "image/png");
            assert.equal(res.headers.get("x-content-type-options"), "nosniff");
            assert.equal(res.headers.get("content-security-policy"), "default-src 'none'");
            assert.ok(Buffer.from(await res.arrayBuffer()).equals(PNG));
        }
        const anon = await ctx.api("GET", firstUrl);
        assert.equal(anon.status, 401);
        assert.equal(errorCode(anon), "UNAUTHENTICATED");
    });

    test("the photo appears wherever the user appears: users, profile, posts, comments, chats, messages, blocks", async () => {
        const post = (await ctx.api("POST", "/api/posts", { cookie: A.cookie, body: { title: "Avatar post", body: "x" } })).json.data.post;
        assert.equal(post.author.avatarUrl, firstUrl);
        await ctx.api("POST", `/api/posts/${post.id}/comments`, { cookie: A.cookie, body: { body: "Avatar comment" } });

        const users = await ctx.api("GET", `/api/users?search=${encodeURIComponent(A.name)}`, { cookie: B.cookie });
        assert.equal(users.json.data[0].avatarUrl, firstUrl);
        assert.equal((await ctx.api("GET", `/api/users/${A.id}`, { cookie: B.cookie })).json.data.user.avatarUrl, firstUrl);
        assert.equal((await ctx.api("GET", `/api/posts/${post.id}`, { cookie: B.cookie })).json.data.post.author.avatarUrl, firstUrl);
        assert.equal((await ctx.api("GET", `/api/posts/${post.id}/comments`, { cookie: B.cookie })).json.data[0].author.avatarUrl, firstUrl);

        const chat = (await ctx.api("POST", "/api/chats", { cookie: B.cookie, body: { userId: A.id } })).json.data.chat;
        assert.equal(chat.otherParticipant.avatarUrl, firstUrl);
        const sent = await ctx.api("POST", `/api/chats/${chat.id}/messages`, { cookie: A.cookie, body: { body: "hi" } });
        assert.equal(sent.json.data.message.sender.avatarUrl, firstUrl);
        const msgs = await ctx.api("GET", `/api/chats/${chat.id}/messages`, { cookie: B.cookie });
        assert.equal(msgs.json.data[0].sender.avatarUrl, firstUrl);

        assert.equal((await ctx.api("POST", `/api/blocks/${A.id}`, { cookie: B.cookie })).json.data.block.user.avatarUrl, firstUrl);
        assert.equal((await ctx.api("GET", "/api/blocks", { cookie: B.cookie })).json.data[0].user.avatarUrl, firstUrl);
        await ctx.api("DELETE", `/api/blocks/${A.id}`, { cookie: B.cookie });

        // Users without a photo keep null.
        assert.equal(chat.otherParticipant.id, A.id);
        assert.equal((await ctx.api("GET", `/api/users/${B.id}`, { cookie: A.cookie })).json.data.user.avatarUrl, null);
    });

    test("replace with a JPEG: new URL, one row, the old file is deleted and no longer served", async () => {
        const res = await upload(A, form(JPEG, { filename: "me.jpg", type: "image/jpeg" }));
        assert.equal(res.status, 200, res.text);
        const newUrl = res.json.data.user.avatarUrl;
        assert.match(newUrl, /\.jpg$/);
        assert.notEqual(newUrl, firstUrl);

        assert.equal((await ctx.db.query("SELECT count(*)::int n FROM user_profile_photos WHERE user_id = $1", [A.id])).rows[0].n, 1);
        assert.equal((await photoRow(A.id)).mime_type, "image/jpeg");
        assert.equal(fs.existsSync(fileFor(firstUrl)), false, "old file deleted");
        assert.equal((await ctx.api("GET", firstUrl, { cookie: A.cookie })).status, 404);
        assert.equal((await fetch(ctx.baseUrl + newUrl, { headers: { Cookie: B.cookie } })).headers.get("content-type"), "image/jpeg");

        const webp = await upload(A, form(WEBP, { filename: "me.webp", type: "image/webp" }));
        assert.equal(webp.status, 200);
        assert.match(webp.json.data.user.avatarUrl, /\.webp$/);
        assert.equal(fs.existsSync(fileFor(newUrl)), false);
    });

    test("invalid uploads are rejected with a clear error and change nothing", async () => {
        const before = await photoRow(A.id);
        const filesBefore = fs.readdirSync(AVATAR_DIR).length;

        const cases = [
            ["text file disguised as PNG", form(Buffer.from("just some text, not an image"), { filename: "x.png" }), 400, "VALIDATION_ERROR", /JPEG, PNG or WebP/],
            ["GIF", form(GIF, { filename: "x.gif", type: "image/gif" }), 400, "VALIDATION_ERROR", /JPEG, PNG or WebP/],
            ["SVG (could carry script)", form(SVG, { filename: "x.svg", type: "image/svg+xml" }), 400, "VALIDATION_ERROR", /JPEG, PNG or WebP/],
            ["empty file", form(Buffer.alloc(0)), 400, "VALIDATION_ERROR", /JPEG, PNG or WebP/],
            ["over 2 MB", form(Buffer.concat([PNG, Buffer.alloc(MAX)])), 413, "PAYLOAD_TOO_LARGE", /2 MB/],
            ["wrong field name", form(PNG, { field: "avatar" }), 400, "VALIDATION_ERROR", /"photo"/],
            ["extra form field", form(PNG, { extra: { userId: String(B.id) } }), 400, "VALIDATION_ERROR", /"photo"/]
        ];
        for (const [label, fd, status, code, message] of cases) {
            const res = await upload(A, fd);
            assert.equal(res.status, status, `${label}: ${res.text}`);
            assert.equal(errorCode(res), code, label);
            assert.match(JSON.stringify(res.json.error), message, label);
        }

        const two = new FormData();
        two.append("photo", new Blob([PNG], { type: "image/png" }), "a.png");
        two.append("photo", new Blob([PNG], { type: "image/png" }), "b.png");
        assert.equal((await upload(A, two)).status, 400, "two files");

        const noFile = new FormData();
        assert.equal((await upload(A, noFile)).status, 400, "no file");
        const json = await ctx.api("PUT", "/api/users/me/photo", { cookie: A.cookie, body: { photo: "data:image/png;base64,xx" } });
        assert.equal(json.status, 400, "JSON instead of multipart");

        assert.deepEqual(await photoRow(A.id), before, "photo row unchanged");
        assert.equal(fs.readdirSync(AVATAR_DIR).length, filesBefore, "no stray files written");
    });

    test("exactly 2 MB is accepted (the limit is inclusive)", async () => {
        const res = await upload(C, form(Buffer.concat([PNG, Buffer.alloc(MAX - PNG.length)])));
        assert.equal(res.status, 200, res.text);
        assert.equal((await photoRow(C.id)).size_bytes, MAX);
    });

    test("only the account owner can upload: no session 401, foreign origin 403, no route for other users", async () => {
        const before = await photoRow(A.id);
        assert.equal((await ctx.api("PUT", "/api/users/me/photo", { formData: form(PNG) })).status, 401);
        const evil = await upload(A, form(PNG), { origin: "https://evil.example" });
        assert.equal(evil.status, 403);
        assert.equal(errorCode(evil), "FORBIDDEN_ORIGIN");
        const other = await ctx.api("PUT", `/api/users/${A.id}/photo`, { cookie: B.cookie, formData: form(PNG) });
        assert.equal(other.status, 404, "there is no endpoint to set another user's photo");

        // B uploading changes only B's photo.
        assert.equal((await upload(B, form(PNG))).status, 200);
        assert.deepEqual(await photoRow(A.id), before);
    });

    test("stored files cannot be escaped from the avatar folder", async () => {
        for (const url of ["/api/uploads/avatars/..%2f..%2fapp.js", "/api/uploads/avatars/%2e%2e/%2e%2e/.env", "/api/uploads/avatars/", "/api/uploads/avatars/.env"]) {
            const res = await ctx.api("GET", url, { cookie: A.cookie });
            assert.ok([400, 403, 404].includes(res.status), `${url} -> ${res.status}`);
            assert.doesNotMatch(res.text, /require\(|DB_PASSWORD/);
        }
    });
});

describe("Name change with a 144-hour cooldown", () => {
    const history = async (userId) => (await ctx.db.query("SELECT old_name, new_name, changed_at FROM user_name_changes WHERE user_id = $1 ORDER BY id", [userId])).rows;
    const rename = (user, name, options = {}) => ctx.api("PATCH", "/api/users/me", { cookie: user.cookie, body: { name }, ...options });

    test("the registration name is not a change: a new user may change immediately", async () => {
        const profile = await me(A);
        assert.equal(profile.nameChangeAvailableAt, null);
        assert.deepEqual(await history(A.id), []);
    });

    test("invalid attempts are rejected and do NOT start a cooldown", async () => {
        for (const [label, body, code] of [
            ["empty", { name: "" }, "VALIDATION_ERROR"],
            ["whitespace", { name: "   " }, "VALIDATION_ERROR"],
            ["too long", { name: "x".repeat(101) }, "VALIDATION_ERROR"],
            ["missing", {}, "VALIDATION_ERROR"],
            ["not a string", { name: 42 }, "VALIDATION_ERROR"],
            ["unchanged", { name: A.name }, "VALIDATION_ERROR"]
        ]) {
            const res = await ctx.api("PATCH", "/api/users/me", { cookie: A.cookie, body });
            assert.equal(res.status, 400, `${label}: ${res.text}`);
            assert.equal(errorCode(res), code, label);
        }
        assert.deepEqual(await history(A.id), []);
        assert.equal((await me(A)).nameChangeAvailableAt, null);
    });

    let nextAt;
    test("a valid change succeeds, is trimmed, recorded, and reports the next eligible time (+144 h)", async () => {
        const res = await rename(A, `  ${A.name} Renamed  `);
        assert.equal(res.status, 200, res.text);
        const user = res.json.data.user;
        assert.equal(user.name, `${A.name} Renamed`);

        const rows = await history(A.id);
        assert.equal(rows.length, 1);
        assert.deepEqual([rows[0].old_name, rows[0].new_name], [A.name, `${A.name} Renamed`]);
        nextAt = user.nameChangeAvailableAt;
        assert.equal(new Date(nextAt).getTime() - rows[0].changed_at.getTime(), 144 * 3600 * 1000);
        assert.equal((await me(A)).nameChangeAvailableAt, nextAt);
        A.name = user.name;

        // Everyone sees the new name; other users never see the cooldown field.
        const asB = (await ctx.api("GET", `/api/users/${A.id}`, { cookie: B.cookie })).json.data.user;
        assert.equal(asB.name, A.name);
        assert.ok(!("nameChangeAvailableAt" in asB));
        assert.equal((await ctx.api("GET", "/api/auth/me", { cookie: A.cookie })).json.data.user.name, A.name);
    });

    test("a second change inside the cooldown is refused (429) with the next eligible time", async () => {
        const res = await rename(A, "Too Soon");
        assert.equal(res.status, 429);
        assert.equal(errorCode(res), "NAME_CHANGE_COOLDOWN");
        assert.equal(res.json.error.details[0].field, "name");
        assert.equal(res.json.error.details[0].nextChangeAt, nextAt);
        assert.equal((await me(A)).name, A.name, "name unchanged");
    });

    test("failed attempts during the cooldown do not restart or extend it", async () => {
        await rename(A, "Again");
        await rename(A, "");
        await rename(A, A.name);
        assert.equal((await history(A.id)).length, 1, "no new history rows");
        assert.equal((await me(A)).nameChangeAvailableAt, nextAt, "same next eligible time");
    });

    test("boundary: 143 h 59 min after a change is still refused; 144 h is allowed", async () => {
        assert.equal((await rename(C, `${C.name} One`)).status, 200);
        C.name = `${C.name} One`;

        // Move ONLY this test user's own history row back in time.
        await ctx.db.query("UPDATE user_name_changes SET changed_at = now() - interval '143 hours 59 minutes' WHERE user_id = $1", [C.id]);
        const early = await rename(C, `${C.name} Two`);
        assert.equal(early.status, 429);
        assert.ok(new Date(early.json.error.details[0].nextChangeAt) > new Date(), "next time is in the future");

        await ctx.db.query("UPDATE user_name_changes SET changed_at = now() - interval '144 hours' WHERE user_id = $1", [C.id]);
        assert.equal((await me(C)).nameChangeAvailableAt, null, "UI is told a change is available");
        const ok = await rename(C, `${C.name} Two`);
        assert.equal(ok.status, 200, ok.text);
        assert.equal((await history(C.id)).length, 2);
        assert.ok(ok.json.data.user.nameChangeAvailableAt, "a new cooldown started");
    });

    test("simultaneous changes: exactly one succeeds", async () => {
        const D = await ctx.createUser("profile-d");
        const results = await Promise.all([1, 2, 3, 4, 5].map((i) => rename(D, `${D.name} v${i}`)));
        const statuses = results.map((r) => r.status).sort();
        assert.deepEqual(statuses, [200, 429, 429, 429, 429]);
        assert.equal((await history(D.id)).length, 1);
    });

    test("only your own name: identity from the session, no session 401, foreign origin 403", async () => {
        const bBefore = (await me(B)).name;
        const res = await ctx.api("PATCH", "/api/users/me", { cookie: B.cookie, body: { name: `${bBefore} X`, userId: A.id, id: A.id } });
        assert.equal(res.status, 200);
        assert.equal(res.json.data.user.id, B.id);
        assert.equal((await me(A)).name, A.name, "A unchanged");

        assert.equal((await ctx.api("PATCH", "/api/users/me", { body: { name: "Anon" } })).status, 401);
        const evil = await ctx.api("PATCH", "/api/users/me", { cookie: C.cookie, body: { name: "Evil" }, origin: "https://evil.example" });
        assert.equal(evil.status, 403);
        assert.equal((await ctx.api("PATCH", `/api/users/${A.id}`, { cookie: B.cookie, body: { name: "Hijack" } })).status, 404);
    });

    test("the own-profile shape includes the cooldown field; nothing private leaks", async () => {
        assert.deepEqual(keysOf(await me(A)), ["avatarUrl", "createdAt", "email", "id", "name", "nameChangeAvailableAt", "officialBadge", "postCount"]);
        assert.deepEqual(ctx.findLeaks(), []);
    });
});
