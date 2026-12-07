const { createClient } = require("redis");

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const CONNECT_TIMEOUT_MS = 1000;
const COMMAND_TIMEOUT_MS = 250;
const MAX_RECONNECT_DELAY_MS = 5000;

let client = null;
let down = false;   

function redisAddress() {
    try {
        const url = new URL(REDIS_URL);
        return `${url.hostname}:${url.port || 6379}`;
    } catch {
        return "(invalid REDIS_URL)";
    }
}

function getRedis() {
    if (client) return client;

    client = createClient({
        url: REDIS_URL,
        disableOfflineQueue: true,
        commandOptions: { timeout: COMMAND_TIMEOUT_MS }, // only while queued; see withRedisTimeout
        socket: {
            connectTimeout: CONNECT_TIMEOUT_MS,
            reconnectStrategy: (retries) => Math.min(100 * 2 ** retries, MAX_RECONNECT_DELAY_MS)
        }
    });

    client.on("error", (err) => {
        if (down) return;
        down = true;
        // err.message is from the driver (e.g. "connect ECONNREFUSED 127.0.0.1:6379"), never request data.
        console.warn(`[redis] unavailable at ${redisAddress()} (${err.message}); serving from PostgreSQL and retrying in the background`);
    });

    client.on("ready", () => {
        if (down) console.log(`[redis] reconnected to ${redisAddress()}`);
        down = false;
    });

    // While Redis is unreachable this promise stays pending (the client keeps
    // retrying); it is never awaited by requests.
    client.connect().catch(() => { /* reported through the 'error' event */ });

    return client;
}

/**
 * Rejects if `promise` (a Redis command) has not settled within
 * COMMAND_TIMEOUT_MS. The abandoned command may still settle later; its
 * result or error is ignored.
 */
function withRedisTimeout(promise) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Redis command timed out after ${COMMAND_TIMEOUT_MS} ms`)), COMMAND_TIMEOUT_MS);
    });
    promise.catch(() => { /* ignored once abandoned */ });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Closes the client (tests and shutdown). Safe to call when it was never created. */
async function closeRedis() {
    if (!client) return;
    const c = client;
    client = null;
    down = false;
    c.destroy();
}

module.exports = { getRedis, withRedisTimeout, closeRedis, REDIS_URL, COMMAND_TIMEOUT_MS };


