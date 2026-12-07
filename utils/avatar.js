const path = require("path");

/**
 * Profile photo storage.
 *
 * Files live on the local disk in AVATAR_DIR (default backend/uploads/avatars,
 * override with UPLOAD_DIR in .env). PostgreSQL stores only the reference
 * (user_profile_photos.storage_key) and metadata. app.js serves the folder at
 * AVATAR_ROUTE to signed-in users only.
 */
// A relative UPLOAD_DIR is resolved against the backend folder, not the
// directory the server happened to be started from.
const UPLOAD_ROOT = path.resolve(path.join(__dirname, ".."), process.env.UPLOAD_DIR || "uploads");
const AVATAR_DIR = path.join(UPLOAD_ROOT, "avatars");
const AVATAR_ROUTE = "/api/uploads/avatars";

const MAX_PHOTO_BYTES = 2 * 1024 * 1024; // 2 MB; matches chk_profile_photo_size

/**
 * SQL expression for a user's avatar URL: "/api/uploads/avatars/<key>", or
 * NULL when the user has no photo. `idColumn` is a fixed column reference
 * written in code (e.g. "u.id"), never request data.
 */
const avatarUrlSql = (idColumn) =>
    `(SELECT '${AVATAR_ROUTE}/' || ph.storage_key FROM user_profile_photos ph WHERE ph.user_id = ${idColumn})`;

// Fixed fragments for the two table aliases the services use for users.
const USER_AVATAR_URL = avatarUrlSql("u.id");
const OTHER_AVATAR_URL = avatarUrlSql("o.id");

module.exports = { AVATAR_DIR, AVATAR_ROUTE, MAX_PHOTO_BYTES, USER_AVATAR_URL, OTHER_AVATAR_URL };
