const express = require("express");

const authController = require("../controllers/authController");
const authenticate = require("../middleware/authenticate");
const { validateBody } = require("../middleware/validate");

const router = express.Router();

const registerSchema = {
    name: { label: "Name", required: true, type: "string", minLength: 1, maxLength: 100 },
    email: { label: "Email", required: true, type: "string", lowercase: true, maxLength: 255, email: true },
    // Not trimmed: spaces are legitimate password characters.
    // 72-byte cap because bcrypt ignores anything beyond 72 bytes.
    password: { label: "Password", required: true, type: "string", trim: false, minLength: 8, maxBytes: 72 }
};

const loginSchema = {
    email: { label: "Email", required: true, type: "string", lowercase: true, maxLength: 255 },
    // No minimum here (login must not reveal password rules); upper bound guards against huge inputs.
    password: { label: "Password", required: true, type: "string", trim: false, maxLength: 1024 }
};

// Public
router.post("/register", validateBody(registerSchema), authController.register);
router.post("/login", validateBody(loginSchema), authController.login);

// Requires a valid session cookie
router.post("/logout", authenticate, authController.logout);
router.get("/me", authenticate, authController.me);

module.exports = router;
