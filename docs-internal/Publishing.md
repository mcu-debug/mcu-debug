# Publishing mcu-debug

How releases actually get out the door. Most of this is not recoverable from the code, and a
couple of the rules exist because of things that went wrong on other extensions.

Driver script: `scripts/prepare-release.mts`. Packaging: `scripts/package-extensions.sh`.

---

## Commands

```bash
# Rehearse. Prints every mutating command, runs none of them.
npm run publish:dryrun -- release-notes.md

# Package + tag + GitHub release, no marketplace publish.
npm run release -- release-notes.md

# The real thing: marketplace publish, then tag, then GitHub release.
npm run publish -- release-notes.md

# ...and Open VSX too (silently skipped for pre-releases; see below).
npm run publish -- release-notes.md --vsx-also
```

A release notes file is required — it becomes the body of the GitHub release.

**Publishing to a marketplace cannot be undone.** Dry-run first. A dry run tolerates a dirty
tree, an unpushed branch and an existing tag, reporting each as a warning, so you can rehearse
mid-work; a real run treats all three as hard errors.

## Tokens

| Variable       | Used for                    |
| -------------- | --------------------------- |
| `VSCE_MD`      | VS Code Marketplace PAT      |
| `OPEN_VSX_PAT` | Open VSX PAT (`--vsx-also`) |

Both are passed to the child process through the environment, never on the command line, so
they cannot appear in `--dryrun` output or in another user's `ps`.

## Version convention: odd minor = pre-release

`0.1.x`, `0.3.x` are pre-releases. `0.2.x`, `0.4.x` are stable. This is forced on us: the
Marketplace does not support semver pre-release tags, only `major.minor.patch`, and a
pre-release and a stable release cannot share a version number.

Both `package-extensions.sh` and `prepare-release.mts` derive this from each extension's own
`package.json` independently (`packages/mcu-debug/package.json` and
`packages/mcu-debug-proxy/package.json`), so `npm run package` on its own produces correctly-marked
VSIX files even when the two extensions are on different versions.

The `--pre-release` flag is baked in at **package** time, not publish time. Packaging without it
and then publishing produces a *stable* release no matter what the version number says.

Open VSX has no pre-release channel, so `--vsx-also` is ignored for pre-releases rather than
publishing a pre-release as though it were stable.

**GitHub releases are deliberately not marked as pre-releases**, even when the Marketplace
publish is. GitHub defines `/releases/latest` as the newest *non*-prerelease release and offers
no "latest pre-release" equivalent, so marking ours would pin Latest to the last unmarked release
(`v0.1.11`) until an even-minor stable ships — a stale answer that looks like a correct one.
Every release the script creates is the current build. For the occasional build that should not
be treated that way, tick the pre-release box by hand on the GitHub release page.

Revisit this once there is a stable release to anchor Latest, or once we know how people
actually consume these.

## Independent proxy versioning & changelog sections

`mcu-debug-proxy` is a pure-TypeScript UI shim versioned independently from `mcu-debug` (see
[Proxy-Versioning-Plan.md](./Proxy-Versioning-Plan.md)). `prepare-release.mts` checks each extension
against its own release tag:

- `mcu-debug` -> `v<mainVersion>`
- `mcu-debug-proxy` -> `proxy-v<proxyVersion>` (plus legacy `v<proxyVersion>` detection for pre-decoupling releases)

Only extensions whose version has **not yet been released** require a changelog entry, get published
to the Marketplace / Open VSX, get tagged, and get attached to the GitHub release:

- When only `mcu-debug` bumped (the normal case): only `packages/mcu-debug/CHANGELOG.md` needs an
  entry for `v<mainVersion>`, and `mcu-debug-proxy` is skipped completely.
- When both bumped (e.g. a proxy command contract update): both changelogs are checked,
  `mcu-debug-proxy` publishes **first**, then `mcu-debug`.
- When only `mcu-debug-proxy` bumped: only `packages/mcu-debug-proxy/CHANGELOG.md` is checked and
  becomes the GitHub release body under `proxy-v<proxyVersion>`.

A missing changelog section for an extension being released is a **warning in a dry run and an
error in a real run** — deliberately, so the rehearsal still completes while the real thing stops
and makes you write the entry.

Range headings (e.g. `## [v0.1.18 - v0.1.25]`) are still supported by the changelog extractor for
historical entries.

## Order: proxy first (when both ship), then main

When both extensions are being released together, `prepare-release.mts` publishes `mcu-debug-proxy`
before `mcu-debug`. Two reasons:

1. **Minimum version availability at install time.** The proxy is *no longer* in
   `extensionDependencies` (removed in v0.1.15 because workspace-side dependencies cannot be
   satisfied by a UI-side extension in remote windows). Ordering still matters whenever `mcu-debug`
   bumps `MIN_PROXY_VERSION`: publishing the proxy first ensures the required proxy version is
   already live in the Marketplace before `mcu-debug` asks users to update to it.

   `extensionDependencies` itself still exists and still lists the four workspace-side companions
   (`debug-tracker-vscode`, `memory-view`, `rtos-views`, `peripheral-viewer`), so the
   "dependency must already exist in the Marketplace" rule below continues to apply to those.
2. **Blast radius.** A *first* publish of a new extension ID is where Marketplace verification
   is most likely to flag something. Publishing the proxy first makes it the canary — if
   verification objects, it objects to the proxy while the main listing is untouched.

Both `vsce publish` and `ovsx publish` pass `--skip-duplicate`, so re-running after a partial
failure is safe and idempotent. Marketplace publish also happens **before** git tagging, so a failed
publish does not leave a tag and GitHub release pointing at a version that never shipped.

We publish the exact VSIX files that `npm run package` produced and that get attached to the
GitHub release, via `vsce publish --packagePath`. Letting `vsce` rebuild during publish would
ship bits that nobody tested and that differ from the GitHub assets.

## Bootstrapping a brand-new extension ID (one time only)

Do **not** publish a new extension that is named as a dependency of another extension in the
same release. It cannot resolve, and it puts dependency resolution and identity verification in
the same submission.

Instead:

1. Publish both extensions **without the new dependency** — that is, leave the new extension out
   of the other's `extensionDependencies`. Existing, already-published dependencies stay; only
   the not-yet-published one is omitted.
2. Wait for both to be accepted and resolvable in the Marketplace.
3. *Then* add the dependency and cut a normal release of the main extension.

This is once per new extension ID, not once per release.

> As of this writing, `packages/mcu-debug` declares four dependencies —
> `debug-tracker-vscode`, `memory-view`, `rtos-views`, `peripheral-viewer` — all already
> published. `mcu-debug-proxy` is the one that has not shipped yet, so it is the only one to
> omit during bootstrap. Do not strip the other four.

## Marketplace verification

First publishes get flagged for impersonation. This has happened to us: an extension was
banned, the publishing **user account** was banned along with it, there was no conversational
support channel, and it took over a month to resolve via Microsoft sales/IT. Assume there is no
human in the loop and no fast appeal.

What reduces the risk:

- Publish under the established `mcu-debug` publisher, which has history. A brand-new publisher
  shipping something resembling an existing name is the pattern that trips the heuristic.
- Keep `displayName`, `description`, `icon`, `categories` and `repository` filled in on every
  extension. A sparse listing looks like a low-effort upload to a classifier.
- A **verified publisher** badge (DNS TXT record on a domain you control) is the strongest
  signal available. A `github.io` subdomain does not qualify.

Note there is a fork of this project on the Marketplace (`mcu-ai-debug`). Its listing resembles
ours by construction, which means a naive similarity check could read the original as the
impersonator. Our defenses are publisher history and chronology.

## `extensionKind` and where things install

`packages/mcu-debug` is `["workspace"]`; `packages/mcu-debug-proxy` is `["ui"]`. In a
WSL/Docker/SSH setup VS Code copies only the workspace-kind extension into the remote, leaving
the proxy on the host — which is correct, because **the host is where the probe is**, and the
proxy has to run next to the probe. Do not "fix" this to match intuition; see the terminology
inversion section in [AGENTS.md](../AGENTS.md).

## Preconditions enforced by the script

- Run from the repo root.
- Release notes file exists and is non-empty.
- `npm run build` succeeds. Build runs **before** the clean-tree check on purpose: `build` runs
  `version:sync`, so building first catches uncommitted version churn.
- Working tree clean, local branch in sync with origin.
- `packages/mcu-debug/package.json` and `packages/mcu-debug-agent/Cargo.toml` versions match (via `sync-versions.js`).
- At least one of `mcu-debug` (`v<mainVersion>`) or `mcu-debug-proxy` (`proxy-v<proxyVersion>`) has an unreleased version (or is resuming `--publish` at an already-tagged HEAD).
- Every extension being released has a matching changelog section in its `CHANGELOG.md`.
- Every VSIX being released exists in `dist/` after packaging.
