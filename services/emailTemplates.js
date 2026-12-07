/**
 * Email bodies for notifications. Each builder returns { subject, html, text }.
 * Every user-supplied value (names, titles, comment text) is HTML-escaped and
 * collapsed to one line; chat message text is never put in an email.
 */
const { emailConfig } = require("../config/email");
const { cleanLine } = require("./aiClient");

const escapeHtml = (value) => String(value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Subject lines: one line, no control characters, at most 150 characters. */
const subjectLine = (value) => cleanLine(value, 150);

const link = (path) => `${emailConfig.appBaseUrl}${path}`;

const SETTINGS_NOTE = "You can turn off these emails in Nivibox under your profile's email notification setting.";

/**
 * Wraps paragraphs in a minimal HTML layout and builds the plain-text twin.
 * paragraphs: plain strings (escaped here). action: { label, path }.
 */
function layout({ subject, greetingName, paragraphs, quote, action, footer = SETTINGS_NOTE }) {
    const name = cleanLine(greetingName || "there", 100);
    const quoted = quote ? cleanLine(quote, 280) : "";
    const url = action ? link(action.path) : null;

    const html = [
        "<!DOCTYPE html><html><body style=\"font-family:Arial,Helvetica,sans-serif;color:#1f2937;line-height:1.5\">",
        `<p>Hi ${escapeHtml(name)},</p>`,
        ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
        quoted ? `<blockquote style="border-left:3px solid #d1d5db;margin:0;padding-left:12px;color:#4b5563">${escapeHtml(quoted)}</blockquote>` : "",
        url ? `<p><a href="${escapeHtml(url)}" style="color:#2563eb">${escapeHtml(action.label)}</a></p>` : "",
        `<p style="font-size:12px;color:#6b7280">${escapeHtml(footer)}</p>`,
        "</body></html>"
    ].join("");

    const text = [
        `Hi ${name},`,
        ...paragraphs,
        quoted ? `"${quoted}"` : "",
        url ? `${action.label}: ${url}` : "",
        footer
    ].filter(Boolean).join("\n\n");

    return { subject: subjectLine(subject), html, text };
}

function welcome({ name }) {
    return layout({
        subject: "Welcome to Nivibox",
        greetingName: name,
        paragraphs: ["Thanks for joining Nivibox. Share a post, find people to chat with and see what others are talking about."],
        action: { label: "Open Nivibox", path: "/" }
    });
}

function newComment({ recipientName, actorName, postTitle, postId, body }) {
    const title = cleanLine(postTitle, 80);
    return layout({
        subject: `${cleanLine(actorName, 60)} commented on your post "${title}"`,
        greetingName: recipientName,
        paragraphs: [`${cleanLine(actorName, 100)} commented on your post "${title}":`],
        quote: body,
        action: { label: "View the comment", path: `/posts/${postId}` }
    });
}

function newReply({ recipientName, actorName, postTitle, postId, body }) {
    const title = cleanLine(postTitle, 80);
    return layout({
        subject: `${cleanLine(actorName, 60)} replied to your comment`,
        greetingName: recipientName,
        paragraphs: [`${cleanLine(actorName, 100)} replied to your comment on "${title}":`],
        quote: body,
        action: { label: "View the reply", path: `/posts/${postId}` }
    });
}

function postLiked({ recipientName, actorName, postTitle, postId }) {
    const title = cleanLine(postTitle, 80);
    return layout({
        subject: `${cleanLine(actorName, 60)} liked your post "${title}"`,
        greetingName: recipientName,
        paragraphs: [`${cleanLine(actorName, 100)} liked your post "${title}".`],
        action: { label: "View the post", path: `/posts/${postId}` }
    });
}

function newMessage({ recipientName, actorName, chatId }) {
    return layout({
        subject: `New message from ${cleanLine(actorName, 60)}`,
        greetingName: recipientName,
        paragraphs: [`${cleanLine(actorName, 100)} sent you a message on Nivibox.`],
        action: { label: "Open the chat", path: `/chats/${chatId}` }
    });
}

function postShared({ recipientName, actorName, postTitle, chatId }) {
    const title = cleanLine(postTitle, 80);
    return layout({
        subject: `${cleanLine(actorName, 60)} shared a post with you`,
        greetingName: recipientName,
        paragraphs: [`${cleanLine(actorName, 100)} shared the post "${title}" with you.`],
        action: { label: "Open the chat", path: `/chats/${chatId}` }
    });
}

function postApproved({ recipientName, postTitle, postId }) {
    const title = cleanLine(postTitle, 80);
    return layout({
        subject: `Your post "${title}" was approved`,
        greetingName: recipientName,
        paragraphs: [`Good news: a moderator reviewed your post "${title}" and approved it. It is now published.`],
        action: { label: "View your post", path: `/posts/${postId}` }
    });
}

function postRejected({ recipientName, postTitle, postId, reason }) {
    const title = cleanLine(postTitle, 80);
    return layout({
        subject: `Your post "${title}" was not approved`,
        greetingName: recipientName,
        paragraphs: [
            `A moderator reviewed your post "${title}" and did not approve it, so it stays hidden from other users.`,
            "Reason given by the moderator:"
        ],
        quote: reason || "No reason was given.",
        action: { label: "View your post", path: `/posts/${postId}` }
    });
}

module.exports = { welcome, newComment, newReply, postLiked, newMessage, postShared, postApproved, postRejected, escapeHtml };
