//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

//
// Pure decision logic for the companion proxy extension. Deliberately free of any `vscode`
// import so it can be unit-tested with plain node; activate-proxy.ts holds everything that
// actually touches the VS Code API.
//

export const PROXY_EXT_ID = "mcu-debug.mcu-debug-proxy";
export const PROXY_PING_CMD = "mcu-debug-proxy.ping";
export const PROXY_HAS_AGENT_CMD = "mcu-debug-proxy.hasAgent";
export const PROXY_DEPLOY_BEGIN_CMD = "mcu-debug-proxy.deployAgentBegin";
export const PROXY_DEPLOY_CHUNK_CMD = "mcu-debug-proxy.deployAgentChunk";
export const PROXY_DEPLOY_COMMIT_CMD = "mcu-debug-proxy.deployAgentCommit";
export const PROXY_START_CMD = "mcu-debug-proxy.startProxyServer";
/** Asks the proxy extension to run `mcu-debug-agent proxy --status` on the probe host and hand back
 *  its JSON. Only that extension can: the agent's binary and its loopback admin port are
 *  both on the UI side, which in a remote window is a different machine from this one. */
export const PROXY_STATUS_CMD = "mcu-debug-proxy.proxyStatus";
export const PROXY_NAME = "MCU-Debug Proxy Server";
/**
 * Minimum version of `mcu-debug-proxy` that supports remote-to-UI agent provisioning
 * (`hasAgent` / `deployAgent*` / `ping` returning `platform` & `arch`).
 * Only bump when the tiny VS Code command contract between the two extensions changes incompatibly.
 */
export const MIN_PROXY_VERSION = "0.2.2";
/**
 * Registered by *this* extension and called by the proxy extension when it activates, passing
 * the same `{ version, platform, arch }` its ping returns. It lets the proxy tell us it has arrived,
 * instead of us only polling for it. The proxy extension has its own copy of this string (the two
 * packages share no source), so keep them in step.
 */
export const PROXY_HELLO_CMD = "mcu-debug.proxyHello";

/** What the proxy says about itself, from either its ping reply or its hello. */
export interface ProxyIdentity {
    version: string;
    platform?: NodeJS.Platform;
    arch?: string;
}

/**
 * Validate a ping reply or hello payload. `undefined` means "not a proxy we understand" -- an
 * older proxy, or an unrelated caller -- and must be treated the same as no answer.
 */
export function parseProxyIdentity(x: unknown): ProxyIdentity | undefined {
    if (x && typeof x === "object" && typeof (x as { version?: unknown }).version === "string" && (x as { version: string }).version) {
        const obj = x as { version: string; platform?: unknown; arch?: unknown };
        const id: ProxyIdentity = { version: obj.version };
        if (typeof obj.platform === "string" && obj.platform) {
            id.platform = obj.platform as NodeJS.Platform;
        }
        if (typeof obj.arch === "string" && obj.arch) {
            id.arch = obj.arch;
        }
        return id;
    }
    return undefined;
}

/**
 * Does this debug configuration need the UI-side proxy extension?
 *
 * `hostConfig` may be `true` (shorthand for the defaults) or an object, and its `enabled`
 * property defaults to **true** in the manifest schema — so the ordinary `{"enabled": true, "type": "auto"}`
 * form has no `enabled` at all and must still count as enabled. Requiring `enabled === true`
 * was the bug that made this whole check silently do nothing.
 *
 * `type: "ssh"` is the exception: that path deploys the helper binary and starts the agent
 * over SSH itself (see `resolvedMode === "ssh"` in common/proxy.ts), never calling into the
 * proxy extension. Only the `auto-*` modes route through it.
 */
export function needsProxyExtension(hc: any): boolean {
    if (hc === true) {
        return true; // shorthand: object defaults, i.e. type "auto"
    }
    if (hc === false || typeof hc !== "object" || hc === null) {
        return false; // absent, or explicitly disabled
    }
    const obj = hc as { enabled?: boolean; type?: string };
    if (obj.enabled === false) {
        return false;
    }
    // Anything that is not "ssh" -- including a missing or malformed type -- needs the proxy.
    // `!==` against a literal is total, so no guard is needed for non-string values.
    return obj.type !== "ssh";
}

/**
 * Is `version` one of our pre-release builds?
 *
 * Odd minor = pre-release, even minor = release — the same convention `package-extensions.sh`
 * uses when publishing. Deriving it rather than hardcoding a flag means the installer stops
 * asking for pre-releases by itself once an even-minor release ships, with nothing to remember.
 */
export function isPreReleaseVersion(version: string): boolean {
    const minor = Number(version.split(".")[1]);
    return Number.isFinite(minor) && minor % 2 === 1;
}

/**
 * Compare dotted numeric versions: negative if `a` < `b`, positive if `a` > `b`, 0 if equal.
 *
 * Only the numeric `x.y.z` form is understood, which is all we ever publish. Anything that does
 * not parse compares as 0 — "cannot tell", which callers should read as "do nothing".
 */
export function compareVersions(a: string, b: string): number {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
        const x = pa[i];
        const y = pb[i];
        if (!Number.isFinite(x) || !Number.isFinite(y)) {
            return 0; // unparseable: report "equal" so nobody acts on a guess
        }
        if (x !== y) {
            return x - y;
        }
    }
    return 0;
}

/**
 * Is the installed proxy extension at least `minRequired`?
 *
 * Because `mcu-debug-proxy` is a pure-TS UI shim that is decoupled from `mcu-debug`'s release
 * cadence, any version >= `MIN_PROXY_VERSION` is compatible (never require exact equality).
 */
export function isProxyVersionCompatible(installed: string, minRequired: string = MIN_PROXY_VERSION): boolean {
    return compareVersions(installed, minRequired) >= 0;
}

export type DaemonCompatibility = "ok" | "newer-compatible" | "newer-incompatible";

/**
 * Classify compatibility when a Probe Agent daemon answers our launch.
 *
 * - If the daemon is equal or older (or did not report a version), `"ok"` (older daemons
 *   already handed over via `UpgradeByVersion` unless auto-upgrade is disabled).
 * - If a *newer* daemon was already running on the Probe Host and answered via the downgrade
 *   guard (`Handover::Reuse`):
 *   - Same `protocolVersion` (or unknown/0): `"newer-compatible"` — safe to proceed with a
 *     soft reminder to update the remote `mcu-debug` extension.
 *   - Different `protocolVersion`: `"newer-incompatible"` — breaking wire change; tell the
 *     user to update remote `mcu-debug` (or drain the other session).
 */
export function classifyDaemonCompatibility(ourVersion: string, ourProtocolVersion: number, daemonVersion: string | undefined, daemonProtocolVersion: number | undefined): DaemonCompatibility {
    if (!daemonVersion || compareVersions(daemonVersion, ourVersion) <= 0) {
        return "ok";
    }
    if (typeof daemonProtocolVersion === "number" && daemonProtocolVersion > 0 && daemonProtocolVersion !== ourProtocolVersion) {
        return "newer-incompatible";
    }
    return "newer-compatible";
}
