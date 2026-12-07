/**
 * Fake OpenAI client for the text model (Responses API), used by every suite
 * through tests/helpers.js: tests never make network calls.
 *
 * - fake.calls: [{ params, options }] of every responses.create() call.
 * - fake.respondWith(fn): fn(params) returns a Responses API result (or
 *   throws); the default returns { suggestions: [] }.
 * - fake.failWith(kind): every call fails until reset():
 *     "timeout"   APIConnectionTimeoutError
 *     "server"    500 whose provider message quotes a secret key
 *     "rate"      429 from the provider
 * - completed(obj), refusal(), incomplete(): build results.
 */
const { APIConnectionTimeoutError, APIError } = require("openai");
const { LEAKY_KEY } = require("./fakeModeration");

const completed = (obj) => ({
    id: "resp_test",
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(obj), annotations: [] }] }]
});
const rawText = (text) => ({ status: "completed", output: [{ type: "message", content: [{ type: "output_text", text }] }] });
const refusal = () => ({ status: "completed", output: [{ type: "message", content: [{ type: "refusal", refusal: "I can't help with that." }] }] });
const incomplete = () => ({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] });

const defaultHandler = () => completed({ suggestions: [] });

const fake = {
    calls: [],
    handler: defaultHandler,
    failure: null,

    reset() {
        this.calls = [];
        this.handler = defaultHandler;
        this.failure = null;
    },
    respondWith(fn) { this.handler = fn; },
    failWith(kind) { this.failure = kind; },

    responses: {
        async create(params, options) {
            fake.calls.push({ params, options });
            switch (fake.failure) {
                case "timeout": throw new APIConnectionTimeoutError();
                case "server":
                    throw APIError.generate(500, { message: `Upstream failure for key ${LEAKY_KEY}` }, undefined, new Headers());
                case "rate": throw APIError.generate(429, { message: "Rate limit reached" }, undefined, new Headers());
                default: return fake.handler(params);
            }
        }
    }
};

module.exports = { fake, completed, rawText, refusal, incomplete };
