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

import * as vscode from "vscode";
import { execFile } from "child_process";
import { logger } from "../common/logger";
import { getHelperExecutable } from "../adapter/servers/common";
// Generated from the Rust definitions by ts-rs (`cargo test ensure_ts_exports`) -- the
// `--status` document is a wire type, and hand-writing it here is how the two ends drift.
import { StatusReport } from "@mcu-debug/shared/proxy-protocol/StatusReport";
import { StatusInfo } from "@mcu-debug/shared/proxy-protocol/StatusInfo";
import {
    compareVersions,
    isPreReleaseVersion,
    parseProxyIdentity,
    PROXY_EXT_ID,
    PROXY_HELLO_CMD,
    PROXY_NAME,
    PROXY_PING_CMD,
    PROXY_STATUS_CMD,
    ProxyIdentity,
    shouldPinInstall,
} from "./proxy-ext-policy";

export { needsProxyExtension } from "./proxy-ext-policy";

const OUR_EXT_ID = "mcu-debug.mcu-debug";
const NAG_DISMISSED_KEY = "mcu-debug.proxyInstallPrompt.dismissed";
/** The version of us that last ran the activation-time prompt. See {@link promptProxyInstallOnce}. */
const NAG_LAST_VERSION_KEY = "mcu-debug.proxyInstallPrompt.lastVersion";
/** How long the activation-time prompt waits for the proxy to show up before asking. */
const NAG_GRACE_MS = 30_000;
const NAG_POLL_MS = 5_000;

type PingResult = ProxyIdentity;

/** Set once the proxy has answered, so the hot path costs nothing after the first success. */
let proxyReachable = false;

/** Anyone currently waiting in {@link waitForProxyArrival}; resolved by the proxy's hello. */
let helloWaiters: ((id: PingResult) => void)[] = [];

/**
 * Trace every decision on the way to installing the proxy.
 *
 * This path is nearly impossible to follow from the outside: several dialogs can appear in
 * sequence, VS Code raises its own error notifications for a failed install on top of ours, and
 * which branch ran depends on marketplace state nobody can see. When someone reports that the
 * proxy would not install, this log is the only account of what was actually attempted.
 *
 * `step` is a stable identifier, not prose -- grep the output channel or cli.log for
 * `"step":"install.attempt"` rather than reading sentences.
 */
function trace(step: string, meta: Record<string, unknown> = {}) {
    // Details go in the meta, not the message: VscodeOutputChannelTransport already renders
    // every extra key as `key=<json>`, so formatting them into the text too prints them twice.
    logger.info(`[proxy-ext] ${step}`, { source: "DA", ...meta });
}

/**
 * Ask the proxy extension to identify itself; `undefined` means it is not reachable.
 *
 * This is the only way to detect it. We are `workspace`-kind and it is `ui`-kind, so in a
 * remote window we run in different extension hosts — and `vscode.extensions.getExtension()`
 * only sees its *own* host's registry, returning undefined however healthy the proxy is.
 * Commands are proxied between hosts; extension registries are not. The call also activates
 * the proxy, via its `onCommand:` activation event.
 */
async function pingProxy(): Promise<PingResult | undefined> {
    try {
        const res = await vscode.commands.executeCommand<unknown>(PROXY_PING_CMD);
        const id = parseProxyIdentity(res);
        if (id) {
            trace("ping.ok", { version: id.version });
            return id;
        }
        // Answered, but not with what we expect -- an older proxy, or someone else's command.
        trace("ping.unexpected-reply", { reply: JSON.stringify(res) });
        return undefined;
    } catch (e) {
        // Rejects with "command not found" when the proxy is absent — that is the answer.
        trace("ping.unreachable", { error: `${e}` });
        return undefined;
    }
}

/** Open an extension's page in the Extensions view so the user can install or update it manually. */
async function showExtensionPage(extId: string): Promise<void> {
    try {
        await vscode.commands.executeCommand("extension.open", extId);
        trace("page.opened", { id: extId, via: "extension.open" });
    } catch (e) {
        trace("page.open-failed", { id: extId, via: "extension.open", error: `${e}` });
        try {
            await vscode.commands.executeCommand("workbench.extensions.search", `@id:${extId}`);
            trace("page.opened", { id: extId, via: "workbench.extensions.search" });
        } catch (e2) {
            trace("page.open-failed", { id: extId, via: "workbench.extensions.search", error: `${e2}` });
        }
    }
}

/** Open the proxy's page in the Extensions view so the user can install it themselves. */
async function showProxyExtensionPage(): Promise<void> {
    await showExtensionPage(PROXY_EXT_ID);
}

/**
 * Wait for the proxy to answer after an install.
 *
 * `installExtension` resolves when the *install* completes, not when the extension has been
 * activated and its commands registered. Pinging straight away therefore reports failure for an
 * install that actually worked -- observed in the wild: `install.command-ok` followed
 * immediately by `ping.unreachable`, after which we wrongly told the user nothing happened.
 */
async function waitForProxy(attempts = 8, delayMs = 500): Promise<PingResult | undefined> {
    for (let i = 0; i < attempts; i++) {
        const pong = await pingProxy();
        if (pong) {
            trace("wait.answered", { afterMs: i * delayMs });
            return pong;
        }
        await new Promise((r) => setTimeout(r, delayMs));
    }
    trace("wait.timed-out", { afterMs: attempts * delayMs });
    return undefined;
}

/**
 * What a local window can see of the proxy, purely for the log.
 *
 * `getExtension` is host-scoped and is useless as *detection* -- in a remote window it returns
 * undefined however healthy the proxy is, which is why ping exists. But in a local window it is
 * the only thing that can say which version was just installed when the proxy has not activated
 * yet, and an undefined here is never treated as an answer.
 */
function installedVersionForLog(): string {
    const ext = vscode.extensions.getExtension(PROXY_EXT_ID);
    return ext ? `${ext.packageJSON.version}${ext.isActive ? "" : " (not yet active)"}` : "not visible from this host";
}

/**
 * Register {@link PROXY_HELLO_CMD}, which the proxy calls as soon as it activates.
 *
 * Detection used to be pull-only: we pinged at our activation, and if the proxy was not there
 * yet we told the user it was missing. That is wrong exactly when it matters most -- installing
 * the pack from a WSL/container/SSH window puts us on the remote first and the UI-side proxy on
 * the local machine *afterwards*, so our ping lands while VS Code is still installing it. With
 * the hello, whichever of the two activates second reaches the other: our ping finds an
 * already-active proxy, or the proxy's hello finds an already-active us.
 *
 * Deliberately not in `contributes.commands` or `activationEvents`. A hello that arrives before
 * we are active just fails on the proxy's side, which is fine: our own activation pings.
 */
export function registerProxyHello(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand(PROXY_HELLO_CMD, (arg: unknown) => {
            const id = parseProxyIdentity(arg);
            if (!id) {
                trace("hello.unexpected", { arg: JSON.stringify(arg) });
                return;
            }
            trace("hello.received", { version: id.version, waiters: helloWaiters.length });
            proxyReachable = true;
            const waiters = helloWaiters;
            helloWaiters = [];
            waiters.forEach((w) => w(id));
        }),
    );
}

/**
 * Wait for the proxy to turn up: whichever comes first of its hello, or a ping that answers.
 *
 * The polling is a backstop, not the main mechanism. A proxy installed mid-session normally
 * activates on `onStartupFinished` and says hello, but a ping also activates it (via its
 * `onCommand:` event), which covers any case where it is installed but was never activated.
 */
async function waitForProxyArrival(timeoutMs: number, pollMs: number): Promise<PingResult | undefined> {
    const start = Date.now();
    let onHello: ((id: PingResult) => void) | undefined;
    const hello = new Promise<PingResult>((resolve) => {
        onHello = resolve;
        helloWaiters.push(resolve);
    });
    try {
        while (true) {
            const pong = await pingProxy();
            if (pong) {
                trace("arrival.ping", { afterMs: Date.now() - start });
                return pong;
            }
            const left = timeoutMs - (Date.now() - start);
            if (left <= 0) {
                trace("arrival.timed-out", { afterMs: Date.now() - start });
                return undefined;
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            const tick = new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), Math.min(pollMs, left))));
            const got = await Promise.race([hello, tick]);
            clearTimeout(timer);
            if (got) {
                trace("arrival.hello", { afterMs: Date.now() - start, version: got.version });
                return got;
            }
        }
    } finally {
        helloWaiters = helloWaiters.filter((w) => w !== onHello);
    }
}

type InstallOutcome = "verified" | "installed-not-answering" | "failed";

/**
 * Install the proxy and confirm it by ping.
 *
 * The two ids are tried in this order for a reason:
 *
 *   1. **Unpinned.** Nothing installed, or we do not know what is: take the marketplace's latest
 *      on our channel. This is the case that virtually always succeeds, and it must come first
 *      because a pinned miss raises VS Code's own error dialog before rejecting to us — the
 *      marketplace routinely lags a local build, so pinning first means a scary dialog on every
 *      single install for no benefit.
 *   2. **Pinned to our exact version.** Reached only when step 1 produced a proxy at a version
 *      other than ours, which is the only situation where pinning changes the outcome. Guarded
 *      by {@link shouldPinInstall} so it can only move *forwards*: pinning over a newer proxy
 *      would silently downgrade it, and on a remote setup that is a downgrade of the machine the
 *      user is sitting at. When the installed one is newer we leave it and warn instead.
 *
 * Everything here is internal VS Code API -- the options bag and the `id@version` form are
 * undocumented. Every failure falls through to the extension page, so being wrong about them
 * costs a click rather than the feature.
 */
async function tryInstallProxy(ourVersion: string): Promise<InstallOutcome> {
    const options = { installPreReleaseVersion: isPreReleaseVersion(ourVersion), enable: true };
    trace("install.begin", { ourVersion, preRelease: options.installPreReleaseVersion });

    // Ask once more before installing. A dialog can sit open for a long time, and the pack may
    // have finished installing the proxy meanwhile -- installing it again on top of VS Code's
    // own install is exactly the race that produces a burst of unexplained error notifications.
    const already = await pingProxy();
    if (already) {
        trace("install.already-present", { version: already.version });
        if (already.version !== ourVersion) {
            void reportVersionMismatch(already.version, ourVersion);
        }
        return "verified";
    }

    let installedSomething = false;
    for (const id of [PROXY_EXT_ID, `${PROXY_EXT_ID}@${ourVersion}`]) {
        trace("install.attempt", { id });
        try {
            await vscode.commands.executeCommand("workbench.extensions.installExtension", id, options);
            installedSomething = true;
            trace("install.command-ok", { id, installed: installedVersionForLog() });
        } catch (e) {
            // VS Code raises its own notification before we ever see this rejection -- which is
            // where a chain of unexplained dialogs comes from. Ours is only the record.
            trace("install.command-failed", { id, error: `${e}` });
            continue;
        }
        const pong = await waitForProxy();
        if (pong) {
            trace("install.verified", { id, version: pong.version });
            if (pong.version === ourVersion) {
                return "verified";
            }
            // Right extension, wrong version: an exact pin is worth one try, but only upwards.
            if (!shouldPinInstall(pong.version, ourVersion)) {
                // Newer than us: keep it and say which side is actually stale, rather than
                // pinning our version over the top and downgrading the user's own machine.
                trace("install.newer-kept", { got: pong.version, ours: ourVersion });
                void reportVersionMismatch(pong.version, ourVersion);
                return "verified";
            }
            trace("install.version-differs", { got: pong.version, ours: ourVersion });
            continue;
        }
        trace("install.installed-not-answering", { id, installed: installedVersionForLog() });
    }
    if (installedSomething) {
        // Either it never answered, or it answered with a version other than ours. Both are
        // usable; neither is a failure to report as "nothing happened".
        return (await pingProxy()) ? "verified" : "installed-not-answering";
    }
    trace("install.exhausted", {});
    return "failed";
}

/** Offer a window reload. Always the user's choice — reloading under someone is rude. */
async function offerReload(reason: string, message: string): Promise<void> {
    trace("reload.offered", { reason });
    const choice = await vscode.window.showWarningMessage(message, "Reload Window");
    trace("reload.choice", { reason, choice: choice ?? "dismissed" });
    if (choice === "Reload Window") {
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
    }
}

/**
 * Attempt to update MCU-Debug itself in this extension host (remote or local).
 *
 * Opening the extension page alone (`extension.open`) frequently shows no "Update" button
 * in a remote window until VS Code refreshes Marketplace metadata. Calling
 * `workbench.extensions.installExtension` directly asks VS Code to fetch and install the
 * latest version, after which a window reload activates it.
 */
async function tryUpdateMainExtension(ourVersion: string): Promise<void> {
    const options = { installPreReleaseVersion: isPreReleaseVersion(ourVersion), enable: true };
    trace("update-main.attempt", { id: OUR_EXT_ID, ourVersion, preRelease: options.installPreReleaseVersion });
    try {
        await vscode.commands.executeCommand("workbench.extensions.installExtension", OUR_EXT_ID, options);
        trace("update-main.command-ok", { id: OUR_EXT_ID });
        await offerReload("main-updated-needs-reload", `MCU-Debug was updated. Reload this window to activate the new version.`);
        return;
    } catch (e) {
        trace("update-main.command-failed", { id: OUR_EXT_ID, error: `${e}` });
    }
    await showExtensionPage(OUR_EXT_ID);
    await offerReload("main-update-manual", `Could not update MCU-Debug automatically. In the Extensions view, click Refresh if no Update button is shown, update MCU-Debug, then reload this window.`);
}

/**
 * Explain a version mismatch in terms of whichever side is actually behind.
 *
 * The two extensions are published in lockstep, so a mismatch means one of them did not update.
 * Which one decides both the message and the remedy, and getting it backwards sends the user to
 * fix the wrong machine:
 *
 * - **Proxy behind us.** It lives on the UI side; updating it is the local, obvious action, and
 *   a reload is usually all it takes once VS Code has fetched it.
 * - **We are behind the proxy.** This is the confusing one. In a remote window *we* are the
 *   extension installed on the far side — in WSL, in the container, on the SSH host — and that
 *   is the copy that is stale. Nothing about the proxy needs touching, and a reload will not
 *   help; the workspace-side MCU-Debug has to be updated. We never fix this by downgrading the
 *   proxy: that would roll back the machine the user is sitting at to satisfy a stale extension
 *   somewhere else.
 */
async function reportVersionMismatch(proxyVersion: string, ourVersion: string): Promise<void> {
    const cmp = compareVersions(proxyVersion, ourVersion);
    const pair = `${PROXY_NAME} is ${proxyVersion}, MCU-Debug is ${ourVersion}`;

    if (cmp < 0) {
        trace("mismatch.proxy-behind", { proxy: proxyVersion, ours: ourVersion });
        void offerReload("proxy-behind", `${pair}. The proxy is out of date; updating it and reloading this window should settle it.`);
        return;
    }
    if (cmp > 0) {
        const where = vscode.env.remoteName ? ` in this ${vscode.env.remoteName} window` : "";
        trace("mismatch.we-are-behind", { proxy: proxyVersion, ours: ourVersion, remote: vscode.env.remoteName ?? "local" });
        const choice = await vscode.window.showWarningMessage(
            `${pair}. MCU-Debug${where} is out of date — ` + `${PROXY_NAME} runs on your local machine and has already updated. Update MCU-Debug${where} and reload this window.`,
            "Update MCU-Debug",
            "Open Extension Page",
        );
        trace("mismatch.choice", { choice: choice ?? "dismissed" });
        if (choice === "Update MCU-Debug") {
            await tryUpdateMainExtension(ourVersion);
        } else if (choice === "Open Extension Page") {
            await showExtensionPage(OUR_EXT_ID);
        }
        return;
    }
    // Versions differ as strings but do not compare -- say so plainly rather than guess a side.
    trace("mismatch.incomparable", { proxy: proxyVersion, ours: ourVersion });
    void offerReload("version-incomparable", `${pair}. These are published as a matched pair; reloading the window picks up an updated extension.`);
}

/**
 * Ensure the proxy extension is present and reachable before a launch that needs it.
 *
 * Returns false only when the user cannot debug: not installed and not installed on request.
 * A version mismatch warns and proceeds — a mismatched proxy usually still works, and refusing
 * to start would be a worse outcome than trying.
 */
export async function ensureProxyForLaunch(ourVersion: string): Promise<boolean> {
    if (proxyReachable) {
        trace("launch.cached-ok", {});
        return true;
    }
    trace("launch.begin", { ourVersion, remote: vscode.env.remoteName ?? "local" });
    const pong = await pingProxy();
    if (pong) {
        proxyReachable = true;
        if (pong.version !== ourVersion) {
            trace("launch.version-mismatch", { proxy: pong.version, ours: ourVersion });
            // Nothing is broken yet, so do not block: explain which side is behind and offer the
            // matching action (update MCU-Debug when it is the stale side, or reload otherwise).
            void reportVersionMismatch(pong.version, ourVersion);
        }
        trace("launch.ok", { proxyVersion: pong.version });
        return true;
    }

    trace("launch.prompt", {});
    const choice = await vscode.window.showErrorMessage(
        `The '${PROXY_NAME}' extension is required to reach a debug probe from this window, and it is not installed. ` +
            `It runs on your local machine and is what lets MCU-Debug talk to a probe that is not attached to the machine your workspace lives on.`,
        "Install",
        "Show Extension",
    );
    trace("launch.prompt-choice", { choice: choice ?? "dismissed" });
    if (choice === "Install") {
        const outcome = await tryInstallProxy(ourVersion);
        if (outcome === "verified") {
            proxyReachable = true;
            trace("launch.ok", { via: "install" });
            return true;
        }
        if (outcome === "installed-not-answering") {
            // Installed but not yet live in this host. Nothing is wrong except the window.
            await offerReload("installed-needs-reload", `'${PROXY_NAME}' was installed but is not active in this window yet. Reload to finish, then start debugging again.`);
            trace("launch.failed", { reason: "installed-needs-reload" });
            return false;
        }
    }
    if (choice) {
        // The install could not be done for us; let them drive it from the page.
        await showProxyExtensionPage();
        void offerReload("after-manual-install", `Install '${PROXY_NAME}' from the page that just opened, then reload the window so MCU-Debug can see it.`);
    }
    trace("launch.failed", { choice: choice ?? "dismissed" });
    return false;
}

/**
 * One-time nudge at activation, before anything is broken.
 *
 * The whole failure mode this guards against is discovering the proxy is missing at the moment
 * you press F5. Only called in a remote window: a local window starts the agent from our own
 * bin/ and never needs the proxy, so asking there only made an optional extension look required.
 *
 * Dismissal is remembered in global state, not workspace state: it is a statement about this
 * user's setup, not about one folder. It suppresses only this reminder — {@link
 * ensureProxyForLaunch} still speaks up, because by then it is the reason debugging failed.
 */
export async function promptProxyInstallOnce(context: vscode.ExtensionContext): Promise<void> {
    if (context.globalState.get<boolean>(NAG_DISMISSED_KEY)) {
        trace("nag.suppressed", { reason: "dont-ask-again" });
        return;
    }
    const ourVersion = context.extension.packageJSON.version as string;
    // First activation of this version -- a fresh install or an update -- is when the pack may
    // still be installing the proxy on the local side. Never ask then: a "not installed" prompt
    // while VS Code is installing it is wrong, and pressing Install starts a second, racing
    // install. If the proxy really is missing, ensureProxyForLaunch says so at F5.
    const firstActivation = context.globalState.get<string>(NAG_LAST_VERSION_KEY) !== ourVersion;
    await context.globalState.update(NAG_LAST_VERSION_KEY, ourVersion);
    trace("nag.begin", { remote: vscode.env.remoteName ?? "local", firstActivation });
    // A long, quiet wait rather than a quick ping: the proxy may not have activated yet on its
    // host, and a false negative here nags someone who already has it. The hello usually ends
    // this early; the timeout only matters when the proxy really is absent.
    const pong = await waitForProxyArrival(NAG_GRACE_MS, NAG_POLL_MS);
    if (pong) {
        proxyReachable = true;
        trace("nag.not-needed", { reason: "already-installed", version: pong.version });
        if (pong.version !== ourVersion) {
            // Report it here or nowhere: ensureProxyForLaunch short-circuits on the cache we
            // just set, so a skew found at activation would otherwise never be mentioned.
            void reportVersionMismatch(pong.version, ourVersion);
        }
        return;
    }
    if (firstActivation) {
        trace("nag.deferred", { reason: "first-activation-of-version" });
        return;
    }
    const choice = await vscode.window.showInformationMessage(
        `MCU-Debug can debug a probe attached to a different machine than your workspace (WSL, a dev container, or a remote host). ` +
            `That needs the '${PROXY_NAME}' companion extension, which is not installed.`,
        "Install",
        "Show Extension",
        "Don't Ask Again",
    );
    trace("nag.choice", { choice: choice ?? "dismissed" });
    if (choice === "Don't Ask Again") {
        await context.globalState.update(NAG_DISMISSED_KEY, true);
        trace("nag.dismissed-forever", {});
        return;
    }
    if (choice === "Install") {
        const outcome = await tryInstallProxy(ourVersion);
        if (outcome === "verified") {
            proxyReachable = true;
            trace("nag.end", { installed: true });
            return;
        }
        if (outcome === "installed-not-answering") {
            // Do not open the extension page here: it *is* installed, and sending the user to a
            // page showing an Install button they have already pressed reads as a failure.
            void offerReload("installed-needs-reload", `'${PROXY_NAME}' was installed. Reload the window when convenient so MCU-Debug can use it.`);
            trace("nag.end", { installed: true, needsReload: true });
            return;
        }
        await showProxyExtensionPage();
        trace("nag.end", { installed: false });
        return;
    }
    if (choice) {
        await showProxyExtensionPage();
    }
    trace("nag.end", { installed: false });
}

/**
 * `Developer: Check Proxy Extension` — report what we can see of the companion *extension*.
 *
 * Deliberately only about the extension: is it installed, reachable, and version-matched.
 * The running Probe Agent is a separate question with its own command
 * ([`probeAgentStatusCommand`]) -- "proxy" has meant both things in this codebase, and one
 * command answering both would be the confusing kind of convenient.
 *
 * Written for support as much as for testing. "Remote debugging does not work" is otherwise a
 * log-hunting expedition, and the three facts that resolve most of those reports — is the proxy
 * reachable, which version, and is this window remote at all — are all here in one message.
 * It deliberately reports the *ping* result rather than anything from `vscode.extensions`,
 * because that is the only view that is true across extension hosts.
 */
/**
 * Run `mcu-debug-agent proxy --status` from our own bin/ and parse its report.
 *
 * Only valid in a local window, where the agent and this extension share a machine. Same
 * contract as the proxy extension's `proxyStatus()`: a client mode that never starts an
 * agent, and an empty report when none is running.
 */
function localProxyStatus(extensionPath: string): Promise<StatusReport> {
    return new Promise<StatusReport>((resolve, reject) => {
        let exe: string;
        try {
            exe = getHelperExecutable(extensionPath);
        } catch (e) {
            reject(e);
            return;
        }
        execFile(exe, ["proxy", "--status"], { timeout: 5000, windowsHide: true }, (err, stdout, stderr) => {
            try {
                resolve(JSON.parse(stdout) as StatusReport);
            } catch {
                reject(new Error(`'mcu-debug-agent proxy --status' returned no JSON${err ? ` (${err.message})` : ""}: ${stderr || stdout}`));
            }
        });
    });
}

/** `<n>h <n>m` / `<n>m` — uptime in the form someone reads rather than counts. */
function formatUptime(secs: number | undefined): string {
    if (typeof secs !== "number" || secs < 0) {
        return "?";
    }
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * `Developer: Show Probe Agent Status` — what is actually running on the probe host.
 *
 * A different question from [`checkProxyCommand`], which is about the *extension*. This one
 * is about the long-lived `mcu-debug-agent proxy` daemon: it outlives the window that started it, is
 * shared by every window and the CLI, and until now nothing in the UI could see it at all.
 *
 * The facts worth having in one place: which instance, which version, how long up, how many
 * live sessions, which addresses it accepts on — and whether the executable it is serving
 * from has been replaced since it started, which is the one that explains "I installed a new
 * build and nothing changed".
 *
 * In a local window we run the agent's `--status` ourselves. In a remote window only the proxy
 * extension can answer, so a missing one is reported as exactly that rather than as a
 * failure, and points at the command that deals with it.
 */
export async function probeAgentStatusCommand(context: vscode.ExtensionContext): Promise<void> {
    const ourVersion = context.extension.packageJSON.version as string;
    trace("agentStatus.begin", { ourVersion, remote: vscode.env.remoteName ?? "local" });

    // In a local window the agent runs on this machine, from our own bin/, so we can ask it
    // ourselves. Only a remote window has to go through the proxy extension.
    let report: StatusReport | undefined;
    let source: string;
    if (!vscode.env.remoteName) {
        source = `MCU-Debug ${ourVersion}`;
        try {
            report = await localProxyStatus(context.extensionPath);
        } catch (e) {
            trace("agentStatus.failed", { error: `${e}`, via: "local" });
            void vscode.window.showErrorMessage(`Could not read Probe Agent status: ${e}`);
            return;
        }
    } else {
        // Ping first: without it, a missing proxy extension surfaces as "command not found",
        // which reads like a bug in MCU-Debug rather than an extension that is not installed.
        const pong = await pingProxy();
        if (!pong) {
            trace("agentStatus.proxy-unreachable");
            const choice = await vscode.window.showWarningMessage(`The '${PROXY_NAME}' extension is not reachable, so there is no Probe Agent to report on.`, "Check Proxy Extension");
            if (choice) {
                await vscode.commands.executeCommand("mcu-debug.checkProxyExtension");
            }
            return;
        }
        source = `${PROXY_NAME} ${pong.version}`;
        try {
            report = await vscode.commands.executeCommand<StatusReport>(PROXY_STATUS_CMD);
        } catch (e) {
            trace("agentStatus.failed", { error: `${e}` });
            void vscode.window.showErrorMessage(`Could not read Probe Agent status: ${e}`);
            return;
        }
    }

    const instances = report?.instances ?? [];
    trace("agentStatus.ok", { count: instances.length, report: JSON.stringify(report) });

    if (instances.length === 0) {
        // Not a problem. The agent is started on demand and exits when idle, so "none" is
        // the normal state between debug sessions.
        const logNote = report?.log_dir ? ` Logs: ${report.log_dir}` : "";
        void vscode.window.showInformationMessage(`No Probe Agent is running. One starts automatically when a debug session needs it.${logNote} (${source})`);
        return;
    }

    // Read defensively even though the generated types declare every field required. They
    // describe what the *current* Rust emits, and this reply can come from an older agent:
    // that is exactly the case during a handover, when the outgoing one is still answering.
    // `#[serde(default)]` on the Rust side keeps such a reply parsing, and that shows up here
    // as a field that is absent at runtime while the type says otherwise.
    const lines = instances.map((i: StatusInfo) => {
        const parts = [
            `${i.instance ?? "?"}: v${i.version ?? "?"}`,
            `pid ${i.pid ?? "?"}`,
            `port ${i.port ?? "?"}`,
            i.state && i.state !== "active" ? i.state : undefined,
            `up ${formatUptime(i.uptime_secs)}`,
            `${i.active_refs ?? 0} session(s)`,
            i.hosts?.length ? `on ${i.hosts.join(", ")}` : undefined,
            i.serial_ports?.length ? `${i.serial_ports.length} serial port(s)` : undefined,
            i.exe?.replaced_since_start ? "EXECUTABLE REPLACED since start" : undefined,
        ];
        const summary = parts.filter(Boolean).join("  •  ");
        return i.log_file ? `${summary}\n    log: ${i.log_file}` : summary;
    });

    const stale = instances.filter((i) => i.exe?.replaced_since_start);
    const versionMismatch = instances.filter((i) => i.version && i.version !== ourVersion);

    // `modal: true` with the report in `detail` is the only way this renders as separate
    // lines. A plain notification lays the message out as one wrapped line whatever the
    // string contains -- the newlines survive a copy-paste but are invisible on screen,
    // which for a one-row-per-instance report reads as mangled output rather than a choice.
    // `detail` is also only honoured on a modal, so the two go together.
    const headline = instances.length === 1 ? "1 Probe Agent running" : `${instances.length} Probe Agents running`;
    const detail = lines.join("\n");

    // The full JSON is in the log either way; what a person needs is whether to care.
    if (stale.length > 0) {
        void vscode.window.showWarningMessage(`${headline} — executable replaced since start`, {
            modal: true,
            detail:
                `${detail}\n\nThe executable has been replaced since ${stale.length === 1 ? "this agent" : "these agents"} started, ` +
                `so it is still serving the previous build. The next debug session hands over to the new one automatically.`,
        });
        return;
    }
    if (versionMismatch.length > 0) {
        void vscode.window.showWarningMessage(`${headline} — version differs from MCU-Debug`, {
            modal: true,
            detail:
                `${detail}\n\nMCU-Debug is ${ourVersion}. A Probe Agent at a different version is usually a shared agent ` +
                `started by another window; it hands over on the next launch if ours is newer.`,
        });
        return;
    }
    void vscode.window.showInformationMessage(headline, { modal: true, detail });
}

export async function checkProxyCommand(context: vscode.ExtensionContext): Promise<void> {
    const ourVersion = context.extension.packageJSON.version as string;
    const remote = vscode.env.remoteName ?? "none (local window)";
    trace("check.begin", { ourVersion, remote });
    const pong = await pingProxy();

    const lines = [`MCU-Debug: ${ourVersion}`, `${PROXY_NAME}: ${pong ? pong.version : "not reachable"}`, `Remote: ${remote}`];
    if (!pong) {
        lines.push("", `The proxy is needed only to reach a probe attached to a different machine than your workspace.`);
        const choice = await vscode.window.showWarningMessage(lines.join("  •  "), "Install", "Show Extension");
        if (choice === "Install") {
            const outcome = await tryInstallProxy(ourVersion);
            if (outcome === "verified") {
                void vscode.window.showInformationMessage(`'${PROXY_NAME}' installed and responding.`);
            } else if (outcome === "installed-not-answering") {
                void offerReload("installed-needs-reload", `'${PROXY_NAME}' was installed but is not active in this window yet.`);
            } else {
                await showProxyExtensionPage();
            }
        } else if (choice) {
            await showProxyExtensionPage();
        }
        return;
    }
    if (pong.version !== ourVersion) {
        void vscode.window.showInformationMessage(lines.join("  •  "));
        void reportVersionMismatch(pong.version, ourVersion);
        return;
    }
    void vscode.window.showInformationMessage(lines.join("  •  "));
}
