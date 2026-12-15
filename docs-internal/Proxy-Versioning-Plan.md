# Proxy Extension Versioning & Remote-to-UI Agent Provisioning — Design & Plan

**Status:** Approved design, ready to implement in phases. 2026-12-15.
**Goal:** Eliminate `mcu-debug` / `mcu-debug-proxy` version-skew failures in VS Code Remote topologies (WSL, Dev Containers, Remote-SSH) by making `mcu-debug-proxy` a pure-TypeScript UI shim and having `mcu-debug` push its own matching `mcu-debug-agent` binary to the Probe Host on demand.
**Builds on:** [Proxy-Plan.md](./Proxy-Plan.md), [Singleton-Tier1-Plan.md](./Singleton-Tier1-Plan.md), and [CLI-Proxy-Provisioning.md](./CLI-Proxy-Provisioning.md).

---

## 1. Problem & Background

Today, both `mcu-debug` (~13 MB VSIX) and `mcu-debug-proxy` (~11.4 MB VSIX) bundle identical copies of all five platform builds of `mcu-debug-agent` (4.3–5.3 MB each) and are pinned to lockstep versions via `scripts/sync-versions.js`.

In practice, this creates a recurring failure mode whenever a new release ships:

- **Asymmetric VS Code auto-updates:** In VS Code Remote setups (WSL, Dev Containers, Remote-SSH), VS Code updates the local UI extension (`mcu-debug-proxy`, `extensionKind: ["ui"]`) promptly, while the remote workspace extension (`mcu-debug`, `extensionKind: ["workspace"]`) lags behind unpredictably until the remote window is manually updated or reloaded.
- **Forced user intervention:** Because `activate-proxy.ts` checks exact version equality (`proxyVersion !== ourVersion`) and the remote side cannot update itself, users hit version-mismatch warnings even though nothing is broken on their machine.
- **Unversioned Rust wire protocol:** The Funnel Protocol (`ControlRequest` / `ControlResponse` / `ProxyServerEvents`) and admin replies still evolve roughly every other release. Exact version matching was what let us avoid maintaining cross-version wire compatibility—but coupling it to `mcu-debug-proxy` meant every Rust change forced a synchronized release of two extensions.

### Key facts confirmed from the codebase

1. **Local (non-remote) sessions never use `mcu-debug-proxy`:** In a non-remote window, `mcu-debug` spawns `bin/mcu-debug-agent` from its own extension directory directly (`activate-proxy.ts`).
2. **Universal VSIX is here to stay:** At ~13 MB total for all five platforms (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `win32-x64`), `mcu-debug` does not need platform-specific Marketplace VSIXs for the foreseeable future. Every remote `mcu-debug` installation already has the Probe Host's native binary on disk inside its own `bin/<platform>-<arch>/`.
3. **Standalone CLI / WSL is unaffected:** `startProxyServerFromWsl()` invokes `%USERPROFILE%\.mcu-debug\bin\mcu-debug.cmd` directly (not `mcu-debug-proxy/bin/`), and `proxyServerCommand()` routes through `mcu-debug`'s URI handler.
4. **Why "proxy runs local `mcu-debug`'s binary on disk" was rejected:** Because `mcu-debug` has `"extensionKind": ["workspace"]`, VS Code installs it *only* on the remote side in remote windows—it is not installed on the local Probe Host at all. Scanning `~/.vscode/extensions/` would also break on VS Code Insiders, Cursor, Antigravity, Windsurf, VSCodium, and Theia, and even a dual-installed `mcu-debug` would still drift between local and remote.
5. **Signing / Gatekeeper note:** Neither the VS Code Marketplace nor Open VSX Apple-notarizes or Authenticode-signs native binaries inside a VSIX (only the `.vsix` container is signed for VS Code's installer integrity check). macOS Gatekeeper does not quarantine Electron-downloaded VSIXs and `rustc` ad-hoc signs arm64 Mach-O binaries, so moving where the binary is stored does not change OS signing behavior.
6. **Why "keep binaries in both + `MIN_PROXY_VERSION`" was rejected:** Since the Funnel Protocol still changes every ~2 releases, keeping binaries in both extensions would either force backward/forward protocol compatibility work on every Rust change or bring back the exact same mismatch errors whenever a breaking change lands.

---

## 2. Target Architecture & Decisions

### 2.1 Pure-TS `mcu-debug-proxy` + Remote-to-UI Binary Push

- **`mcu-debug` is the single source of truth** for `mcu-debug-agent` binaries (universal VSIX with all 5 platforms).
- **`mcu-debug-proxy` becomes pure TypeScript** (~100 KB VSIX, no `bin/` folder, no Rust build step, no `check-release-bins.js`).
- **`mcu-debug-proxy` is versioned independently** (hand-edited in `packages/mcu-debug-proxy/package.json`, decoupled from `scripts/sync-versions.js`).
  - `scripts/sync-versions.js` continues keeping `packages/mcu-debug/package.json` and `packages/mcu-debug-agent/Cargo.toml` in lockstep.
  - The first pure-TS `mcu-debug-proxy` release MUST use a version strictly higher than `0.2.1` with an **even minor** (e.g. `0.4.0` or `1.0.0`) so `package-extensions.sh` packages it as a stable release rather than `--pre-release`.
  - `mcu-debug` enforces `compareVersions(proxyVersion, MIN_PROXY_VERSION) >= 0` instead of exact version equality. `MIN_PROXY_VERSION` only bumps in the rare event the small VS Code command contract between `mcu-debug` and `mcu-debug-proxy` changes incompatibly.

### 2.2 Storage Layout & Hash Strategy on the Probe Host

Pushed binaries live in a visible, user-inspectable location on the Probe Host:

```text
~/.mcu-debug/bin/agents/
└── <version>/
    └── mcu-debug-agent[.exe]
```

- **Why `~/.mcu-debug/bin/agents/<version>/`:**
  - Visible and easy for users to inspect or clean up when troubleshooting (unlike opaque `globalStorageUri` directories).
  - Shared across IDEs (VS Code, Antigravity, Cursor, Theia) on the same Probe Host so switching editors does not re-transfer the binary.
  - Kept under `agents/<version>/` so it never collides with `~/.mcu-debug/bin/mcu-debug-agent` (used by raw SSH `type: "ssh"` and standalone WSL CLI).
- **Fixed per-version path (no hash in the directory name):**
  - `singleton::decide_handover()` compares `running_exe.path != challenger_exe.path` when version and git commit match; a hash in the path would break same-commit dev rebuild handovers (`Handover::Reuse`). Keeping the path fixed per `<version>` preserves automatic `UpgradeByExe` on macOS/Linux.
- **Single SHA-256 hash everywhere:**
  - `mcu-debug` computes the full SHA-256 hex digest of `bin/<platform>-<arch>/mcu-debug-agent[.exe]` (cached in-memory for the session).
  - Used for both cache validation (`hasAgent`) and upload integrity verification (`deployAgentCommit`).
- **Cache pruning:**
  - After committing a new binary, keep the newest 2–3 `<version>` directories under `~/.mcu-debug/bin/agents/` (by mtime) and best-effort delete older ones, ignoring `EBUSY`/`EPERM` on Windows if a daemon is still executing from one.

### 2.3 Dev (F5) Workflow

- Same shutdown-and-restart mechanism as today when developing locally.
- If the local binary bytes have not changed, SHA-256 matches immediately -> 0 ms cache hit, no transfer, existing daemon reused.
- If rebuilt on the same version (`0.2.1`), SHA-256 differs -> binary is pushed and atomically renamed into `~/.mcu-debug/bin/agents/0.2.1/mcu-debug-agent[.exe]`.
  - On Windows, a running `.exe` locks rename-over (`EBUSY`/`EPERM`): on same-version replacement, the proxy drains/shuts down the running dev instance first and retries the rename. (Normal version bumps land in a brand-new `<version>` directory and never hit a Windows file lock.)

### 2.4 Mixed-Version Coexistence & `protocol_version`

Add a small integer `FUNNEL_PROTOCOL_VERSION` (starting at `1`, bumped only on genuinely breaking Funnel Protocol changes) to Rust's `Endpoint`, `DiscoveryLine`, and `StatusInfo` (with `#[serde(default)]` for backward compatibility, exported to TS via `ts-rs`).

Behavior matrix when remote `mcu-debug` launches:

| Probe Host daemon state | What happens |
| --- | --- |
| No daemon running | Remote ensures its own `<version>` binary is cached and launches it. Works with zero warnings even if remote lags the Marketplace. |
| Older daemon running (`running < ours`) | `decide_handover` returns `UpgradeByVersion`; old daemon drains active sessions and exits, new daemon takes over immediately. |
| Same version running (`running == ours`) | Reused (or `UpgradeByBuild` / `UpgradeByExe` in dev). Executable path differences (VS Code install vs `~/.mcu-debug/bin/agents/<version>/`) are harmless when versions match. |
| Newer daemon running (`running > ours`) | `decide_handover` returns `Handover::Reuse` and reports `version` + `protocol_version`. If `protocol_version` differs: fail/warn clearly asking the user to update the remote `mcu-debug` extension (or wait for the other session / run `mcu-debug proxy --shutdown`). If `protocol_version` matches: proceed with a non-blocking prompt suggesting updating the remote extension. |

---

## 3. Command Contract (`mcu-debug-proxy.*`)

All commands remain registered by `mcu-debug-proxy` on the UI Extension Host:

| Command | Arguments | Return Value | Notes |
| --- | --- | --- | --- |
| `mcu-debug-proxy.ping` | none | `{ version: string, platform: NodeJS.Platform, arch: string }` | Backward-compatible superset of `{ version }`. |
| `mcu-debug-proxy.hasAgent` | `{ version: string, sha256: string }` | `{ present: boolean, path?: string }` | Checks `~/.mcu-debug/bin/agents/<version>/mcu-debug-agent[.exe]` and verifies its SHA-256 matches `sha256`. |
| `mcu-debug-proxy.deployAgentBegin` | `{ version: string, sha256: string, encoding: "gzip", totalBytes: number }` | `{ uploadId: string }` | Opens a staged temp upload in `~/.mcu-debug/bin/agents/.tmp/`. |
| `mcu-debug-proxy.deployAgentChunk` | `{ uploadId: string, seq: number, dataBase64: string }` | `{ ok: true }` | Appends ~512 KB base64 chunk (validates `seq` ordering). |
| `mcu-debug-proxy.deployAgentCommit` | `{ uploadId: string }` | `{ path: string }` | Gunzips to temp file, verifies SHA-256, `chmod 0o755`, atomic rename into `agents/<version>/` (with Windows `EBUSY` shutdown-and-retry for same-version dev overwrite), prunes old cached versions. |
| `mcu-debug-proxy.startProxyServer` | `(policy: ProxyLaunchPolicy, agentRef?: { version: string, sha256?: string })` | `ProxyLaunchResults` | Launches the cached agent for `agentRef.version` (or newest cached if omitted). |
| `mcu-debug-proxy.proxyStatus` | `(agentRef?: { version: string })` | `StatusReport` | Runs `proxy --status` via the requested or newest cached agent. If no agent has ever been cached, returns `{ count: 0, log_dir: <default>, instances: [] }`. |
| `mcu-debug-proxy.startReverseTunnel` | `(sshHost: string, localProxyPort: number)` | `number` | Unchanged. |
| `mcu-debug-proxy.getRemoteSshHost` | none | `string \| null` | Unchanged. |

*(Transfer size check: ~4.5–5.3 MB release binary -> ~1.8–2.0 MB gzipped -> 4–5 chunks of 512 KB base64 -> under ~1 second once per version.)*

---

## 4. Phased Implementation Plan

### Phase 1 — Rust `protocol_version` & TS bindings

**Files:**
- `packages/mcu-debug-agent/src/proxy_helper/singleton.rs`
- `packages/mcu-debug-agent/src/proxy_helper/admin.rs`
- `packages/mcu-debug-agent/src/proxy_helper/run.rs`
- `packages/shared/proxy-protocol/StatusInfo.ts` (generated)

**Steps:**
1. Define `pub const FUNNEL_PROTOCOL_VERSION: u32 = 1;` in `proxy_helper/singleton.rs`.
2. Add `#[serde(default)] pub protocol_version: u32` to `Endpoint`, `DiscoveryLine` (printed by `print_discovery` on both fresh start and reuse), and `admin::StatusInfo`.
3. Populate `protocol_version: singleton::FUNNEL_PROTOCOL_VERSION` in `run.rs` and `admin.rs`.
4. Add unit tests verifying older JSON replies without `protocol_version` deserialize cleanly with `0` (`default`).
5. Run `npm run test:rust`, `npm run lint:rust`, `npm run fmt:rust:check`, and `npm run compile --workspace=packages/shared`.

---

### Phase 2 — Pure-TS `mcu-debug-proxy` Agent Cache & Chunked Upload

**Files:**
- `packages/shared/src/proxy-types.ts` (or `packages/shared/src/proxy-starter.ts` — shared request/response types for `AgentRef`, `ProxyPingReply`, `HasAgentResult`, `DeployAgentBegin`, `DeployAgentChunk`, `DeployAgentCommit`, and `protocolVersion` on `ProxyLaunchResults`)
- `packages/mcu-debug-proxy/src/agent-cache.ts` (new, pure Node — unit-testable without `vscode`)
- `packages/mcu-debug-proxy/src/extension.ts`
- `packages/mcu-debug-proxy/package.json`

**Steps:**
1. Create `agent-cache.ts` implementing:
   - `agentBinaryPath(baseDir, version, platform)` -> `~/.mcu-debug/bin/agents/<version>/mcu-debug-agent[.exe]` (with strict version-string sanitization so no path traversal is possible).
   - `hasAgent(baseDir, { version, sha256 })` -> computes SHA-256 of existing file and compares.
   - `beginUpload` / `appendChunk` / `commitUpload` (gunzip, SHA-256 verify, `chmod 0o755`, atomic rename, stale upload cleanup, Windows `EBUSY`/`EPERM` callback hook for same-version dev shutdown+retry).
   - `findNewestCachedAgent(baseDir)` for fallback in `proxyStatus`.
   - `pruneOldAgents(baseDir, keepCount = 3)` ignoring `EBUSY`/`EPERM`.
2. Update `packages/mcu-debug-proxy/src/extension.ts`:
   - Remove the startup requirement that `bin/mcu-debug-agent` exists inside `mcu-debug-proxy`.
   - Extend `mcu-debug-proxy.ping` to return `{ version, platform: process.platform, arch: process.arch }`.
   - Register `hasAgent`, `deployAgentBegin`, `deployAgentChunk`, `deployAgentCommit`.
   - Update `startProxyServer` to accept optional `agentRef`, resolve the cached binary path (erroring clearly if missing), and return `version` + `protocolVersion` from the discovery JSON in `ProxyLaunchResults`.
   - Update `proxyStatus` to use `agentRef` or newest cached binary, returning `{ count: 0, log_dir: path.join(os.tmpdir(), "mcu-debug", "proxy-logs"), instances: [] }` if none is cached yet.
3. Update `packages/mcu-debug-proxy/package.json`:
   - Remove `node ../../scripts/check-release-bins.js bin` from `vscode:prepublish`.
   - Add `activationEvents` for the new commands (`onCommand:mcu-debug-proxy.hasAgent`, etc.) or keep relying on `ping` / `onStartupFinished`.
   - Bump `version` to the agreed even-minor version (e.g. `1.0.0` or `0.4.0`).
4. Add unit tests for `agent-cache.ts` (cache hit/miss, corrupt SHA-256 rejection, chunked gzip round-trip, out-of-order chunk rejection, path traversal rejection, pruning with locked file).

---

### Phase 3 — `mcu-debug` Provisioning Client & `MIN_PROXY_VERSION` Policy

**Files:**
- `packages/mcu-debug/src/frontend/proxy-ext-policy.ts`
- `packages/mcu-debug/src/frontend/activate-proxy.ts`
- `packages/mcu-debug/src/frontend/vscode-adapter.ts`
- `packages/mcu-debug/src/frontend/extension.ts`
- `packages/mcu-debug/src/common/host-adapter.ts`
- `packages/mcu-debug/src/common/proxy.ts`
- `packages/mcu-debug/src/test/proxy-ext-policy.test.ts`

**Steps:**
1. Update `proxy-ext-policy.ts`:
   - Add `MIN_PROXY_VERSION` (matching the pure-TS proxy version from Phase 2).
   - Extend `ProxyIdentity` / `parseProxyIdentity` to parse optional `platform` and `arch`.
   - Replace exact-version lockstep logic (`shouldPinInstall(installed, ours)`) with minimum-version check: `isProxyVersionCompatible(installed, minRequired)` (`compareVersions(installed, minRequired) >= 0`).
2. Implement `ensureRemoteAgentProvisioned(context, pingResult)` in `activate-proxy.ts`:
   - Locate `bin/<platform>-<arch>/mcu-debug-agent[.exe]` inside `context.extensionPath` (with dev-build fallback `bin/mcu-debug-agent[.exe]` when `binaryMatchesPlatform` succeeds).
   - Compute and memoize `{ version: ourVersion, sha256 }` for the session.
   - Call `mcu-debug-proxy.hasAgent({ version, sha256 })`. On hit, return `{ version, sha256 }` immediately.
   - On miss, gzip the binary, stream 512 KB base64 chunks (`deployAgentBegin` -> `deployAgentChunk` -> `deployAgentCommit`) with a VS Code progress notification (`"Updating MCU-Debug Probe Agent on host..."`), and deduplicate concurrent calls via an in-flight promise.
3. Wire provisioning cleanly across the `common/` / `frontend/` boundary:
   - In `VscodeAdapter.executeProxyCommand` (and `MyUriHandler` in `extension.ts` for CLI-via-URI): when executing `mcu-debug-proxy.startProxyServer` or `mcu-debug-proxy.proxyStatus` in a remote window, call `ensureRemoteAgentProvisioned()` first and pass `agentRef` as the second argument.
   - Check returned `ProxyLaunchResults` (`version` / `protocolVersion`) when `running > ours`:
     - If `protocolVersion !== OUR_FUNNEL_PROTOCOL_VERSION`, show a clear error/prompt to update the remote `mcu-debug` extension (with an `"Update MCU-Debug"` button opening `extension.open`).
     - If `protocolVersion === OUR_FUNNEL_PROTOCOL_VERSION` and `version > ourVersion`, show a non-blocking info/warning once per session suggesting updating the remote extension.
4. Update `tryInstallProxy` and `reportVersionMismatch` in `activate-proxy.ts`:
   - Remove exact `id@ourVersion` pinning; install latest `mcu-debug.mcu-debug-proxy` (using stable channel since the proxy is stable/even-minor).
   - Only warn about proxy version if `compareVersions(proxyVersion, MIN_PROXY_VERSION) < 0`.
5. Update `proxy-ext-policy.test.ts` to cover `MIN_PROXY_VERSION` semantics and `parseProxyIdentity` with `platform`/`arch`.

---

### Phase 4 — Build, Packaging, Release Scripts & Docs

**Files:**
- `scripts/sync-versions.js`
- `scripts/sync-helper-binaries.sh` (or remove mirror step to `packages/mcu-debug-proxy/bin`)
- `scripts/package-extensions.sh`
- `scripts/prepare-release.js`
- `AGENTS.md`
- `docs-internal/Publishing.md`
- `docs-internal/Proxy-Plan.md`

**Steps:**
1. Remove `packages/mcu-debug-proxy/package.json` from `TARGETS` in `scripts/sync-versions.js` (leaving `packages/mcu-debug/package.json` and `packages/mcu-debug-agent/Cargo.toml` synced).
2. Stop mirroring `packages/mcu-debug/bin` into `packages/mcu-debug-proxy/bin` in `scripts/sync-helper-binaries.sh` / `scripts/build-binaries.sh` / `scripts/package-extensions.sh`.
3. Update `scripts/package-extensions.sh` and `scripts/prepare-release.js`:
   - Default release builds/packages/publishes `mcu-debug` only.
   - Add an explicit `--include-proxy` (or `--proxy-only`) flag for the rare releases where `mcu-debug-proxy` itself changed (keeping the ordering rule: when both publish, `mcu-debug-proxy` publishes before `mcu-debug`).
   - Check `mcu-debug-proxy`'s own version (not `mcu-debug`'s) for its `--pre-release` flag and changelog extraction.
4. Update `AGENTS.md` ("Version bumps" and "Package Structure" sections) and `docs-internal/Publishing.md` to document the decoupled versioning model.

---

### Phase 5 — Verification Checklist

- [ ] **Rust tests & lint:** `npm run test:rust`, `npm run lint:rust`, `npm run fmt:rust:check`.
- [ ] **TS unit tests & type-check:** `npm run check:shared-package`, `npm test`, `npm run fmt:ts:check` (including new `agent-cache` and `proxy-ext-policy` tests).
- [ ] **VSIX inspection:** Confirm `mcu-debug-proxy-*.vsix` is ~100 KB with zero `bin/` entries and `mcu-debug-*.vsix` still contains all 5 targets.
- [ ] **Local (non-remote) launch:** Verify `mcu-debug-proxy` is untouched and local debugging works unchanged.
- [ ] **Remote launch (WSL / Dev Container / Remote-SSH):**
  - First launch with empty `~/.mcu-debug/bin/agents/`: binary transfers once, verifies SHA-256, launches Probe Agent, debugs cleanly.
  - Second launch: `hasAgent` hits cache (0 ms transfer), reuses running daemon.
  - `Developer: Show Probe Agent Status` works both before any agent is cached (`count: 0`) and while running (shows `log_file` and `exe.path` under `~/.mcu-debug/bin/agents/<version>/`).
- [ ] **Mixed-version test:**
  - Start newer daemon (`0.2.2`) locally, then launch older remote (`0.2.1`): verify compatible `protocol_version` warns softly and works, while mismatched `protocol_version` prompts clearly to update remote `mcu-debug`.
  - Start older daemon (`0.2.1`), then launch newer remote (`0.2.2`): verify `UpgradeByVersion` hands over automatically.
- [ ] **Dev rebuild test (macOS/Linux + Windows):** Rebuild `mcu-debug-agent` without bumping version -> SHA-256 change triggers re-push and handover (including Windows `EBUSY` shutdown-and-retry path).
- [ ] **CLI / WSL test:** Verify `startProxyServerFromWsl()` and `proxyServerCommand()` via URI handler continue working end-to-end.
- [ ] **Release dry-run:** `node scripts/prepare-release.js --dryrun` (main only) and with `--include-proxy --dryrun`.
