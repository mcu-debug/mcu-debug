/*
 * Release driver for the mcu-debug monorepo.
 *
 *   node scripts/prepare-release.js <notes.md> [--publish] [--vsx-also] [--dryrun]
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
 * Tokens are passed through the environment (VSCE_PAT / OVSX_PAT), never on the command
 * line, so they cannot leak into --dryrun output or another user's `ps`.
 */

const { execSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { checkProxyChanges } = require("./check-proxy-changes");

let isDryRun = false;

function log(msg) {
    console.log(`\n==> ${msg}`);
}

function warn(msg) {
    console.warn(`[WARN] ${msg}`);
}

function error(msg) {
    console.error(`\n[ERROR] ${msg}`);
    process.exit(1);
}

/** Read-only command whose output we need. Always runs, even in a dry run. */
function capture(cmd) {
    return execSync(cmd).toString().trim();
}

/**
 * A command with side effects. In a dry run it is printed and skipped.
 * `extraEnv` keeps secrets out of argv.
 */
function runCmd(args, extraEnv) {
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
function compareVersions(a, b) {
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
function parseHeadingRange(inner) {
    const found = [...inner.matchAll(/v?-?(\d+)\.(\d+)\.(\d+)/g)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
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
function extractChangelogSection(changelogPath, version) {
    if (!fs.existsSync(changelogPath)) {
        return null;
    }
    const lines = fs.readFileSync(changelogPath, "utf8").split("\n");
    const exactRe = new RegExp(`^##\\s+\\[?v?${version.replace(/\./g, "\\.")}\\]?`);
    const parsed = version.match(/^(\d+)\.(\d+)\.(\d+)/);
    const target = parsed ? [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])] : null;

    const start = lines.findIndex((line) => {
        if (!/^##\s/.test(line)) {
            return false;
        }
        const inner = line.match(/^##\s+\[([^\]]+)\]/);
        const range = inner && target ? parseHeadingRange(inner[1]) : null;
        if (range) {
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

function usage(code) {
    console.log("Usage: node scripts/prepare-release.js [path-to-release-notes.md] [options]");
    console.log("");
    console.log("  If no notes file is given, the section for the current version is taken from");
    console.log("  packages/mcu-debug/CHANGELOG.md.");
    console.log("");
    console.log("  --publish     Also publish both extensions to the VS Code Marketplace.");
    console.log("                Without this, only package + tag + GitHub release are done.");
    console.log("  --vsx-also    Additionally publish to Open VSX. Ignored for pre-releases.");
    console.log("  --vsx-force   Additionally publish to Open VSX. pre-releases flag ignored.");
    console.log("  --allow-stale-proxy  Proceed even if mcu-debug-proxy has unreleased changes since its last tag.");
    console.log("  --dryrun      Print every mutating command instead of running it.");
    console.log("  -h, --help    Show this help.");
    console.log("");
    console.log("Environment (only needed with --publish):");
    console.log("  VSCE_MD       Personal Access Token for the VS Code Marketplace.");
    console.log("  OPEN_VSX_PAT  Personal Access Token for Open VSX (with --vsx-also).");
    console.log("  MDBG_ALLOW_STALE_PROXY=1  Same as --allow-stale-proxy (useful with `npm run publish`).");
    process.exit(code);
}

function parseArgs() {
    const opts = {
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
                break;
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
    return opts;
}

/** Shared convention with package-extensions.sh: odd minor version means pre-release. */
function isPreRelease(version) {
    return parseInt(version.split(".")[1], 10) % 2 === 1;
}

function readVersion(pkgRelPath) {
    const pkgPath = path.join(__dirname, "..", pkgRelPath);
    if (!fs.existsSync(pkgPath)) {
        error(`Could not find ${pkgRelPath} at: ${pkgPath}`);
    }
    const version = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
    if (!version) {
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
function planExtensionActions(tagState, doPublish) {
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

function inspectTagState(tag, headCommit, precondition) {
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
        precondition(`Failed to check remote tags for ${tag}: ${e.message}`);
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
function wasProxyReleasedUnderLegacyTag(proxyVersion, headCommit) {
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

function main() {
    const opts = parseArgs();

    if (isDryRun) {
        console.log("*** DRY RUN — no command with side effects will be executed ***");
    }

    if (!fs.existsSync("packages/mcu-debug/package.json")) {
        error("packages/mcu-debug/package.json not found.\nYou must run this script from the root of the repository.");
    }

    let notesPath = null;
    let notesAreTemporary = false;
    if (opts.notesPath) {
        notesPath = path.resolve(opts.notesPath);
        if (!fs.existsSync(notesPath)) {
            error(`Release notes file not found: ${notesPath}`);
        }
        if (!fs.readFileSync(notesPath, "utf8").trim()) {
            error(`Release notes file is empty: ${notesPath}`);
        }
    }

    // A dry run is a rehearsal, so preconditions that the user is expected to satisfy later
    // (clean tree, pushed branch, unused tag) are reported but do not stop the preview. In a
    // real run they are hard errors.
    const precondition = (msg) => (isDryRun ? warn(`${msg} (would abort a real run)`) : error(msg));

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
            error(`Build failed. Aborting release. ${e.message}`);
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
        precondition(`Could not compare against origin/${currentBranch}: ${e.message}`);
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
            const fileList = proxyCheck.changedFiles.map((f) => `  - ${f}`).join("\n");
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

    const mainChangelogPath = path.join(__dirname, "../packages/mcu-debug/CHANGELOG.md");
    const proxyChangelogPath = path.join(__dirname, "../packages/mcu-debug-proxy/CHANGELOG.md");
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
    const bodyParts = [];
    const vsxAlso = opts.vsxAlso ? " and OpenVSX" : "";
    const links = [];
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
    if (notesPath) {
        bodyParts.push(fs.readFileSync(notesPath, "utf8").trim());
    }
    bodyParts.push(`---\n\nSee the full [CHANGELOG.md](${changelogUrl}) for this release.`);
    const body = bodyParts.filter(Boolean).join("\n\n");

    notesPath = path.join(os.tmpdir(), `mcu-debug-release-notes-${ghReleaseTag}.md`);
    fs.writeFileSync(notesPath, body + "\n");
    notesAreTemporary = true;
    console.log(`\nGitHub release body for ${ghReleaseTag}:\n---\n${body}\n---`);

    for (const t of [mainPlan.shouldPushTag ? mainTag : null, proxyPlan.shouldPushTag ? proxyTag : null].filter(Boolean)) {
        if (capture(`git branch --list ${t}`) !== "") {
            warn(`A local branch is also named ${t}. Consider renaming it, e.g. git branch -m ${t} ${t}-prep`);
        }
    }

    const publishTargets = [];
    const distDir = path.join(__dirname, "../dist");
    const mainVsix = path.join(distDir, `mcu-debug-${mainVersion}.vsix`);
    const proxyVsix = path.join(distDir, `mcu-debug-proxy-${proxyVersion}.vsix`);
    // Proxy first whenever both are publishing. See ordering rules in header comment.
    if (proxyPlan.shouldPublish) {
        publishTargets.push({ name: "mcu-debug-proxy", version: proxyVersion, vsix: proxyVsix, preRelease: proxyPreRelease });
    }
    if (mainPlan.shouldPublish) {
        publishTargets.push({ name: "mcu-debug", version: mainVersion, vsix: mainVsix, preRelease: mainPreRelease });
    }

    const ghAssets = [];
    if (mainPlan.shouldReleaseGh) {
        ghAssets.push(mainVsix);
    }
    if (proxyPlan.shouldReleaseGh) {
        ghAssets.push(proxyVsix);
    }

    // Token preflight happens before anything is published, so a missing PAT fails early
    // rather than after the proxy is already live and the main extension is not.
    let vscePat = "";
    let ovsxPat = "";
    if (opts.doPublish && publishTargets.length > 0) {
        vscePat = process.env.VSCE_MD || "";
        if (!vscePat) {
            const msg = "Environment variable VSCE_MD not set. It must contain the VS Code Marketplace PAT.";
            if (isDryRun) {
                warn(`${msg} (publish would fail here)`);
            } else {
                error(msg);
            }
        }
        const anyOvsxTarget = opts.vsxAlso && publishTargets.some((t) => !t.preRelease || opts.vsxForce);
        if (opts.vsxAlso && !anyOvsxTarget) {
            log("Note: skipping Open VSX — every target is a pre-release and Open VSX has no pre-release channel.");
        }
        if (anyOvsxTarget) {
            ovsxPat = process.env.OPEN_VSX_PAT || "";
            if (!ovsxPat) {
                const msg = "Environment variable OPEN_VSX_PAT not set, required by --vsx-also.";
                if (isDryRun) {
                    warn(`${msg} (publish would fail here)`);
                } else {
                    error(msg);
                }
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
        if (notesAreTemporary && !isDryRun) {
            try {
                fs.unlinkSync(notesPath);
            } catch (e) {
                // Best effort; it lives in the temp dir.
            }
        }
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
    } catch (e) {
        // gh not found
    }

    if (hasGh) {
        log(`Creating GitHub Release ${ghReleaseTag} using gh CLI...`);
        const ghArgs = ["gh", "release", "create", ghReleaseTag, ...ghAssets, "--title", ghReleaseTag, "--notes-file", notesPath];
        runCmd(ghArgs);
        if (notesAreTemporary && !isDryRun) {
            try {
                fs.unlinkSync(notesPath);
            } catch (e) {
                // Best effort; it lives in the temp dir.
            }
        }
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
            console.log(`  - ${path.relative(path.join(__dirname, ".."), asset)}`);
        }
        console.log("======================================================================");
    }
}

if (require.main === module) {
    main();
}

// Exported so release helpers can be exercised on their own. Requiring this file must
// never start a release, hence the guard above.
module.exports = { extractChangelogSection, parseHeadingRange, compareVersions, planExtensionActions };
