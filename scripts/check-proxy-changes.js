/*
 * Detects whether `packages/mcu-debug-proxy` has any shippable changes since its last
 * release tag (`proxy-v<version>`, or legacy `v<version>`).
 *
 * Uses `packages/mcu-debug-proxy/dist/metafile.json` (emitted by esbuild) to trace the
 * exact inputs bundled into `dist/extension.js` — including whichever `@mcu-debug/shared`
 * source files were compiled into the bundle — while ignoring `devDependencies`/`scripts`-only
 * edits in `package.json`, unit tests, and `CHANGELOG.md`.
 *
 * Standalone usage:
 *   node scripts/check-proxy-changes.js [--strict]
 */

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

function toPosix(p) {
    return p.split(path.sep).join("/");
}

function git(repoRoot, args) {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
}

function tagExists(repoRoot, tag) {
    return git(repoRoot, ["tag", "-l", tag]) === tag;
}

/**
 * Resolve the last release tag covering `proxyVersion`:
 *   1. `proxy-v<proxyVersion>` (decoupled release tag)
 *   2. legacy `v<proxyVersion>` if that tag shipped `packages/mcu-debug-proxy/package.json` at `proxyVersion`
 */
function resolveProxyBaseTag(repoRoot, proxyVersion, proxyTag = `proxy-v${proxyVersion}`) {
    if (tagExists(repoRoot, proxyTag)) {
        return proxyTag;
    }
    const legacyTag = `v${proxyVersion}`;
    if (tagExists(repoRoot, legacyTag)) {
        try {
            const raw = git(repoRoot, ["show", `refs/tags/${legacyTag}:packages/mcu-debug-proxy/package.json`]);
            if (JSON.parse(raw).version === proxyVersion) {
                return legacyTag;
            }
        } catch {
            // ignore
        }
    }
    return null;
}

/**
 * Strip non-runtime fields (`devDependencies`, `scripts`) from a package.json object so
 * routine dev-tooling bumps (Dependabot updating prettier/@types/esbuild) do not trigger
 * a false positive for shipping `mcu-debug-proxy`.
 */
function stripNonShippedPkgFields(rawJson) {
    const obj = JSON.parse(rawJson);
    delete obj.devDependencies;
    delete obj.scripts;
    return JSON.stringify(obj);
}

function shippedPackageJsonChanged(repoRoot, baseRef, relPath) {
    try {
        const oldRaw = git(repoRoot, ["show", `${baseRef}:${relPath}`]);
        const newRaw = git(repoRoot, ["show", `HEAD:${relPath}`]);
        return stripNonShippedPkgFields(oldRaw) !== stripNonShippedPkgFields(newRaw);
    } catch {
        // File added/deleted or unparseable: conservatively treat as changed.
        return true;
    }
}

/**
 * Collect exact repo-relative files and directory prefixes that affect the packaged
 * `mcu-debug-proxy` VSIX.
 */
function collectTrackedInputs(repoRoot) {
    const proxyDir = path.join(repoRoot, "packages", "mcu-debug-proxy");
    const metafilePath = path.join(proxyDir, "dist", "metafile.json");

    const exactFiles = new Set(["packages/mcu-debug-proxy/package.json", "packages/mcu-debug-proxy/esbuild.js", "packages/mcu-debug-proxy/.vscodeignore", "packages/mcu-debug-proxy/README.md"]);
    const prefixes = ["packages/mcu-debug-proxy/images/"];

    let usedMetafile = false;
    if (fs.existsSync(metafilePath)) {
        usedMetafile = true;
        const metafile = JSON.parse(fs.readFileSync(metafilePath, "utf8"));
        const inputs = Object.keys(metafile.inputs || {});
        for (const inputKey of inputs) {
            // esbuild keys can carry a namespace prefix (e.g. "file:") or be relative to proxyDir.
            if (inputKey.includes(":") && !path.isAbsolute(inputKey)) {
                continue;
            }
            const absInput = path.resolve(proxyDir, inputKey);
            const relInput = toPosix(path.relative(repoRoot, absInput));
            if (relInput.startsWith("node_modules/") || relInput.includes("/node_modules/")) {
                exactFiles.add("package-lock.json");
                continue;
            }
            if (relInput.startsWith("packages/shared/lib/")) {
                exactFiles.add("packages/shared/esbuild.js");
                exactFiles.add("packages/shared/package.json");
                const mapPath = `${absInput}.map`;
                if (fs.existsSync(mapPath)) {
                    const map = JSON.parse(fs.readFileSync(mapPath, "utf8"));
                    const mapDir = path.dirname(absInput);
                    for (const src of map.sources || []) {
                        const absSrc = path.resolve(mapDir, src);
                        const relSrc = toPosix(path.relative(repoRoot, absSrc));
                        if (!relSrc.startsWith("..")) {
                            exactFiles.add(relSrc);
                        }
                    }
                } else {
                    prefixes.push("packages/shared/src/");
                }
                continue;
            }
            if (!relInput.startsWith("..")) {
                exactFiles.add(relInput);
            }
        }
    } else {
        prefixes.push("packages/mcu-debug-proxy/src/");
        prefixes.push("packages/shared/src/");
        exactFiles.add("packages/shared/esbuild.js");
        exactFiles.add("packages/shared/package.json");
    }

    return { usedMetafile, exactFiles, prefixes };
}

function isIgnoredFile(relPath) {
    return relPath.startsWith("packages/mcu-debug-proxy/src/test/") || relPath === "packages/mcu-debug-proxy/CHANGELOG.md";
}

/**
 * Inspect git diff between the last released proxy tag and HEAD.
 *
 * @param {{ repoRoot?: string, proxyVersion?: string, proxyTag?: string }} [options]
 */
function checkProxyChanges({ repoRoot = path.resolve(__dirname, ".."), proxyVersion, proxyTag } = {}) {
    if (!proxyVersion) {
        const pkgPath = path.join(repoRoot, "packages", "mcu-debug-proxy", "package.json");
        proxyVersion = JSON.parse(fs.readFileSync(pkgPath, "utf8")).version;
    }
    const baseRef = resolveProxyBaseTag(repoRoot, proxyVersion, proxyTag);
    if (!baseRef) {
        return { proxyVersion, baseRef: null, usedMetafile: false, changedFiles: [], ignoredPkgJsonOnly: [] };
    }

    const { usedMetafile, exactFiles, prefixes } = collectTrackedInputs(repoRoot);
    const diffOut = git(repoRoot, ["diff", "--name-only", `${baseRef}..HEAD`]);
    const allChanged = diffOut ? diffOut.split("\n").filter(Boolean) : [];

    const changedFiles = [];
    const ignoredPkgJsonOnly = [];

    for (const file of allChanged) {
        if (isIgnoredFile(file)) {
            continue;
        }
        const matched = exactFiles.has(file) || prefixes.some((p) => file.startsWith(p));
        if (!matched) {
            continue;
        }
        if (file === "packages/mcu-debug-proxy/package.json" || file === "packages/shared/package.json") {
            if (!shippedPackageJsonChanged(repoRoot, baseRef, file)) {
                ignoredPkgJsonOnly.push(file);
                continue;
            }
        }
        changedFiles.push(file);
    }

    return { proxyVersion, baseRef, usedMetafile, changedFiles, ignoredPkgJsonOnly };
}

module.exports = { checkProxyChanges };

if (require.main === module) {
    const strict = process.argv.includes("--strict");
    const result = checkProxyChanges();
    if (!result.baseRef) {
        console.log(`mcu-debug-proxy ${result.proxyVersion}: no existing release tag yet (ready for new release).`);
        process.exit(0);
    }
    const mode = result.usedMetafile ? "esbuild metafile" : "source fallback (run build for exact metafile)";
    if (result.changedFiles.length === 0) {
        console.log(`mcu-debug-proxy ${result.proxyVersion}: no shippable changes since ${result.baseRef} [${mode}].`);
        if (result.ignoredPkgJsonOnly.length > 0) {
            console.log(`  (ignored devDependencies/scripts-only changes in: ${result.ignoredPkgJsonOnly.join(", ")})`);
        }
        process.exit(0);
    }
    console.log(`mcu-debug-proxy ${result.proxyVersion}: ${result.changedFiles.length} shippable file(s) changed since ${result.baseRef} [${mode}]:`);
    for (const f of result.changedFiles) {
        console.log(`  - ${f}`);
    }
    if (strict) {
        process.exit(1);
    }
}
