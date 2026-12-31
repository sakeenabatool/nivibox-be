/**
 * What a connected agent may do (Assignment 10). A thin layer over the SAME
 * post and comment services the website uses, so moderation, private posts,
 * blocks, audit rows, GPT mentions and dashboard invalidation all apply.
 * There is no post or comment SQL here.
 *
 * Every write passes a guard that re-checks the connection inside the write
 * transaction (integrationService.lockLiveConnection).
 */
const ApiError = require("../utils/ApiError");
const { postRevision } = require("../utils/postRevision");
const postService = require("./postService");
const commentService = require("./commentService");
const userService = require("./userService");
const mentionService = require("./mentionService");
const integrations = require("./integrationService");

const EDITABLE = ["title", "body", "category", "visibility"];

function moderationNote(status, noun) {
    if (status === "published") return `The ${noun} is published.`;
    if (status === "rejected") return `The ${noun} was rejected by an admin and is hidden from other users.`;
    return `The ${noun} is saved but waiting for review. Other users cannot see it yet.`;
}

/** Small list item: no full body, no counts. moderationStatus and visibility only on the caller's own posts. */
function summarize(post, origin) {
    return {
        id: post.id,
        title: post.title,
        excerpt: integrations.excerpt(post.body),
        author: { id: post.author.id, name: post.author.name },
        category: post.category,
        createdAt: post.createdAt,
        visibility: post.visibility,
        moderationStatus: post.moderationStatus,
        url: `${origin}/posts/${post.id}`
    };
}

/** The caller's own post; 404 when hidden or missing, 403 when it is someone else's. */
async function loadOwn(userId, postId, action, db) {
    const post = await postService.getPost(userId, postId, db);
    if (post.author.id !== userId) throw ApiError.forbidden(`You can only ${action} your own posts`);
    return post;
}

async function myPosts(user, limit, origin) {
    const { posts, total } = await postService.listPostsByUser(user.id, user.id, { limit, offset: 0 });
    return { posts: posts.map((p) => summarize(p, origin)), total };
}

/** One own post in full, with the revision an edit must send back. */
async function myPost(user, postId, origin) {
    const post = await loadOwn(user.id, postId, "edit");
    return { ...summarize(post, origin), body: post.body, revision: postRevision(post) };
}

async function userPosts(user, userId, limit, origin) {
    const { posts, total } = await postService.listPostsByUser(user.id, userId, { limit, offset: 0 });
    return { posts: posts.map((p) => summarize(p, origin)), total };
}

async function findUsers(user, search, limit) {
    const { users, total } = await userService.listUsers(user.id, { search, limit, offset: 0 });
    return { users: users.map(({ id, name }) => ({ id, name })), total };
}

/** Private unless the request says otherwise: an agent never publishes by accident. */
async function createPost(user, connection, { title, body, category, visibility = "private" }, origin) {
    const { post } = await postService.createPost(user, { title, body, category, visibility }, {
        guard: (client) => integrations.lockLiveConnection(client, connection)
    });
    return { post: summarize(post, origin), message: moderationNote(post.moderationStatus, "post") };
}

async function commentOnPost(user, connection, postId, body, origin) {
    const target = await postService.getPost(user.id, postId);   // 404 when private, blocked or missing
    const { comment } = await commentService.createTopLevelComment(user, postId, { body }, {
        guard: (client) => integrations.lockLiveConnection(client, connection)
    });
    return {
        comment: { id: comment.id, body: comment.body, moderationStatus: comment.moderationStatus },
        post: { id: target.id, title: target.title, author: { id: target.author.id, name: target.author.name }, url: `${origin}/posts/${target.id}` },
        message: moderationNote(comment.moderationStatus, "comment")
    };
}

const stalePost = () => ApiError.conflict("STALE_POST", "The post changed after it was read. Load it again and review the change before saving.");

/**
 * Changes only the fields that were sent; the rest (including the GPT consent
 * and a SELECTED @GPT mention) keeps its saved value. updatePost replaces the
 * whole post, so the current values are filled in here.
 * A selected mention is dropped only when the new body no longer contains
 * @GPT. A hand-typed @GPT never becomes a mention.
 * `revision` must match the post both now and, locked, at the moment of saving.
 */
async function editPost(user, connection, postId, { revision, ...changes }, origin) {
    const current = await loadOwn(user.id, postId, "edit");
    if (postRevision(current) !== revision) throw stalePost();

    const sent = EDITABLE.filter((field) => changes[field] !== undefined);
    if (sent.length === 0) {
        throw ApiError.validation([{ field: "title", message: "Send at least one of title, body, category or visibility" }]);
    }

    const next = Object.fromEntries(EDITABLE.map((field) => [field, changes[field] ?? current[field]]));
    const mentions = mentionService.hasGptToken(next.body) ? current.mentions.map(({ userId }) => ({ userId })) : [];

    const { post } = await postService.updatePost(user.id, postId, { ...next, mentions, gptConsent: current.gptConsent }, {
        guard: async (client) => {
            await integrations.lockLiveConnection(client, connection);
            if (postRevision(await loadOwn(user.id, postId, "edit", client)) !== revision) throw stalePost();
        }
    });
    return { post: summarize(post, origin), changed: sent, message: moderationNote(post.moderationStatus, "post") };
}

/** Asks for a deletion. Nothing is deleted: the user must approve it on the returned Nivibox page. */
async function requestDelete(user, connection, postId, origin) {
    const post = await loadOwn(user.id, postId, "delete");
    const { approvalId, expiresAt } = await integrations.createDeleteApproval(connection, postId);
    return {
        approvalId,
        expiresAt,
        confirmUrl: `${origin}/integrations/delete-approvals/${approvalId}`,
        post: summarize(post, origin),
        message: "Nothing has been deleted. The user must open confirmUrl in the browser where they are logged in to Nivibox and approve it."
    };
}

async function deletePost(user, connection, postId, { approvalId }) {
    return postService.deletePost(user.id, postId, {
        guard: async (client) => {
            await integrations.lockLiveConnection(client, connection);
            await integrations.consumeDeleteApproval(client, connection, postId, approvalId);
        }
    });
}

module.exports = { myPosts, myPost, userPosts, findUsers, createPost, commentOnPost, editPost, requestDelete, deletePost };
