/** Builds dist/nivibox-mcp.mjs (one file, no node_modules) and dist/nivibox-claude.mcpb from it. */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.dirname(fileURLToPath(import.meta.url));
const at = (...parts) => path.join(root, ...parts);
const server = at("dist", "nivibox-mcp.mjs");
const staging = at("dist", "mcpb");

rmSync(at("dist"), { recursive: true, force: true });
await build({
    entryPoints: [at("src", "index.mjs")],
    outfile: server,
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    legalComments: "eof",
    // Some bundled CommonJS packages call require() for Node's own modules.
    banner: { js: "import { createRequire as __niviboxRequire } from 'node:module'; const require = __niviboxRequire(import.meta.url);" }
});

mkdirSync(path.join(staging, "server"), { recursive: true });
cpSync(at("mcpb", "manifest.json"), path.join(staging, "manifest.json"));
cpSync(server, path.join(staging, "server", "index.mjs"));

const mcpb = at("node_modules", "@anthropic-ai", "mcpb", "dist", "cli", "cli.js");
execFileSync(process.execPath, [mcpb, "validate", path.join(staging, "manifest.json")], { stdio: "inherit" });
execFileSync(process.execPath, [mcpb, "pack", staging, at("dist", "nivibox-claude.mcpb")], { stdio: "inherit" });
rmSync(staging, { recursive: true, force: true });
