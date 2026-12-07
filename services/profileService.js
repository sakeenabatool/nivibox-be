const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const ApiError = require("../utils/ApiError");
const { withUser } = require("../utils/transaction");
const { AVATAR_DIR } = require("../utils/avatar");
const { NAME_CHANGE_COOLDOWN_HOURS } = require("../utils/nameChange");
const userService = require("./userService");

/**
 * Changes the caller's display name, enforcing the 144-hour cooldown.
 *
 * - The user row is locked (FOR UPDATE), so two simultaneous requests are
 *   serialised: the second one sees the first one's change and is refused.
 * - Only a SUCCESSFUL change inserts into user_name_changes. Invalid names
 *   (rejected earlier by validation), an unchanged name, or a request during
 *   the cooldown write nothing, so they can never restart the cooldown.
 * - The registration name is not a change: new users have no history rows
 *   and may change their name immediately.
 */
async function changeName(userId, newName) {
    return withUser(userId, async (client) => {
        const current = await client.query("SELECT name FROM users WHERE id = $1 FOR UPDATE", [userId]);

        if (current.rowCount === 0) {
            throw ApiError.notFound("USER_NOT_FOUND", "User not found");
        }

        const cooldown = await client.query(
            `SELECT max(changed_at) + interval '${NAME_CHANGE_COOLDOWN_HOURS} hours' AS "nextChangeAt",
                    max(changed_at) + interval '${NAME_CHANGE_COOLDOWN_HOURS} hours' > now() AS "active"
             FROM user_name_changes
             WHERE user_id = $1`,
            [userId]
        );

        const { nextChangeAt, active } = cooldown.rows[0];

        if (active) {
            const when = nextChangeAt.toISOString();
            throw new ApiError(
                429,
                "NAME_CHANGE_COOLDOWN",
                `You can change your name again after ${when}`,
                [{ field: "name", message: `You can change your name again after ${when}`, nextChangeAt: when }]
            );
        }

        if (current.rows[0].name === newName) {
            throw ApiError.validation([{ field: "name", message: "The new name must be different from your current name" }]);
        }

        await client.query("UPDATE users SET name = $2 WHERE id = $1", [userId, newName]);
        await client.query(
            "INSERT INTO user_name_changes (user_id, old_name, new_name) VALUES ($1, $2, $3)",
            [userId, current.rows[0].name, newName]
        );

        return userService.getUserProfile(userId, userId, client);
    });
}

/**
 * Identifies an image from its first bytes (the "magic number"). The file
 * name and the browser-reported MIME type are never trusted.
 */
function detectImageType(buffer) {
    if (!buffer || buffer.length < 12) return null;

    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
        return { mimeType: "image/jpeg", ext: "jpg" };
    }
    if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return { mimeType: "image/png", ext: "png" };
    }
    if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
        return { mimeType: "image/webp", ext: "webp" };
    }
    return null;
}

/** Deletes a stored avatar file; a failure is logged, never shown to the user. */
async function removeAvatarFile(storageKey) {
    try {
        await fs.rm(path.join(AVATAR_DIR, path.basename(storageKey)), { force: true });
    } catch (err) {
        console.error(`Could not delete old avatar ${storageKey}:`, err.message);
    }
}

/**
 * Stores (or replaces) the caller's profile photo.
 * 1. The file is written under a new random name (never the uploaded name).
 * 2. One transaction upserts the reference/metadata row.
 * 3. Only after the commit is the previous file deleted. If the database
 *    step fails, the new file is removed again, so disk and DB stay in sync.
 */
async function setProfilePhoto(userId, buffer) {
    const type = detectImageType(buffer);

    if (!type) {
        throw ApiError.validation([{ field: "photo", message: "The photo must be a JPEG, PNG or WebP image" }]);
    }

    const storageKey = `${crypto.randomUUID()}.${type.ext}`;
    const filePath = path.join(AVATAR_DIR, storageKey);

    await fs.mkdir(AVATAR_DIR, { recursive: true });
    await fs.writeFile(filePath, buffer, { flag: "wx" });

    let previousKey = null;
    let profile;

    try {
        profile = await withUser(userId, async (client) => {
            // Serialise concurrent uploads by the same user.
            await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [userId]);

            const previous = await client.query("SELECT storage_key FROM user_profile_photos WHERE user_id = $1", [userId]);
            previousKey = previous.rows[0] ? previous.rows[0].storage_key : null;

            await client.query(
                `INSERT INTO user_profile_photos (user_id, storage_key, mime_type, size_bytes)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (user_id) DO UPDATE
                 SET storage_key = EXCLUDED.storage_key,
                     mime_type   = EXCLUDED.mime_type,
                     size_bytes  = EXCLUDED.size_bytes,
                     uploaded_at = now()`,
                [userId, storageKey, type.mimeType, buffer.length]
            );

            return userService.getUserProfile(userId, userId, client);
        });
    } catch (err) {
        await removeAvatarFile(storageKey);
        throw err;
    }

    if (previousKey) {
        await removeAvatarFile(previousKey);
    }

    return profile;
}

module.exports = { changeName, setProfilePhoto, detectImageType };
