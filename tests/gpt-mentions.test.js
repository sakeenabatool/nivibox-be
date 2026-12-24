/**
 * Assignment 6: @GPT mentions in posts and comments.
 *
 * OpenAI (text model and moderation) is faked by helpers.setup(); the worker
 * runs in-process through worker.drain(), limited to jobs requested by this
 * file's users, so jobs of real accounts in a development database are never
 * touched.
 */
const { describe, test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { setup, errorCode, PASSWORD } = require("./helpers");
const { fake: fakeAi, rawText, refusal } = require("./fakeAi");
const { FLAGGED_PHRASES, LEAKY_KEY } = require("./fakeModeration");
const worker = require("../services/gptMentionWorker");
const mentions = require("../services/mentionService");
const { withTransaction } = require("../utils/transaction");

const FLAGGED = FLAGGED_PHRASES[0].phrase;

let ctx, A, B, C, ADMIN, GPT;
const users = [];

before(async () => {
    ctx = await setup();
    A = await ctx.createUser("gpt-a");
    B = await ctx.createUser("gpt-b");
    C = await ctx.createUser("gpt-c");
    ADMIN = await ctx.createUser("gpt-admin");
    users.push(A, B, C, ADMIN);
    await ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [ADMIN.id]);
    GPT = (await ctx.db.query("SELECT id, name, email, password_hash FROM users WHERE account_type = 'ai'")).rows[0];
});
after(async () => { await ctx.teardown(); });

beforeEach(() => {
    fakeAi.reset();
    fakeAi.respondWith(() => rawText("Try tomatoes, basil and marigolds."));
});

const drain = () => worker.drain({ requestedBy: users.map((u) => u.id) });
const gptMention = () => [{ userId: GPT.id }];

async function newPost(user, body, extra = {}) {
    const res = await ctx.api("POST", "/api/posts", { cookie: user.cookie, body: { title: "Garden", body, ...extra } });
    return res;
}

async function comment(user, postId, body, extra = {}) {
    return ctx.api("POST", `/api/posts/${postId}/comments`, { cookie: user.cookie, body: { body, ...extra } });
}

async function reply(user, parentId, body, extra = {}) {
    return ctx.api("POST", `/api/comments/${parentId}/replies`, { cookie: user.cookie, body: { body, ...extra } });
}

const jobsOf = async (column, id) =>
    (await ctx.db.query(`SELECT * FROM ai_mention_jobs WHERE ${column === "post" ? "post_id" : "comment_id"} = $1 ORDER BY id`, [id])).rows;

const gptReplies = async (postId) =>
    (await ctx.db.query(
        "SELECT id, parent_comment_id, moderation_status, body FROM comments WHERE post_id = $1 AND user_id = $2 ORDER BY id",
        [postId, GPT.id]
    )).rows;

describe("1. The GPT account", () => {
    test("exactly one AI account exists, with no password and no admin role", async () => {
        const { rows } = await ctx.db.query("SELECT count(*)::int AS n FROM users WHERE account_type = 'ai'");
        assert.equal(rows[0].n, 1);
        assert.equal(GPT.name, "GPT");
        assert.equal(GPT.password_hash, null);
        await assert.rejects(ctx.db.query("UPDATE users SET role = 'admin' WHERE id = $1", [GPT.id]), { code: "23514" });
        await assert.rejects(ctx.db.query("UPDATE users SET password_hash = 'x' WHERE id = $1", [GPT.id]), { code: "23514" });
    });

    test("GPT cannot log in or hold a session", async () => {
        const res = await ctx.api("POST", "/api/auth/login", { body: { email: GPT.email, password: PASSWORD } });
        assert.equal(res.status, 401);
        await assert.rejects(ctx.db.query(
            "INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')",
            [GPT.id, "f".repeat(64)]
        ), { code: "23514" });
    });

    test("registration cannot create or take over the AI account", async () => {
        const res = await ctx.api("POST", "/api/auth/register", {
            body: { name: "GPT", email: GPT.email, password: PASSWORD, accountType: "ai", account_type: "ai" }
        });
        assert.equal(res.status, 409);
    });

    test("GPT is not listed as a person and cannot be chatted with; its profile is marked as AI", async () => {
        const list = await ctx.api("GET", "/api/users?search=GPT&limit=100", { cookie: A.cookie });
        assert.ok(!list.json.data.some((u) => u.id === GPT.id));

        const chat = await ctx.api("POST", "/api/chats", { cookie: A.cookie, body: { userId: GPT.id } });
        assert.equal(chat.status, 403);
        assert.equal(errorCode(chat), "AI_ACCOUNT");

        const profile = await ctx.api("GET", `/api/users/${GPT.id}`, { cookie: A.cookie });
        assert.equal(profile.json.data.user.isAi, true);
        const human = await ctx.api("GET", `/api/users/${B.id}`, { cookie: A.cookie });
        assert.equal(human.json.data.user.isAi, false);
    });

    test("GET /api/mentionables offers GPT with type ai", async () => {
        const res = await ctx.api("GET", "/api/mentionables?query=g", { cookie: A.cookie });
        assert.equal(res.status, 200);
        assert.deepEqual(res.json.data, [{ id: GPT.id, name: "GPT", type: "ai" }]);
        assert.deepEqual((await ctx.api("GET", "/api/mentionables?query=zz", { cookie: A.cookie })).json.data, []);
        assert.equal((await ctx.api("GET", "/api/mentionables")).status, 401);
    });
});

describe("2. Post and comment mentions", () => {
    test("a selected @GPT in a published post creates exactly one top-level GPT comment", async () => {
        const res = await newPost(A, "Any ideas for this garden? @GPT", { mentions: gptMention() });
        assert.equal(res.status, 201);
        const post = res.json.data.post;
        assert.deepEqual(post.mentions, [{ userId: GPT.id, name: "GPT", type: "ai" }]);

        const [job] = await jobsOf("post", post.id);
        assert.equal(job.status, "queued");
        assert.equal(job.source_version, 1);
        assert.equal(job.requested_by, A.id);

        await drain();
        await drain();   // nothing left: still one answer

        const replies = await gptReplies(post.id);
        assert.equal(replies.length, 1);
        assert.equal(replies[0].parent_comment_id, null);
        assert.equal(replies[0].moderation_status, "published");
        assert.equal(replies[0].body, "Try tomatoes, basil and marigolds.");

        const after = (await jobsOf("post", post.id))[0];
        assert.equal(after.status, "completed");
        assert.equal(after.response_comment_id, replies[0].id);

        // The model got the fixed instructions and only this post, fenced as data.
        assert.equal(fakeAi.calls.length, 1);
        const { params } = fakeAi.calls[0];
        assert.equal(params.instructions, worker.INSTRUCTIONS);
        assert.match(params.input, /<<<Any ideas for this garden\? @GPT>>>/);
        assert.ok(!params.input.includes(A.email) && !params.input.includes(A.name));
        assert.equal(params.store, false);

        // Everyone sees it with aiGenerated; the job API reports it.
        const list = await ctx.api("GET", `/api/posts/${post.id}/comments`, { cookie: B.cookie });
        const gpt = list.json.data.find((c) => c.id === replies[0].id);
        assert.equal(gpt.aiGenerated, true);
        assert.equal(gpt.author.id, GPT.id);

        const jobs = await ctx.api("GET", `/api/ai-mention-jobs?postId=${post.id}`, { cookie: B.cookie });
        assert.equal(jobs.status, 200);
        assert.deepEqual(
            jobs.json.data.jobs.map((j) => [j.sourceType, j.sourceId, j.status, j.responseCommentId, j.canRetry]),
            [["post", post.id, "completed", replies[0].id, false]]
        );
    });

    test("a selected @GPT in a comment creates one reply to it, also when that comment is a reply", async () => {
        const post = (await newPost(A, "Spring plans")).json.data.post;

        const top = (await comment(B, post.id, "What would you plant? @GPT", { mentions: gptMention() })).json.data.comment;
        assert.deepEqual(top.mentions, [{ userId: GPT.id, name: "GPT", type: "ai" }]);
        const nested = (await reply(C, top.id, "And in the shade? @GPT", { mentions: gptMention() })).json.data.comment;

        await drain();

        const replies = await gptReplies(post.id);
        assert.deepEqual(replies.map((r) => r.parent_comment_id).sort(), [top.id, nested.id].sort());
        assert.equal((await jobsOf("comment", top.id))[0].status, "completed");
        assert.equal((await jobsOf("comment", nested.id))[0].status, "completed");

        // The nested reply's context: post excerpt, direct parent, the comment itself.
        const nestedCall = fakeAi.calls.find((c) => c.params.input.includes("And in the shade?"));
        assert.match(nestedCall.params.input, /The post it is under \(excerpt\): <<<Garden\nSpring plans>>>/);
        assert.match(nestedCall.params.input, /The comment it replies to \(excerpt\): <<<What would you plant\? @GPT>>>/);
    });

    test("typing @GPT without selecting the suggestion does nothing", async () => {
        const post = (await newPost(A, "Plain text @GPT")).json.data.post;
        const c = (await comment(B, post.id, "Also plain @GPT")).json.data.comment;
        assert.deepEqual(post.mentions, []);
        assert.deepEqual(await jobsOf("post", post.id), []);
        assert.deepEqual(await jobsOf("comment", c.id), []);
        await drain();
        assert.equal(fakeAi.calls.length, 0);
    });

    test("invalid mention metadata is rejected", async () => {
        const noToken = await newPost(A, "No token here", { mentions: gptMention() });
        assert.equal(noToken.status, 400);
        assert.equal(noToken.json.error.details[0].field, "mentions");

        const human = await newPost(A, "Hi @GPT", { mentions: [{ userId: B.id }] });
        assert.equal(human.status, 400);

        for (const bad of ["GPT", [GPT.id], [{ userId: "1" }], new Array(6).fill({ userId: GPT.id })]) {
            assert.equal((await newPost(A, "Hi @GPT", { mentions: bad })).status, 400, JSON.stringify(bad));
        }
        assert.equal((await comment(B, 1, "x", { mentions: [{ userId: -1 }] })).status, 400);
    });

    test("editing without newly adding GPT does not create another answer; re-adding it does", async () => {
        const post = (await newPost(A, "Ideas? @GPT", { mentions: gptMention() })).json.data.post;
        await drain();

        const edit = (body, m) => ctx.api("PUT", `/api/posts/${post.id}`, { cookie: A.cookie, body: { title: "Garden", body, mentions: m } });

        assert.equal((await edit("Ideas please? @GPT", gptMention())).status, 200);   // text edit, mention kept
        await drain();
        assert.equal((await jobsOf("post", post.id)).length, 1);

        assert.equal((await edit("Ideas please?", [])).status, 200);                 // mention removed
        assert.equal((await edit("Ideas please, again? @GPT", gptMention())).status, 200);   // newly added
        await drain();

        const jobs = await jobsOf("post", post.id);
        assert.deepEqual(jobs.map((j) => [j.source_version, j.status]), [[1, "completed"], [4, "completed"]]);
        assert.equal((await gptReplies(post.id)).length, 2);
        const { rows } = await ctx.db.query("SELECT content_version FROM posts WHERE id = $1", [post.id]);
        assert.equal(rows[0].content_version, 4);
    });

    test("comment edits follow the same rule", async () => {
        const post = (await newPost(A, "Comment edits")).json.data.post;
        const c = (await comment(B, post.id, "Question @GPT", { mentions: gptMention() })).json.data.comment;
        await drain();
        const res = await ctx.api("PUT", `/api/comments/${c.id}`, { cookie: B.cookie, body: { body: "Better question @GPT", mentions: gptMention() } });
        assert.equal(res.status, 200);
        await drain();
        assert.equal((await jobsOf("comment", c.id)).length, 1);
    });

    test("GPT's own replies never trigger GPT", async () => {
        fakeAi.respondWith(() => rawText("Ask @GPT again!"));
        const post = (await newPost(A, "Loop? @GPT", { mentions: gptMention() })).json.data.post;
        await drain();
        const [gpt] = await gptReplies(post.id);
        assert.deepEqual(await jobsOf("comment", gpt.id), []);
        await withTransaction(async (client) => {
            assert.equal(await mentions.enqueueIfDue(client, "comment", gpt.id), null);
        });
    });
});

describe("3. Duplicates and races", () => {
    test("two workers draining at once still produce one reply", async () => {
        const post = (await newPost(A, "Race @GPT", { mentions: gptMention() })).json.data.post;
        await Promise.all([drain(), drain(), drain()]);
        assert.equal((await gptReplies(post.id)).length, 1);
        assert.equal(fakeAi.calls.length, 1);
    });

    test("one job per source version, whatever retries happen", async () => {
        const post = (await newPost(A, "Once @GPT", { mentions: gptMention() })).json.data.post;
        await withTransaction(async (client) => {
            assert.equal(await mentions.enqueueIfDue(client, "post", post.id), null);   // already queued
        });
        await assert.rejects(ctx.db.query(
            "INSERT INTO ai_mention_jobs (post_id, source_version, requested_by) VALUES ($1, 1, $2)", [post.id, A.id]
        ), { code: "23505" });
        await assert.rejects(ctx.db.query(
            "INSERT INTO ai_mention_jobs (post_id, comment_id, source_version, requested_by) VALUES ($1, NULL, 2, $2), (NULL, NULL, 1, $2)",
            [post.id, A.id]
        ), { code: "23514" });
        await drain();
    });

    test("two simultaneous edits that add GPT yield one job", async () => {
        const post = (await newPost(A, "Simultaneous")).json.data.post;
        const body = { title: "Garden", body: "Simultaneous @GPT", mentions: gptMention() };
        const [r1, r2] = await Promise.all([
            ctx.api("PUT", `/api/posts/${post.id}`, { cookie: A.cookie, body }),
            ctx.api("PUT", `/api/posts/${post.id}`, { cookie: A.cookie, body })
        ]);
        assert.ok([r1.status, r2.status].every((s) => s === 200 || s === 409), `${r1.status} ${r2.status}`);
        await drain();
        assert.equal((await jobsOf("post", post.id)).length, 1);
        assert.equal((await gptReplies(post.id)).length, 1);
    });
});

describe("4. Cancellation before generation", () => {
    test("a deleted source gets no answer", async () => {
        const post = (await newPost(A, "Delete me @GPT", { mentions: gptMention() })).json.data.post;
        await ctx.api("DELETE", `/api/posts/${post.id}`, { cookie: A.cookie });
        await drain();
        assert.equal(fakeAi.calls.length, 0);
        assert.deepEqual(await jobsOf("post", post.id), []);
    });

    test("a source edited after queueing is cancelled (its new version decides)", async () => {
        const post = (await newPost(A, "Edit race @GPT", { mentions: gptMention() })).json.data.post;
        await ctx.db.query("UPDATE posts SET content_version = content_version + 1 WHERE id = $1", [post.id]);
        await drain();
        const [job] = await jobsOf("post", post.id);
        assert.equal(job.status, "cancelled");
        assert.match(job.last_error, /edited/);
        assert.equal(fakeAi.calls.length, 0);
        assert.deepEqual(await gptReplies(post.id), []);
    });

    test("a block made before generation cancels the job", async () => {
        const post = (await newPost(A, "Blocks")).json.data.post;
        const c = (await comment(C, post.id, "Help @GPT", { mentions: gptMention() })).json.data.comment;
        assert.equal((await ctx.api("POST", `/api/blocks/${C.id}`, { cookie: A.cookie })).status, 201);
        try {
            await drain();
            assert.equal((await jobsOf("comment", c.id))[0].status, "cancelled");
            assert.equal(fakeAi.calls.length, 0);
        } finally {
            await ctx.api("DELETE", `/api/blocks/${C.id}`, { cookie: A.cookie });
        }
    });

    test("a source hidden while GPT was answering gets no reply", async () => {
        const post = (await newPost(A, "Hidden mid-call @GPT", { mentions: gptMention() })).json.data.post;
        fakeAi.respondWith(async () => {
            await ctx.db.query("UPDATE posts SET moderation_status = 'pending_review' WHERE id = $1", [post.id]);
            return rawText("Too late");
        });
        await drain();
        assert.equal((await jobsOf("post", post.id))[0].status, "cancelled");
        assert.deepEqual(await gptReplies(post.id), []);
    });
});

describe("5. Moderation", () => {
    test("flagged content waits for admin approval before GPT is asked", async () => {
        const res = await newPost(B, `${FLAGGED} @GPT`, { mentions: gptMention() });
        const post = res.json.data.post;
        assert.equal(post.moderationStatus, "pending_review");
        assert.deepEqual(await jobsOf("post", post.id), []);

        const decided = await ctx.api("POST", `/api/admin/moderation/post/${post.id}/decision`,
            { cookie: ADMIN.cookie, body: { decision: "approved" } });
        assert.equal(decided.status, 200);
        assert.equal((await jobsOf("post", post.id))[0].status, "queued");
        await drain();
        assert.equal((await gptReplies(post.id)).length, 1);
    });

    test("flagged GPT output goes to the admin review queue instead of being published", async () => {
        fakeAi.respondWith(() => rawText(FLAGGED));
        const post = (await newPost(A, "Say something rude @GPT", { mentions: gptMention() })).json.data.post;
        await drain();

        const [gpt] = await gptReplies(post.id);
        assert.equal(gpt.moderation_status, "pending_review");
        assert.equal((await jobsOf("post", post.id))[0].status, "completed");

        const others = await ctx.api("GET", `/api/posts/${post.id}/comments`, { cookie: B.cookie });
        assert.ok(!others.json.data.some((c) => c.id === gpt.id));

        const queue = await ctx.api("GET", "/api/admin/moderation/queue?type=comment&limit=100", { cookie: ADMIN.cookie });
        assert.ok(queue.json.data.some((item) => item.id === gpt.id && item.author.id === GPT.id));
    });
});

describe("6. Private posts", () => {
    test("GPT cannot be mentioned in a private post without the owner's opt-in", async () => {
        const res = await newPost(A, "Secret @GPT", { visibility: "private", mentions: gptMention() });
        assert.equal(res.status, 400);
        assert.equal(res.json.error.details[0].field, "gptConsent");
        assert.equal(fakeAi.calls.length, 0);
    });

    test("with the opt-in it works, and withdrawing it before generation cancels the job", async () => {
        const res = await newPost(A, "Private idea @GPT", { visibility: "private", gptConsent: true, mentions: gptMention() });
        assert.equal(res.status, 201);
        assert.equal(res.json.data.post.gptConsent, true);
        const post = res.json.data.post;

        await ctx.db.query("UPDATE posts SET gpt_consent = false WHERE id = $1", [post.id]);
        await drain();
        assert.equal((await jobsOf("post", post.id))[0].status, "cancelled");
        assert.equal(fakeAi.calls.length, 0);

        // The owner's own comment on the private post follows the post's opt-in.
        const c = await comment(A, post.id, "Me again @GPT", { mentions: gptMention() });
        assert.equal(c.status, 400);
        assert.equal(c.json.error.details[0].field, "gptConsent");
    });
});

describe("7. Failures and retries", () => {
    test("API errors retry with backoff, then fail visibly with a safe message and no reply", async () => {
        fakeAi.failWith("server");   // its provider message quotes a key
        const post = (await newPost(A, "Fail @GPT", { mentions: gptMention() })).json.data.post;

        for (let i = 0; i < 3; i += 1) {
            await ctx.db.query("UPDATE ai_mention_jobs SET next_attempt_at = now() WHERE post_id = $1", [post.id]);
            await drain();
        }

        const [job] = await jobsOf("post", post.id);
        assert.equal(job.status, "failed");
        assert.equal(job.attempts, 3);
        assert.ok(!job.last_error.includes(LEAKY_KEY));
        assert.match(job.last_error, /You can try again/);
        assert.deepEqual(await gptReplies(post.id), []);

        const mine = await ctx.api("GET", `/api/ai-mention-jobs/${job.id}`, { cookie: A.cookie });
        assert.equal(mine.json.data.job.status, "failed");
        assert.equal(mine.json.data.job.canRetry, true);
        assert.equal((await ctx.api("GET", `/api/ai-mention-jobs/${job.id}`, { cookie: B.cookie })).status, 404);
        assert.equal((await ctx.api("POST", `/api/ai-mention-jobs/${job.id}/retry`, { cookie: B.cookie })).status, 404);

        fakeAi.reset();
        fakeAi.respondWith(() => rawText("Here you go."));
        const retried = await ctx.api("POST", `/api/ai-mention-jobs/${job.id}/retry`, { cookie: A.cookie });
        assert.equal(retried.status, 200);
        assert.equal(retried.json.data.job.status, "queued");
        assert.equal((await ctx.api("POST", `/api/ai-mention-jobs/${job.id}/retry`, { cookie: A.cookie })).status, 409);

        await drain();
        assert.equal((await gptReplies(post.id)).length, 1);
    });

    test("an empty answer is retried and never saved; a refusal fails without a reply", async () => {
        fakeAi.respondWith(() => rawText("   "));
        const empty = (await newPost(A, "Empty @GPT", { mentions: gptMention() })).json.data.post;
        await drain();
        assert.equal((await jobsOf("post", empty.id))[0].status, "queued");
        assert.deepEqual(await gptReplies(empty.id), []);
        await ctx.db.query("UPDATE ai_mention_jobs SET status = 'cancelled' WHERE post_id = $1", [empty.id]);

        fakeAi.respondWith(() => refusal());
        const refused = (await newPost(A, "Refuse @GPT", { mentions: gptMention() })).json.data.post;
        await drain();
        assert.equal((await jobsOf("post", refused.id))[0].status, "failed");
        assert.deepEqual(await gptReplies(refused.id), []);
    });
});
