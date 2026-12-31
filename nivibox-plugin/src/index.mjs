#!/usr/bin/env node
/**
 * nivibox-mcp: the local bridge between one agent and Nivibox.
 *
 *   node nivibox-mcp.mjs --provider claude        run the MCP server on stdio (the agent does this)
 *   node nivibox-mcp.mjs pair --provider chatgpt  connect, asking for the code shown in Nivibox
 *   node nivibox-mcp.mjs status --provider ...    show the connection
 *   node nivibox-mcp.mjs forget --provider ...    delete the saved credential from this computer
 *
 * In server mode stdout carries only MCP messages; everything else goes to stderr.
 */
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { checkApiUrl, createApi, PROVIDERS } from "./api.mjs";
import { createConnection } from "./connection.mjs";
import { createStore } from "./credentials.mjs";
import { createServer } from "./tools.mjs";

async function askForCode() {
    // Typed here, never given as an argument: arguments end up in the shell history.
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try { return await prompt.question("Pairing code from Nivibox (ABCD-EFGH-JKMN): "); } finally { prompt.close(); }
}

async function main() {
    const { values, positionals } = parseArgs({ options: { provider: { type: "string" } }, allowPositionals: true });
    const provider = values.provider || process.env.NIVIBOX_PROVIDER;
    const command = positionals[0] || "serve";
    if (!PROVIDERS.includes(provider)) throw new Error(`Add --provider ${PROVIDERS.join(" | ")}`);
    if (positionals.length > 1) throw new Error("Do not put the pairing code in the command. Run it without the code and type the code when asked.");

    const apiUrl = checkApiUrl(process.env.NIVIBOX_API_URL);
    const connection = createConnection({
        apiUrl, provider, store: createStore(), code: command === "serve" ? process.env.NIVIBOX_PAIRING_CODE : null
    });
    const call = createApi({ apiUrl, provider, getToken: connection.getToken });

    if (command === "serve") {
        await createServer({ call, provider }).connect(new StdioServerTransport());
        connection.getToken().catch(() => {});   // use a code from the agent's settings before it expires
        console.error(`nivibox: ready for ${provider}`);
    } else if (command === "pair") {
        await connection.pair(await askForCode());
        const me = await call("GET", "/me");
        console.error(`Connected ${provider} to Nivibox as ${me.displayName}. Restart the agent if it is already open.`);
    } else if (command === "status") {
        const me = await call("GET", "/me");
        console.error(`${provider} is connected as ${me.displayName} until ${new Date(me.expiresAt).toLocaleString()}.`);
    } else if (command === "forget") {
        await connection.forget();
        console.error(`The saved ${provider} credential was deleted from this computer.`);
    } else {
        throw new Error(`Unknown command: ${command}. Use pair, status or forget.`);
    }
}

main().catch((error) => {
    console.error(`nivibox: ${error.message}`);
    process.exitCode = 1;
});
