/**
 * Agent connection settings (Assignment 10), read from the environment ONCE
 * and validated like config/mentions.js.
 *
 *   INTEGRATION_CODE_TTL_SECONDS      default 300, 30..900. Life of a pairing code.
 *   INTEGRATION_APPROVAL_TTL_SECONDS  default 300, 30..900. Life of a delete approval.
 *   INTEGRATION_CODE_LIMIT            default 10. Pairing codes per user per 10 minutes.
 *   INTEGRATION_EXCHANGE_LIMIT        default 10. FAILED code exchanges per IP per 10 minutes.
 *   INTEGRATION_AGENT_LIMIT           default 60. Agent requests per connection per minute.
 */
const PROVIDERS = Object.freeze(["chatgpt", "claude", "antigravity"]);
const SCOPES = Object.freeze(["post:read", "post:write", "comment:write"]);

const DEFAULTS = Object.freeze({
    codeTtlSeconds: 300, approvalTtlSeconds: 300, codeLimit: 10, exchangeLimit: 10, agentLimit: 60
});

function loadIntegrationConfig(env = process.env) {
    const errors = [];

    function readInt(name, min, max, fallback) {
        const raw = env[name] === undefined ? "" : String(env[name]).trim();
        if (raw === "") return fallback;
        if (!/^\d{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max) {
            errors.push(`${name} must be an integer between ${min} and ${max}`);
            return fallback;
        }
        return Number(raw);
    }

    const config = {
        codeTtlSeconds: readInt("INTEGRATION_CODE_TTL_SECONDS", 30, 900, DEFAULTS.codeTtlSeconds),
        approvalTtlSeconds: readInt("INTEGRATION_APPROVAL_TTL_SECONDS", 30, 900, DEFAULTS.approvalTtlSeconds),
        codeLimit: readInt("INTEGRATION_CODE_LIMIT", 1, 10000, DEFAULTS.codeLimit),
        exchangeLimit: readInt("INTEGRATION_EXCHANGE_LIMIT", 1, 10000, DEFAULTS.exchangeLimit),
        agentLimit: readInt("INTEGRATION_AGENT_LIMIT", 1, 10000, DEFAULTS.agentLimit)
    };

    if (errors.length > 0) {
        throw new Error(`Invalid integration configuration in backend/.env:\n  - ${errors.join("\n  - ")}`);
    }
    return Object.freeze(config);
}

const integrationConfig = loadIntegrationConfig();

module.exports = { integrationConfig, loadIntegrationConfig, PROVIDERS, SCOPES, DEFAULTS };
