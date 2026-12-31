// Load environment variables first: other modules read process.env when they load.
// An explicit path means the app works no matter which directory it is started from.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env"), quiet: true });

const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");

const pool = require("./config/db");
// Validates the AI settings now: an invalid value stops startup (and the tests) immediately.
require("./config/ai");
// Same for the Brevo email settings (BREVO_API_KEY etc.).
require("./config/email");
require("./config/mentions");
// STRIPE_* (sandbox only: a live key stops startup).
require("./config/stripe");
require("./config/integrations");
// SENTRY_* settings (Sentry itself is started earlier, by instrument.js).
const { loadSentryConfig } = require("./config/sentry");
const checkOrigin = require("./middleware/checkOrigin");
const authenticate = require("./middleware/authenticate");
const { AVATAR_DIR, AVATAR_ROUTE } = require("./utils/avatar");
const { notFound, errorHandler } = require("./middleware/errorHandler");
const { sendSuccess } = require("./utils/respond");
const ApiError = require("./utils/ApiError");

const authRoutes = require("./routes/authRoutes");
const userRoutes = require("./routes/userRoutes");
const postRoutes = require("./routes/postRoutes");
const commentRoutes = require("./routes/commentRoutes");
const chatRoutes = require("./routes/chatRoutes");
const blockRoutes = require("./routes/blockRoutes");
const categoryRoutes = require("./routes/categoryRoutes");
const dashboardRoutes = require("./routes/dashboardRoutes");
const auditRoutes = require("./routes/auditRoutes");
const adminRoutes = require("./routes/adminRoutes");
const aiRoutes = require("./routes/aiRoutes");
const aiJobRoutes = require("./routes/aiJobRoutes");
const mentionRoutes = require("./routes/mentionRoutes");
const debugRoutes = require("./routes/debugRoutes");
const paymentRoutes = require("./routes/paymentRoutes");
const integrationRoutes = require("./routes/integrationRoutes");
const agentRoutes = require("./routes/agentRoutes");
const paymentController = require("./controllers/paymentController");

const app = express();

// Only the frontend origin may call the API. credentials: true lets the browser
// send and receive the HttpOnly session cookie (Axios must use withCredentials: true).
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "http://localhost:5173";
app.locals.clientOrigin = CLIENT_ORIGIN;

app.disable("x-powered-by");

// Stripe webhook (Assignment 8). Registered BEFORE cors, express.json() and
// checkOrigin: it needs the RAW body bytes to verify the Stripe-Signature
// header, and Stripe calls it server-to-server without the user's cookie.
// The signature is its only authentication.
app.post(
    "/api/payments/stripe/webhook",
    express.raw({ type: "application/json", limit: "512kb" }),
    paymentController.stripeWebhook
);

// A rejected origin fails only in the browser (the frontend just sees a network
// error), so say so here once per origin: the usual cause is the frontend being
// opened on another port (e.g. Vite moved to 5174) or at 127.0.0.1.
const warnedOrigins = new Set();

app.use(cors({
    origin(origin, callback) {
        if (!origin || origin === CLIENT_ORIGIN) return callback(null, CLIENT_ORIGIN);
        if (!warnedOrigins.has(origin)) {
            warnedOrigins.add(origin);
            console.warn(`CORS: rejected requests from ${origin}. Only ${CLIENT_ORIGIN} is allowed (CLIENT_ORIGIN in backend/.env).`);
        }
        return callback(null, false);
    },
    credentials: true,
    // Explicit request headers: JSON/multipart Content-Type plus Sentry's
    // distributed-tracing headers (Assignment 7), so a browser trace continues
    // into the API. The origin stays strict (CLIENT_ORIGIN only).
    allowedHeaders: ["Content-Type", "sentry-trace", "baggage"],
    // Lets the frontend read where its own dashboard came from (Redis or DB).
    exposedHeaders: ["X-Dashboard-Source"]
}));
app.use(cookieParser());
app.use(express.json({ limit: "100kb" }));
app.use(checkOrigin(CLIENT_ORIGIN));

// Test backend
app.get("/", (req, res) => {
    res.send("Nivibox Social App Backend is running!");
});

// Public health check: confirms PostgreSQL is reachable
app.get("/api/health", async (req, res) => {
    try {
        const result = await pool.query("SELECT NOW() AS now");
        sendSuccess(res, 200, { database: "connected", databaseTime: result.rows[0].now });
    } catch (error) {
        console.error("Health check failed:", error.message);
        throw new ApiError(500, "INTERNAL_ERROR", "Database connection failed");
    }
});

// Profile photos: files on local disk (AVATAR_DIR), served to signed-in users
// only, like the rest of the API. File names are random and change on every
// upload, so they can be cached for a long time. nosniff + a "no active
// content" CSP mean a file is only ever treated as an image.
fs.mkdirSync(AVATAR_DIR, { recursive: true });
app.use(AVATAR_ROUTE, authenticate, express.static(AVATAR_DIR, {
    index: false,
    redirect: false,
    dotfiles: "deny",
    setHeaders(res) {
        res.set({
            "Cache-Control": "private, max-age=2592000, immutable",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'",
            "Cross-Origin-Resource-Policy": "same-site"
        });
    }
}));

// API routes
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/posts", postRoutes);
app.use("/api/comments", commentRoutes);
app.use("/api/chats", chatRoutes);
app.use("/api/blocks", blockRoutes);
app.use("/api/categories", categoryRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/audit", auditRoutes);
app.use("/api/admin", adminRoutes);   // authenticate + requireAdmin on every route
app.use("/api/ai-mention-jobs", aiJobRoutes);   // GPT mention jobs (Assignment 6)
app.use("/api/mentionables", mentionRoutes);
app.use("/api/ai", aiRoutes);         // authenticate + per-user rate limit on every route
app.use("/api/payments", paymentRoutes);   // authenticate on every route (Stripe sandbox badge checkout)
app.use("/api/integrations", integrationRoutes);   // session cookie, except POST /exchange (one-time code)
app.use("/api/agent", agentRoutes);   // integration Bearer token only (Assignment 10); the cookie is ignored

// Controlled monitoring errors: only with SENTRY_DEBUG_ROUTES=true, never in production.
if (loadSentryConfig().debugRoutes) app.use("/api/debug", debugRoutes);

// Unknown routes and centralised error handling (must be registered last)
app.use(notFound);
app.use(errorHandler);

module.exports = app;
