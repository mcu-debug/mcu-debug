// wsl-net.mjs — Run on Windows: node wsl-net.mjs <nat|mirrored|toggle> [distro] [--yes]
//
// Sets networkingMode under [wsl2] in %USERPROFILE%\.wslconfig, restarts WSL,
// and verifies the mode WSL actually came up in. Networking mode is VM-wide;
// the optional distro only selects which distro is used to query/boot WSL.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { execFileSync } from "node:child_process";

if (process.platform !== "win32") {
    console.error("This script is only valid for Windows");
    process.exit(1);
}

const args = process.argv.slice(2);
const yes = args.some((a) => a === "--yes" || a === "-y");
const positional = args.filter((a) => !a.startsWith("-"));
let mode = positional[0]?.toLowerCase();
const distro = positional[1]; // optional, uses default distro if omitted

if (!["nat", "mirrored", "toggle"].includes(mode)) {
    console.error("Usage: node wsl-net.mjs <nat|mirrored|toggle> [distroName] [--yes]");
    process.exit(1);
}

const distroArgs = distro ? ["-d", distro] : [];

function queryNetworkingMode() {
    return execFileSync("wsl.exe", [...distroArgs, "-e", "wslinfo", "--networking-mode"], { encoding: "utf8" }).trim();
}

async function getNetworkingMode(retries = 1, delayMs = 1500) {
    let lastError;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return queryNetworkingMode();
        } catch (e) {
            lastError = e;
            if (attempt < retries) {
                console.log(`Waiting for WSL to finish restarting (attempt ${attempt}/${retries})...`);
                await new Promise((r) => setTimeout(r, delayMs));
            }
        }
    }
    console.error("Failed to query WSL networking mode. WSL 2.0 or newer is required (`wsl --update`).");
    console.error(lastError?.message ?? lastError);
    process.exit(1);
}

// Avoid changing anything if WSL is already in the requested mode
const currentMode = await getNetworkingMode();
if (mode === "toggle") {
    mode = currentMode === "mirrored" ? "nat" : "mirrored";
} else if (currentMode === mode) {
    console.log(`WSL is already in ${mode} mode. No changes needed.`);
    process.exit(0);
}

const configPath = path.join(os.homedir(), ".wslconfig");
const original = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
const cleaned = original.replace(/^\uFEFF/, ""); // Strip UTF-8 BOM (e.g. from Notepad/PowerShell)
const eol = cleaned.includes("\r\n") ? "\r\n" : "\n";

// Section-aware update: only touch networkingMode inside [wsl2], preserve everything else.
const lines = cleaned.length ? cleaned.split(/\r?\n/) : [];
const sectionRe = /^[ \t]*\[([^\]]+)\][ \t]*$/;
const keyRe = /^[ \t]*networkingMode[ \t]*=/i;
let section = "";
let wsl2Header = -1;
let wsl2Key = -1;
const wsl2DupKeys = [];
const strayKeys = [];
lines.forEach((line, i) => {
    const m = sectionRe.exec(line);
    if (m) {
        section = m[1].trim().toLowerCase();
        if (section === "wsl2" && wsl2Header < 0) wsl2Header = i;
    } else if (keyRe.test(line)) {
        if (section === "wsl2") {
            if (wsl2Key < 0) wsl2Key = i;
            else wsl2DupKeys.push(i);
        } else {
            strayKeys.push(`[${section || "no section"}] line ${i + 1}: ${line.trim()}`);
        }
    }
});

const newLine = `networkingMode=${mode}`;
if (wsl2Key >= 0) {
    lines[wsl2Key] = newLine;
    // Remove duplicate networkingMode= lines in [wsl2] so a later entry cannot override this one
    for (let j = wsl2DupKeys.length - 1; j >= 0; j--) {
        lines.splice(wsl2DupKeys[j], 1);
    }
} else if (wsl2Header >= 0) {
    lines.splice(wsl2Header + 1, 0, newLine);
} else {
    // Prepend a [wsl2] section, separated from any existing content
    lines.unshift("[wsl2]", newLine, ...(lines.length ? [""] : []));
}
let content = lines.join(eol);
if (!content.endsWith(eol)) content += eol;

if (strayKeys.length) {
    console.warn("Warning: networkingMode also appears outside [wsl2] (left unchanged, may conflict):");
    for (const s of strayKeys) console.warn(`  ${s}`);
}

console.log(`Current mode: ${currentMode}. Switching to: ${mode}.`);
console.log("This runs `wsl --shutdown`, which stops ALL running distros (including Docker Desktop's WSL backend).");
if (!yes) {
    if (!process.stdin.isTTY) {
        console.error("Not running interactively; pass --yes to confirm.");
        process.exit(1);
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question("Continue? [y/N] ")).trim().toLowerCase();
    rl.close();
    if (answer !== "y" && answer !== "yes") {
        console.log("Aborted. No changes made.");
        process.exit(1);
    }
}

if (original) {
    fs.copyFileSync(configPath, `${configPath}.bak`);
    console.log(`Backed up ${configPath} -> ${configPath}.bak`);
}
fs.writeFileSync(configPath, content, "utf8");
console.log(`Updated ${configPath} -> ${newLine}`);

console.log("Shutting down WSL...");
execFileSync("wsl.exe", ["--shutdown"], { stdio: "inherit" });

// Brief pause so the WSL service/VM finishes tearing down cleanly, then retry in case teardown is still in progress
await new Promise((r) => setTimeout(r, 1500));

const activeMode = await getNetworkingMode(5, 2000);
if (activeMode !== mode) {
    console.error(`Expected ${mode}, but WSL reports ${activeMode}. Check ${configPath} and your WSL/Windows version.`);
    process.exit(2);
}
console.log(`WSL restarted. Verified active networking mode: ${activeMode}`);
