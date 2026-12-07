/**
 * A fake OpenAI client for the test suite: answers client.moderations.create()
 * with the same response shape as the real Moderation API, without any
 * network access. helpers.setup() installs it for EVERY test file, so no test
 * can ever call OpenAI, whatever OPENAI_API_KEY is set to.
 *
 * Behaviour:
 * - Texts containing one of FLAGGED_PHRASES are flagged with that phrase's
 *   categories; everything else is clean.
 * - fake.failWith(kind) makes every call fail until fake.reset():
 *     "timeout"   APIConnectionTimeoutError (what the SDK throws on timeout)
 *     "server"    503 InternalServerError
 *     "auth-leak" 401 whose message quotes an API key (must never leak)
 *     "malformed" a 200 response with no results array
 * - fake.calls records { model, input } of every call.
 */
const { APIConnectionTimeoutError, APIError } = require("openai");

const MODEL = "omni-moderation-latest";

// Contains "sk-" + key characters, like a real provider error that quotes a key.
const LEAKY_KEY = "sk-proj-LEAKYTESTKEY0123456789abcdefghij";

const ALL_CATEGORIES = [
    "harassment", "harassment/threatening", "hate", "hate/threatening", "illicit", "illicit/violent",
    "self-harm", "self-harm/instructions", "self-harm/intent", "sexual", "sexual/minors", "violence", "violence/graphic"
];

const FLAGGED_PHRASES = [
    { phrase: "You're worthless. Everyone should mock you.", categories: { harassment: 0.91 } },
    { phrase: "If you come to the game, I'll hit you.", categories: { violence: 0.87, "harassment/threatening": 0.64 } }
];

function response(input) {
    const hit = FLAGGED_PHRASES.find((f) => input.includes(f.phrase));
    const categories = {};
    const scores = {};

    for (const name of ALL_CATEGORIES) {
        const score = hit && hit.categories[name] !== undefined ? hit.categories[name] : 0.0004;
        categories[name] = score >= 0.5;
        scores[name] = score;
    }

    return {
        id: `modr-test-${Math.random().toString(16).slice(2)}`,
        model: MODEL,
        results: [{
            flagged: Boolean(hit),
            categories,
            category_scores: scores,
            category_applied_input_types: Object.fromEntries(ALL_CATEGORIES.map((c) => [c, ["text"]]))
        }]
    };
}

const fake = {
    calls: [],
    failure: null,

    failWith(kind) { this.failure = kind; },
    reset() { this.failure = null; },

    moderations: {
        async create(params) {
            fake.calls.push({ model: params.model, input: params.input });

            switch (fake.failure) {
                case "timeout": throw new APIConnectionTimeoutError();
                case "server": throw APIError.generate(503, { message: "The server is overloaded" }, undefined, new Headers());
                case "auth-leak":
                    throw APIError.generate(401, { message: `Incorrect API key provided: ${LEAKY_KEY}` }, undefined, new Headers());
                case "malformed": return { id: "modr-bad", model: MODEL };
                default: return response(params.input);
            }
        }
    }
};

module.exports = { fake, LEAKY_KEY, FLAGGED_PHRASES, MODEL };
