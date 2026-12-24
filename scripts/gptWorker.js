/**
 * Standalone GPT mention worker (Assignment 6):  npm run worker
 *
 * Use it when the API server runs with GPT_MENTION_WORKER=off, or to run
 * several workers: jobs are claimed with FOR UPDATE SKIP LOCKED, so two
 * workers never answer the same job. Ctrl+C finishes the current job first.
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env"), quiet: true });

require("../config/ai");
require("../config/mentions");
const pool = require("../config/db");
const { closeRedis } = require("../config/redis");
const worker = require("../services/gptMentionWorker");
const { flushSentry } = require("../config/sentry");

worker.start();

let stopping = false;
async function shutdown() {
    if (stopping) return;
    stopping = true;
    console.log("Stopping the GPT mention worker...");
    await worker.stop();
    await flushSentry();
    await pool.end();
    await closeRedis().catch(() => {});
    process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
