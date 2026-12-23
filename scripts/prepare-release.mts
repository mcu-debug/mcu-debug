/*
 * Release driver for the mcu-debug monorepo.
 *
 *   node scripts/prepare-release.mts <notes.md> [--publish] [--vsx-also] [--dryrun]
 *
 * Runs directly under Node's built-in type stripping (Node >= 22.18 / 23.6): no build step.
 * Only erasable TypeScript syntax is allowed (no enums, namespaces, or parameter properties).
 * Type-check with: npx tsc -p scripts
 *
 * Without --publish this only *prepares* a release: build, package, tag, and create the
 * GitHub release with both VSIX assets attached. With --publish it additionally pushes
 * both extensions to the VS Code Marketplace (and optionally Open VSX) first.
 *
 * Publishing to a marketplace CANNOT BE UNDONE. Use --dryrun to see every command that
 * would run, without running any of them.
 *
 * Ordering rules that matter (see docs-internal/Publishing.md):
 *  - mcu-debug and mcu-debug-proxy are versioned independently (mcu-debug-proxy is a pure-TS
 *    UI shim and only ships when its own version changes). Only extensions whose version has
 *    not yet been released are changelog-checked, published, tagged, and attached to GitHub.
 *  - When both extensions are releasing together, mcu-debug-proxy publishes BEFORE mcu-debug
 *    so the minimum required proxy version is live in the Marketplace first.
 *  - Marketplace publish happens BEFORE tagging, so a failed publish does not leave a tag
 *    and GitHub release pointing at a version that never shipped.
 *  - Both `vsce publish` and `ovsx publish` pass `--skip-duplicate` so re-runs after partial
 *    failures are resumable and never abort on an already-landed version.
 *  - We publish the exact VSIX files that `npm run package` produced and that get attached
 *    to the GitHub release, via `vsce publish --packagePath`. Letting vsce rebuild would
 *    ship bits nobody tested.
 *
 * Tokens: with --publish (and not --dryrun) the script prompts for the PATs at startup, with
 * echo suppressed, so they can be pasted in. They are handed to vsce/ovsx only through the
 * child's environment (VSCE_PAT / OVSX_PAT), never on the command line, so they cannot leak
 * into --dryrun output or another user's `ps`.
 */

import { execSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { Writable } from "node:stream";
import { checkProxyChanges } from "./check-proxy-changes.js";

type Version = [number, number, number];

type TagState = "new" | "at-head-unpushed" | "released-at-head" | "released-earlier";

interface ExtensionPlan {
    changed: boolean;
    shouldPublish: boolean;
    shouldTag: boolean;
    shouldPushTag: boolean;
    shouldReleaseGh: boolean;
}

interface Options {
    notesPath: string | null;
    doPublish: boolean;
    vsxAlso: boolean;
    vsxForce: boolean;
    allowStaleProxy: boolean;
}

interface PublishTarget {
    name: string;
    version: string;
    vsix: string;
    preRelease: boolean;
}

const repoRoot = path.join(import.meta.dirname, "..");

let isDryRun = false;
let vscePat = "";
let ovsxPat = "";

function log(msg: string): void {
    console.log(`\n==> ${msg}`);
}

function warn(msg: string): void {
    console.warn(`[WARN] ${msg}`);
}

function error(msg: string): never {
    console.error(`\n[ERROR] ${msg}`);
    process.exit(1);
}

function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

/** Read-only command whose output we need. Always runs, even in a dry run. */
function capture(cmd: string): string {
    return execSync(cmd).toString().trim();
}

/**
 * Prompt for one or more secrets on the terminal, with keystroke echo suppressed so a
 * pasted PAT never appears on screen or in scrollback. Answers are returned in label order.
 */
async function promptSecrets(...labels: string[]): Promise<string[]> {
    if (!process.stdin.isTTY) {
        error("Prompting for PATs needs an interactive terminal (stdin is not a TTY).");
    }
    // readline echoes everything it is given through `output`; routing that through a
    // switchable sink is what hides the secret while still letting the label print.
    let muted = false;
    const output = new Writable({
        write(chunk, encoding, callback) {
            if (!muted) {
                process.stdout.write(chunk, encoding);
            }
            callback();
        },
    });
    const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
    // In terminal mode readline swallows Ctrl-C; without this the prompt cannot be aborted.
    rl.on("SIGINT", () => {
        rl.close();
        process.stdout.write("\n");
        process.exit(130);
    });

    const answers: string[] = [];
    try {
        for (const label of labels) {
            let answer = "";
            while (!answer) {
                process.stdout.write(`${label}: `);
                muted = true;
                answer = (await rl.question("")).trim();
                muted = false;
                process.stdout.write("\n");
                if (!answer) {
                    warn(`${label} cannot be empty.`);
                }
            }
            answers.push(answer);
        }
    } finally {
        muted = false;
        rl.close();
    }
    return answers;
}

/**
 * A command with side effects. In a dry run it is printed and skipped.
 * `extraEnv` keeps secrets out of argv.
 */
function runCmd(args: string[] | string, extraEnv?: Record<string, string>): void {
    const printable = Array.isArray(args) ? args.join(" ") : args;
    if (isDryRun) {
        console.log(`[dryrun] ${printable}`);
        return;
    }
    console.log(`Running: ${printable}`);
    const [arg0, ...rest] = Array.isArray(args) ? args : ["sh", "-c", args];
    const res = spawnSync(arg0, rest, {
        stdio: "inherit",
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    if (res.error) {
        error(`Failed to run '${printable}': ${res.error.message}`);
    }
    if (res.status !== 0) {
        error(`'${printable}' exited with code ${res.status}`);
    }
}

/** `[1, 2, 3]` style comparison, negative / zero / positive like any other comparator. */
export function compareVersions(a: Version, b: Version): number {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) {
            return a[i] - b[i];
        }
    }
    return 0;
}

/**
 * Work out which versions a bracketed heading covers.
 *
 *   [v0.1.18]              a range of one
 *   [v0.1.18 - v0.1.25]    every version in between, inclusive
 *
 * The range form exists for mcu-debug-proxy, which is usually published only to stay in step
 * with the main extension. Rather than a run of near-identical "no changes" sections, one
 * heading covers the span -- shorter to read, and still a deliberate edit at release time.
 *
 * Returns null for a heading with no version in it at all, such as `[Unreleased]`.
 */
export function parseHeadingRange(inner: string): { lo: Version; hi: Version } | null {
    const found = [...inner.matchAll(/v?-?(\d+)\.(\d+)\.(\d+)/g)].map((m): Version => [Number(m[1]), Number(m[2]), Number(m[3])]);
    if (found.length === 0) {
        return null;
    }
    return { lo: found[0], hi: found[found.length - 1] };
}

/**
 * Pull the section for `version` out of a Keep-a-Changelog style file: everything between the
 * heading that covers it and the next `## ` heading. Returning the changelog text means the
 * GitHub release body and the Marketplace changelog tab cannot drift apart.
 */
export function extractChangelogSection(changelogPath: string, version: string): string | null {
    if (!fs.existsSync(changelogPath)) {
        return null;
    }
    const lines = fs.readFileSync(changelogPath, "utf8").split("\n");
    const exactRe = new RegExp(`^##\\s+\\[?v?${version.replace(/\./g, "\\.")}\\]?`);
    const parsed = version.match(/^(\d+)\.(\d+)\.(\d+)/);
    const target: Version | null = parsed ? [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])] : null;

    const start = lines.findIndex((line) => {
        if (!/^##\s/.test(line)) {
            return false;
        }
        const inner = line.match(/^##\s+\[([^\]]+)\]/);
        const range = inner && target ? parseHeadingRange(inner[1]) : null;
        if (range && target) {
            return compareVersions(target, range.lo) >= 0 && compareVersions(target, range.hi) <= 0;
        }
        // Headings without brackets keep the original exact-match behaviour.
        return exactRe.test(line);
    });
    if (start < 0) {
        return null;
    }
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((l) => /^##\s/.test(l));
    const body = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
    return body || null;
}

function usage(code: number): never {
    console.log("Usage: node scripts/prepare-release.mts [path-to-release-notes.md] [options]");
    console.log("");
    console.log("  If no notes file is given, the section for the current version is taken from");
    console.log("  packages/mcu-debug/CHANGELOG.md.");
    console.log("");
    console.log("  --publish     Also publish both extensions to the VS Code Marketplace.");
    console.log("                Without this, only package + tag + GitHub release are done.");
    console.log("  --vsx-also    Additionally publish to Open VSX. Pre-releases are skipped.");
    console.log("  --vsx-force   Like --vsx-also, but also publish pre-releases (as stable).");
    console.log("  --allow-stale-proxy  Proceed even if mcu-debug-proxy has unreleased changes since its last tag.");
    console.log("  --dryrun      Print every mutating command instead of running it.");
    console.log("  -h, --help    Show this help.");
    console.log("");
    console.log("With --publish (and not --dryrun) you are prompted at startup for the");
    console.log("VS Code Marketplace PAT, and the Open VSX PAT with --vsx-also / --vsx-force.");
    console.log("Input is not echoed, so the tokens can be pasted.");
    console.log("");
    console.log("Environment:");
    console.log("  MDBG_ALLOW_STALE_PROXY=1  Same as --allow-stale-proxy (useful with `npm run publish`).");
    process.exit(code);
}

function parseArgs(): Options {
    const opts: Options = {
        notesPath: null,
        doPublish: false,
        vsxAlso: false,
        vsxForce: false,
        allowStaleProxy: process.env.MDBG_ALLOW_STALE_PROXY === "1" || process.env.MDBG_ALLOW_STALE_PROXY === "true",
    };
    for (const arg of process.argv.slice(2)) {
        switch (arg) {
            case "-h":
            case "--help":
                usage(0);
            case "--publish":
                opts.doPublish = true;
                break;
            case "--vsx-also":
                opts.vsxAlso = true;
                break;
            case "--vsx-force":
                opts.vsxForce = true;
                break;
            case "--allow-stale-proxy":
                opts.allowStaleProxy = true;
                break;
            case "--dryrun":
            case "--dry-run":
                isDryRun = true;
                break;
            default:
                if (arg.startsWith("-")) {
                    console.error(`Unknown option '${arg}'`);
                    usage(1);
                }
                if (opts.notesPath) {
                    console.error(`Unexpected extra argument '${arg}'`);
                    usage(1);
                }
                opts.notesPath = arg;
        }
    }
    // --vsx-force is a stronger --vsx-also, not a separate switch.
    if (opts.vsxForce) {
        opts.vsxAlso = true;
    }
    return opts;
}

/** Shared convention with package-extensions.sh: odd minor version means pre-release. */
function isPreRelease(version: string): boolean {
    return parseInt(version.split(".")[1], 10) % 2 === 1;
}

function readVersion(pkgRelPath: string): string {
    const pkgPath = path.join(repoRoot, pkgRelPath);
    if (!fs.existsSync(pkgPath)) {
        error(`Could not find ${pkgRelPath} at: ${pkgPath}`);
    }
    const version: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
    if (typeof version !== "string" || !version) {
        error(`"version" property not found in ${pkgRelPath}`);
    }
    return version;
}

/**
 * Decide which actions are needed for one extension given its tag state:
 *   - "new":              needs publish (if --publish), git tag, push, and GitHub release asset
 *   - "at-head-unpushed": needs publish (if --publish), push, and GitHub release asset (tag already at HEAD)
 *   - "released-at-head": needs publish only (if --publish); tag + GitHub release already done
 *   - "released-earlier": unchanged since an earlier release — skip completely
 */
export function planExtensionActions(tagState: TagState, doPublish: boolean): ExtensionPlan {
    if (tagState === "released-earlier") {
        return { changed: false, shouldPublish: false, shouldTag: false, shouldPushTag: false, shouldReleaseGh: false };
    }
    if (tagState === "released-at-head") {
        return { changed: true, shouldPublish: doPublish, shouldTag: false, shouldPushTag: false, shouldReleaseGh: false };
    }
    if (tagState === "at-head-unpushed") {
        return { changed: true, shouldPublish: doPublish, shouldTag: false, shouldPushTag: true, shouldReleaseGh: true };
    }
    return { changed: true, shouldPublish: doPublish, shouldTag: true, shouldPushTag: true, shouldReleaseGh: true };
}

function inspectTagState(tag: string, headCommit: string, precondition: (msg: string) => void): TagState {
    const localTag = capture(`git tag -l ${tag}`) === tag;
    let remoteTag = false;
    let remoteCommit = "";
    try {
        const ls = capture(`git ls-remote --tags origin refs/tags/${tag} refs/tags/${tag}^{}`);
        if (ls) {
            remoteTag = true;
            const lines = ls.split("\n").filter(Boolean);
            const peeled = lines.find((l) => l.endsWith("^{}"));
            remoteCommit = (peeled || lines[0]).split(/\s+/)[0];
        }
    } catch (e) {
        precondition(`Failed to check remote tags for ${tag}: ${errorMessage(e)}`);
    }
    if (localTag) {
        const tagCommit = capture(`git rev-parse refs/tags/${tag}^{commit}`);
        if (tagCommit === headCommit) {
            return remoteTag ? "released-at-head" : "at-head-unpushed";
        }
        return "released-earlier";
    }
    if (remoteTag) {
        return remoteCommit === headCommit ? "released-at-head" : "released-earlier";
    }
    return "new";
}

/**
 * Before `mcu-debug-proxy` was decoupled with its own `proxy-v<version>` tags, both extensions
 * shipped under the combined `v<version>` tag. Detect that so an unchanged legacy proxy version
 * (e.g. 0.2.1) is recognized as already released rather than republished.
 */
function wasProxyReleasedUnderLegacyTag(proxyVersion: string, headCommit: string): boolean {
    const legacyTag = `v${proxyVersion}`;
    if (capture(`git tag -l ${legacyTag}`) !== legacyTag) {
        return false;
    }
    const tagCommit = capture(`git rev-parse refs/tags/${legacyTag}^{commit}`);
    if (tagCommit === headCommit) {
        return false;
    }
    try {
        const pkgJson = JSON.parse(capture(`git show refs/tags/${legacyTag}:packages/mcu-debug-proxy/package.json`));
        return pkgJson.version === proxyVersion;
    } catch {
        return false;
    }
}

function removeTempNotes(notesPath: string): void {
    if (isDryRun) {
        return;
    }
    try {
        fs.unlinkSync(notesPath);
    } catch {
        // Best effort; it lives in the temp dir.
    }
}

async function main(): Promise<void> {
    const opts = parseArgs();

    if (!fs.existsSync("packages/mcu-debug/package.json")) {
        error("packages/mcu-debug/package.json not found.\nYou must run this script from the root of the repository.");
    }

    if (opts.notesPath) {
        const notesPath = path.resolve(opts.notesPath);
        if (!fs.existsSync(notesPath)) {
            error(`Release notes file not found: ${notesPath}`);
        }
        if (!fs.readFileSync(notesPath, "utf8").trim()) {
            error(`Release notes file is empty: ${notesPath}`);
        }
        opts.notesPath = notesPath;
    }

    // Ask for the tokens before the long build, so they can be pasted once and the release
    // left to run unattended. A dry run never needs them.
    if (isDryRun) {
        console.log("*** DRY RUN — no command with side effects will be executed ***");
    } else if (opts.doPublish) {
        const vscePrompt = "VS Code Marketplace PAT";
        const vsxPrompt = "Open VSX PAT";
        if (opts.vsxAlso) {
            [vscePat, ovsxPat] = await promptSecrets(vscePrompt, vsxPrompt);
        } else {
            [vscePat] = await promptSecrets(vscePrompt);
        }
    }

    // A dry run is a rehearsal, so preconditions that the user is expected to satisfy later
    // (clean tree, pushed branch, unused tag) are reported but do not stop the preview. In a
    // real run they are hard errors.
    const precondition = (msg: string): void => (isDryRun ? warn(`${msg} (would abort a real run)`) : error(msg));

    // Build first, then check the tree is clean. That order is deliberate: `npm run build`
    // runs version:sync (keeping mcu-debug and mcu-debug-agent in lockstep), so building before
    // the check catches un-committed version churn. A dry run skips it.
    log("Building (npm run build)...");
    if (isDryRun) {
        console.log("[dryrun] npm run build");
    } else {
        try {
            execSync("npm run build", { stdio: "inherit" });
        } catch (e) {
            error(`Build failed. Aborting release. ${errorMessage(e)}`);
        }
    }

    log("Checking Git workspace status...");
    if (capture("git status --porcelain") !== "") {
        precondition("Your Git working directory is not clean. Please commit or stash all changes first.");
    }

    log("Fetching latest from remote repository...");
    runCmd(["git", "fetch", "origin"]);
    const currentBranch = capture("git branch --show-current");
    try {
        if (capture(`git diff HEAD..origin/${currentBranch}`) !== "") {
            precondition(`Your local branch is not in sync with origin/${currentBranch}. Please push or pull first.`);
        }
    } catch (e) {
        precondition(`Could not compare against origin/${currentBranch}: ${errorMessage(e)}`);
    }

    // mcu-debug and mcu-debug-proxy are versioned independently. Each extension is checked
    // against its own release tag (`v<mainVersion>` and `proxy-v<proxyVersion>`) so unchanged
    // extensions are never republished or asked for redundant changelog entries.
    const mainVersion = readVersion("packages/mcu-debug/package.json");
    const proxyVersion = readVersion("packages/mcu-debug-proxy/package.json");
    const mainTag = `v${mainVersion}`;
    const proxyTag = `proxy-v${proxyVersion}`;
    const mainPreRelease = isPreRelease(mainVersion);
    const proxyPreRelease = isPreRelease(proxyVersion);
    const headCommit = capture("git rev-parse HEAD");

    const mainState = inspectTagState(mainTag, headCommit, precondition);
    let proxyState = inspectTagState(proxyTag, headCommit, precondition);
    if (proxyState === "new" && wasProxyReleasedUnderLegacyTag(proxyVersion, headCommit)) {
        proxyState = "released-earlier";
    }

    const mainPlan = planExtensionActions(mainState, opts.doPublish);
    const proxyPlan = planExtensionActions(proxyState, opts.doPublish);

    log(
        `Release status:\n` +
            `  - mcu-debug       ${mainVersion} (${mainTag}, ${mainPreRelease ? "PRE-RELEASE" : "STABLE"}): ${mainState}\n` +
            `  - mcu-debug-proxy ${proxyVersion} (${proxyTag}, ${proxyPreRelease ? "PRE-RELEASE" : "STABLE"}): ${proxyState}`,
    );

    // Guard against silently forgetting a proxy release when packages/mcu-debug-proxy or
    // any bundled @mcu-debug/shared file changed since the last released proxy tag.
    if (proxyState === "released-earlier") {
        const proxyCheck = checkProxyChanges({ proxyVersion, proxyTag });
        if (proxyCheck.baseRef && proxyCheck.changedFiles.length > 0) {
            const fileList = proxyCheck.changedFiles.map((f: string) => `  - ${f}`).join("\n");
            const mode = proxyCheck.usedMetafile ? "esbuild metafile" : "source fallback";
            const msg =
                `mcu-debug-proxy ${proxyVersion} was not bumped, but ${proxyCheck.changedFiles.length} shippable file(s) changed since ${proxyCheck.baseRef} (${mode}):\n` +
                `${fileList}\n` +
                `Either bump packages/mcu-debug-proxy/package.json (and update its CHANGELOG.md) to release it,\n` +
                `or pass --allow-stale-proxy / MDBG_ALLOW_STALE_PROXY=1 if these changes intentionally do not need a proxy release.`;
            if (opts.allowStaleProxy) {
                warn(`${msg}\nProceeding because --allow-stale-proxy / MDBG_ALLOW_STALE_PROXY=1 is set.`);
            } else {
                precondition(msg);
            }
        } else if (proxyCheck.baseRef) {
            const mode = proxyCheck.usedMetafile ? "verified via esbuild metafile" : "source fallback";
            console.log(`mcu-debug-proxy ${proxyVersion}: no shippable changes since ${proxyCheck.baseRef} (${mode}) — skipping.`);
        }
    }

    if (!mainPlan.changed && !proxyPlan.changed) {
        precondition(`Nothing to release: mcu-debug ${mainVersion} (${mainTag}) and mcu-debug-proxy ${proxyVersion} (${proxyTag}) are both already released on earlier commits.`);
    }

    const anyGhRelease = mainPlan.shouldReleaseGh || proxyPlan.shouldReleaseGh;
    const anyPublish = mainPlan.shouldPublish || proxyPlan.shouldPublish;
    if (!anyGhRelease && !anyPublish) {
        error(`Nothing to do: ${mainPlan.changed ? mainTag : proxyTag} is already released at HEAD and --publish was not given.`);
    }

    // Primary GitHub release tag: prefer `v<mainVersion>` whenever mcu-debug is releasing;
    // fall back to `proxy-v<proxyVersion>` for a rare proxy-only release.
    const ghReleaseTag = mainPlan.shouldReleaseGh ? mainTag : proxyTag;

    const mainChangelogPath = path.join(repoRoot, "packages/mcu-debug/CHANGELOG.md");
    const proxyChangelogPath = path.join(repoRoot, "packages/mcu-debug-proxy/CHANGELOG.md");
    const mainSection = mainPlan.changed ? extractChangelogSection(mainChangelogPath, mainVersion) : null;
    const proxySection = proxyPlan.changed ? extractChangelogSection(proxyChangelogPath, proxyVersion) : null;
    if (mainPlan.changed && !mainSection) {
        precondition(`packages/mcu-debug/CHANGELOG.md has no "## [v${mainVersion}]" section.`);
    }
    if (proxyPlan.changed && !proxySection) {
        precondition(`packages/mcu-debug-proxy/CHANGELOG.md has no "## [v${proxyVersion}]" section.`);
    }

    const changelogRel = mainPlan.changed ? "packages/mcu-debug/CHANGELOG.md" : "packages/mcu-debug-proxy/CHANGELOG.md";
    const changelogUrl = `https://github.com/mcu-debug/mcu-debug/blob/${ghReleaseTag}/${changelogRel}`;
    const bodyParts: string[] = [];
    const vsxAlso = opts.vsxAlso ? " and OpenVSX" : "";
    const links: string[] = [];
    if (mainPlan.changed) {
        links.push("- https://marketplace.visualstudio.com/items?itemName=mcu-debug.mcu-debug");
        links.push("- https://open-vsx.org/extension/mcu-debug/mcu-debug");
    }
    if (proxyPlan.changed) {
        links.push("- https://marketplace.visualstudio.com/items?itemName=mcu-debug.mcu-debug-proxy");
        links.push("- https://open-vsx.org/extension/mcu-debug/mcu-debug-proxy");
    }
    bodyParts.push(`This release is also available on the VSCode Marketplace${vsxAlso}.\n\n${links.join("\n")}\n`);
    if (mainSection) {
        bodyParts.push(mainSection);
    }
    if (proxySection && !mainSection) {
        bodyParts.push(proxySection);
    } else if (proxySection && mainSection) {
        bodyParts.push(`### MCU-Debug Proxy Server (${proxyVersion})\n\n${proxySection}`);
    }
    if (opts.notesPath) {
        bodyParts.push(fs.readFileSync(opts.notesPath, "utf8").trim());
    }
    bodyParts.push(`---\n\nSee the full [CHANGELOG.md](${changelogUrl}) for this release.`);
    const body = bodyParts.filter(Boolean).join("\n\n");

    // The release body always goes through a temp file, whether or not a notes file was given.
    const bodyPath = path.join(os.tmpdir(), `mcu-debug-release-notes-${ghReleaseTag}.md`);
    fs.writeFileSync(bodyPath, body + "\n");
    console.log(`\nGitHub release body for ${ghReleaseTag}:\n---\n${body}\n---`);

    for (const t of [mainPlan.shouldPushTag ? mainTag : null, proxyPlan.shouldPushTag ? proxyTag : null]) {
        if (t && capture(`git branch --list ${t}`) !== "") {
            warn(`A local branch is also named ${t}. Consider renaming it, e.g. git branch -m ${t} ${t}-prep`);
        }
    }

    const publishTargets: PublishTarget[] = [];
    const distDir = path.join(repoRoot, "dist");
    const mainVsix = path.join(distDir, `mcu-debug-${mainVersion}.vsix`);
    const proxyVsix = path.join(distDir, `mcu-debug-proxy-${proxyVersion}.vsix`);
    // Proxy first whenever both are publishing. See ordering rules in header comment.
    if (proxyPlan.shouldPublish) {
        publishTargets.push({ name: "mcu-debug-proxy", version: proxyVersion, vsix: proxyVsix, preRelease: proxyPreRelease });
    }
    if (mainPlan.shouldPublish) {
        publishTargets.push({ name: "mcu-debug", version: mainVersion, vsix: mainVsix, preRelease: mainPreRelease });
    }

    const ghAssets: string[] = [];
    if (mainPlan.shouldReleaseGh) {
        ghAssets.push(mainVsix);
    }
    if (proxyPlan.shouldReleaseGh) {
        ghAssets.push(proxyVsix);
    }

    // Token preflight happens before anything is published, so a missing PAT fails early
    // rather than after the proxy is already live and the main extension is not. The prompt
    // rejects empty input, so in a real run this only trips in a dry run (which never prompts).
    if (opts.doPublish && publishTargets.length > 0) {
        if (!vscePat) {
            const msg = "No VS Code Marketplace PAT was entered.";
            if (isDryRun) {
                warn(`${msg} (a real run prompts for it)`);
            } else {
                error(msg);
            }
        }
        const anyOvsxTarget = opts.vsxAlso && publishTargets.some((t) => !t.preRelease || opts.vsxForce);
        if (opts.vsxAlso && !anyOvsxTarget) {
            log("Note: skipping Open VSX — every target is a pre-release and Open VSX has no pre-release channel.");
        }
        if (anyOvsxTarget && !ovsxPat) {
            const msg = "No Open VSX PAT was entered, required by --vsx-also / --vsx-force.";
            if (isDryRun) {
                warn(`${msg} (a real run prompts for it)`);
            } else {
                error(msg);
            }
        }
    }

    log("Packaging extensions (npm run package)...");
    // The `npm run build` above already built the prod Rust binaries from this same HEAD.
    runCmd(["npm", "run", "package"], { MCU_DEBUG_RUST_PREBUILT: "1" });

    const requiredVsixs = Array.from(new Set([...publishTargets.map((t) => t.vsix), ...ghAssets]));
    const missingVsixs = requiredVsixs.filter((f) => !fs.existsSync(f));
    if (missingVsixs.length > 0) {
        const msg = `Expected VSIX files were not found in: ${distDir}\n${missingVsixs.map((f) => `  - ${f}`).join("\n")}`;
        if (isDryRun) {
            warn(`${msg}\n(expected in a dry run, since packaging was skipped)`);
        } else {
            error(msg);
        }
    } else if (requiredVsixs.length > 0) {
        console.log(`✓ Verified VSIX assets exist:\n${requiredVsixs.map((f) => `  - ${f}`).join("\n")}`);
    }

    if (opts.doPublish) {
        for (const target of publishTargets) {
            log(`Publishing ${target.name} (${target.version}) to the VS Code Marketplace...`);
            // --skip-duplicate makes publishing resumable and idempotent even if a prior run
            // landed one extension before failing on the next.
            const args = ["npx", "vsce", "publish", "--packagePath", target.vsix, "--skip-duplicate"];
            if (target.preRelease) {
                args.push("--pre-release");
            }
            runCmd(args, { VSCE_PAT: vscePat });
        }

        if (opts.vsxAlso) {
            for (const target of publishTargets) {
                if (target.preRelease && !opts.vsxForce) {
                    log(`Skipping Open VSX for ${target.name} (${target.version}) — pre-release.`);
                    continue;
                }
                log(`Publishing ${target.name} (${target.version}) to Open VSX...`);
                // --skip-duplicate: resumable, like the Marketplace loop above. No --pre-release:
                // pre-releases only reach this loop via --vsx-force, which publishes them as stable.
                runCmd(["npx", "ovsx", "publish", target.vsix, "--skip-duplicate"], { OVSX_PAT: ovsxPat });
            }
        }
    } else {
        log("Skipping marketplace publish (no --publish given).");
    }

    if (!anyGhRelease) {
        log(`[SUCCESS] Published ${publishTargets.map((t) => `${t.name}@${t.version}`).join(", ")}. Tag(s) and GitHub release were already in place.`);
        removeTempNotes(bodyPath);
        return;
    }

    const tagsToCreateAndPush = [
        { tag: mainTag, plan: mainPlan },
        { tag: proxyTag, plan: proxyPlan },
    ];
    for (const { tag, plan } of tagsToCreateAndPush) {
        if (plan.shouldTag) {
            log(`Creating git tag ${tag}...`);
            runCmd(["git", "tag", "-a", tag, "-m", `Release ${tag}`]);
        }
        if (plan.shouldPushTag) {
            log(`Pushing tag ${tag} to origin...`);
            // --no-verify: a tag push uploads no new code, so the pre-push hook's test run adds nothing,
            // and failing here strands a release that is already on the marketplace (see v0.1.18).
            runCmd(["git", "push", "--no-verify", "origin", `refs/tags/${tag}`]);
        }
    }

    log("Checking for GitHub CLI (gh) tool...");
    let hasGh = false;
    try {
        execSync("which gh", { stdio: "ignore" });
        hasGh = true;
    } catch {
        // gh not found
    }

    if (hasGh) {
        log(`Creating GitHub Release ${ghReleaseTag} using gh CLI...`);
        const ghArgs = ["gh", "release", "create", ghReleaseTag, ...ghAssets, "--title", ghReleaseTag, "--notes-file", bodyPath];
        runCmd(ghArgs);
        removeTempNotes(bodyPath);
        log(`[SUCCESS] Release ${ghReleaseTag} complete.`);
    } else {
        console.log("\n======================================================================");
        console.log(`[NOTICE] Git tag(s) pushed to origin successfully.`);
        console.log("However, the GitHub CLI (gh) tool was not found on your PATH.");
        console.log("To automatically create the GitHub release and upload the VSIX assets next time:");
        console.log("  1. Install GitHub CLI: brew install gh");
        console.log("  2. Authenticate:       gh auth login");
        console.log("\nFor this release, you can create it manually on GitHub's Web UI:");
        console.log(`  https://github.com/mcu-debug/mcu-debug/releases/new?tag=${ghReleaseTag}`);
        console.log("And upload the following files from your local ./dist directory:");
        for (const asset of ghAssets) {
            console.log(`  - ${path.relative(repoRoot, asset)}`);
        }
        console.log("======================================================================");
    }
}

// Importing this module (e.g. to exercise the exported helpers) must never start a release.
if (import.meta.main) {
    main().catch((e: unknown) => error(errorMessage(e)));
}
