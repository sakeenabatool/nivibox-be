const crypto = require("crypto");

/**
 * Fingerprint of everything an edit can overwrite, from the author's view of a
 * post (postService.getPost). An agent sends back the revision it read; if the
 * post has changed since, the edit is refused instead of overwriting newer text.
 * (posts.content_version alone is not enough: it ignores whitespace, category
 * and visibility changes.)
 */
function postRevision(post) {
    const state = [
        post.id, post.title, post.body, post.category, post.visibility, post.gptConsent,
        post.mentions.map((m) => m.userId).sort((a, b) => a - b)
    ];
    return crypto.createHash("sha256").update(JSON.stringify(state), "utf8").digest("hex").slice(0, 32);
}

module.exports = { postRevision };
