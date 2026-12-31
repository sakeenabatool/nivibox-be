/**
 * Keeps each agent's token in the operating system's protected storage:
 *   Windows  DPAPI (current user), encrypted file in ~/.nivibox
 *   macOS    login Keychain
 *   Linux    Secret Service (secret-tool)
 * The token is always passed through stdin, never on a command line, where
 * other programs could read it.
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { NiviboxError } from "./api.mjs";

const SERVICE = "nivibox-agent";

function run(command, args, input = "") {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
        let out = "";
        child.stdout.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
        child.stdin.on("error", () => {});
        child.on("error", () => reject(new NiviboxError("CREDENTIAL_STORE", `Could not run ${path.basename(command)} to reach the system's credential storage.`)));
        child.on("close", (code) => resolve({ code, out: out.trim() }));
        child.stdin.end(input);
    });
}

const failed = () => new NiviboxError("CREDENTIAL_STORE", "The system's credential storage refused the request.");

function windowsStore(directory) {
    const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const file = (provider) => path.join(directory, `${provider}.dpapi`);
    const dpapi = (operation, from, to) => [
        "-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $text=[Console]::In.ReadToEnd().Trim(); " +
        `$bytes=[Security.Cryptography.ProtectedData]::${operation}(${from}, $null, 'CurrentUser'); [Console]::Out.Write(${to})`
    ];
    const protect = dpapi("Protect", "[Text.Encoding]::UTF8.GetBytes($text)", "[Convert]::ToBase64String($bytes)");
    const unprotect = dpapi("Unprotect", "[Convert]::FromBase64String($text)", "[Text.Encoding]::UTF8.GetString($bytes)");

    return {
        async read(provider) {
            const encrypted = await readFile(file(provider), "utf8").catch(() => null);
            if (!encrypted) return null;
            const { code, out } = await run(powershell, unprotect, encrypted);
            return code === 0 && out ? out : null;
        },
        async write(provider, value) {
            const { code, out } = await run(powershell, protect, value);
            if (code !== 0 || !out) throw failed();
            await mkdir(directory, { recursive: true });
            const temporary = `${file(provider)}.${process.pid}.tmp`;
            await writeFile(temporary, out, { mode: 0o600 });
            await rename(temporary, file(provider));
        },
        remove: (provider) => rm(file(provider), { force: true })
    };
}

const macStore = () => ({
    async read(provider) {
        const { code, out } = await run("/usr/bin/security", ["find-generic-password", "-s", SERVICE, "-a", provider, "-w"]);
        return code === 0 && out ? Buffer.from(out, "base64").toString("utf8") : null;
    },
    async write(provider, value) {
        // `security -i` reads the command, including the secret, from stdin.
        const secret = Buffer.from(value, "utf8").toString("base64");
        await run("/usr/bin/security", ["-i"], `add-generic-password -U -s ${SERVICE} -a ${provider} -w ${secret}\n`);
        if (await this.read(provider) !== value) throw failed();
    },
    async remove(provider) { await run("/usr/bin/security", ["delete-generic-password", "-s", SERVICE, "-a", provider]); }
});

const linuxStore = () => ({
    async read(provider) {
        const { code, out } = await run("secret-tool", ["lookup", "service", SERVICE, "account", provider]);
        return code === 0 && out ? out : null;
    },
    async write(provider, value) {
        const { code } = await run("secret-tool", ["store", "--label", "Nivibox agent", "service", SERVICE, "account", provider], value);
        if (code !== 0) throw failed();
    },
    async remove(provider) { await run("secret-tool", ["clear", "service", SERVICE, "account", provider]); }
});

export function createStore({ platform = process.platform, directory = path.join(os.homedir(), ".nivibox") } = {}) {
    if (platform === "win32") return windowsStore(directory);
    return platform === "darwin" ? macStore() : linuxStore();
}
