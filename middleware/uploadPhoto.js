const multer = require("multer");

const ApiError = require("../utils/ApiError");
const { MAX_PHOTO_BYTES } = require("../utils/avatar");

// The file is kept in memory (at most 2 MB) so its content can be checked
// before anything is written to disk.
const parse = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PHOTO_BYTES, files: 1, fields: 0, parts: 1, headerPairs: 20 }
}).single("photo");

const ONE_FILE = 'Send exactly one file, in a form field named "photo"';

/**
 * Parses a multipart/form-data upload with a single file field "photo" into
 * req.file. Upload problems become the API's normal JSON errors.
 */
function uploadPhoto(req, res, next) {
    if (!req.is("multipart/form-data")) {
        return next(ApiError.validation([{ field: "photo", message: `${ONE_FILE} (multipart/form-data)` }]));
    }

    parse(req, res, (err) => {
        if (!err) {
            if (!req.file) return next(ApiError.validation([{ field: "photo", message: "Choose a photo to upload" }]));
            return next();
        }

        if (err instanceof multer.MulterError) {
            if (err.code === "LIMIT_FILE_SIZE") {
                return next(new ApiError(413, "PAYLOAD_TOO_LARGE", "The photo must be 2 MB or smaller"));
            }
            return next(ApiError.validation([{ field: "photo", message: ONE_FILE }]));
        }

        // Malformed multipart body (bad boundary, truncated upload, ...).
        return next(new ApiError(400, "BAD_REQUEST", "The upload could not be read"));
    });
}

module.exports = uploadPhoto;
