// Copyright (c) 2026 MCU-Debug Authors.
// SPDX-License-Identifier: Apache-2.0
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

import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { SerialParams } from "@mcu-debug/shared/serial-helper/SerialParams";
import { HostConfig, ChainedConfig, ConfigurationArguments, processVarSubstitution, getAnyFreePort, mapConfigStrings, isScalar, resolveVarMap } from "../adapter/servers/common";
import { SymbolInformation } from "../adapter/symbols";
import { AdapterSettings, IDebugSession, IHostAdapter, IOutputChannel, ISerialPortView, ISWORTTView } from "../common/host-adapter";
import { logger } from "../common/logger";
import { GraphConfiguration } from "../common/swo/common";
import JSONC from "jsonc-simple-parser";
import { CLISerialPortView } from "./cli-serial";
import { DefaultPortBase, ProxyLaunchPolicy, proxyServerCommand, startProxyServerFromWsl } from "@mcu-debug/shared";
import { handleHostConfig } from "../common/proxy";

// Detect the equivalent of vscode.env.remoteName from OS-level signals.
// Return values match VS Code's remoteName strings so resolveProxyNetworkMode() works unchanged.
// Detection order:
//   1. WSL Container — WSL_DISTRO_NAME + container signals (/.dockerenv or cgroup)
//                      "wsl-container" is the expected VS Code remoteName — confirm once shipped.
//                      TODO: watch for a dedicated env var (e.g. WSL_CONTAINER_ID) that Microsoft
//                      may inject; that would be more reliable than the combined heuristic below.
//   2. WSL (classic) — WSL_DISTRO_NAME env var only (no container signals)
//   3. Kubernetes    — KUBERNETES_SERVICE_HOST env var; host is explicit config → return undefined
//   4. Docker        — /.dockerenv exists (primary)
//                      /proc/1/cgroup contains "docker" or "containerd" (secondary)
//   5. SSH server    — SSH_CLIENT env var (process was started via SSH)
//   6. Local         — none of the above → return undefined
function calculateRemoteName(): string | undefined {
    if (process.platform === "linux" && process.env.WSL_DISTRO_NAME !== undefined) {
        // WSL Container: WSL runtime present AND we're inside an OCI container layer.
        // Heuristic until Microsoft exposes a dedicated env var for this case.
        const inContainer =
            fs.existsSync("/.dockerenv") ||
            (() => {
                try {
                    const cgroup = fs.readFileSync("/proc/1/cgroup", "utf8");
                    return cgroup.includes("docker") || cgroup.includes("containerd");
                } catch {
                    return false;
                }
            })();
        return inContainer ? "wsl-container" : "wsl";
    }

    // Kubernetes: host address must come from explicit launch.json config; skip auto-detection
    if (process.env.KUBERNETES_SERVICE_HOST !== undefined) {
        return undefined;
    }

    // Docker / Apple Container (OCI): /.dockerenv (primary) or cgroup (secondary)
    if (process.platform === "linux") {
        if (fs.existsSync("/.dockerenv")) {
            return "dev-container";
        }
        try {
            const cgroup = fs.readFileSync("/proc/1/cgroup", "utf8");
            if (cgroup.includes("docker") || cgroup.includes("containerd")) {
                return "dev-container";
            }
        } catch {
            // /proc/1/cgroup unavailable — not a container
        }
    }

    // SSH: SSH_CLIENT is set when the process was launched over an SSH connection
    if (process.env.SSH_CLIENT !== undefined) {
        return "ssh-remote";
    }

    return undefined;
}

export class CliAdapter implements IHostAdapter {
    private readonly remoteName: string | undefined;
    public adapterSettings: AdapterSettings = new AdapterSettings();
    private serialPortViews: CLISerialPortView[] = [];
    private consolePort: number = 0;
    constructor(private cliArgs: { json: string; config: string; settings?: string }) {
        logger.debug("CLI adapter initialized with args: " + JSON.stringify(cliArgs));
        this.remoteName = calculateRemoteName();
        this.initSettings();
    }
    showError(msg: string): void {
        logger.error(msg);
    }
    showWarning(msg: string): void {
        logger.warn(msg);
    }
    showInfo(msg: string): void {
        logger.info(msg);
    }
    getSetting(section: string, key: string, defaultValue?: any): string | undefined {
        if (defaultValue !== undefined && !isScalar(defaultValue)) {
            throw new Error("cli-adapter:getSetting:defaultValue must be a scalar value");
        }
        defaultValue = defaultValue === undefined ? undefined : defaultValue.toString();
        const fullKey = section ? `${section}.${key}` : key;
        const value = this.adapterSettings.getSetting(fullKey);
        return value !== undefined ? value : defaultValue;
    }
    getExtensionPath(): string {
        // The CLI bundle is emitted to dist/cli.js; __dirname is <extensionRoot>/dist at runtime.
        return path.resolve(__dirname, "..").replace(/\\/g, "/");
    }
    getGdbServerConsolePort(): Promise<number> {
        if (this.consolePort === 0) {
            return getAnyFreePort(DefaultPortBase.cliConsole).then((port) => {
                this.consolePort = port;
                return port;
            });
        }
        return Promise.resolve(this.consolePort);
    }
    getUsedPorts(): number[] {
        return [];
    }
    stopDebugging(session: IDebugSession): void {
        // No-op in CLI
    }
    handleHostConfig(hostConfig: HostConfig | undefined, onDelete: () => void): Promise<void> {
        return handleHostConfig(hostConfig, onDelete);
    }
    getWorkspaceFilePath(): string | undefined {
        return undefined;
    }
    findChainedSession(name: string): { parent: { config: any }; config: ChainedConfig } | undefined {
        return undefined;
    }
    debugMessage(msg: string): void {
        logger.debug(msg);
    }

    debugConsoleMessage(msg: string): void {
        logger.info(msg);
    }

    debugConsoleError(msg: string): void {
        logger.error("Error:" + msg);
    }

    getRemoteName(): string | undefined {
        return this.remoteName;
    }
    showErrorWithChoice(msg: string, modal: boolean, ...choices: string[]): Promise<string | undefined> {
        logger.error(msg);
        return Promise.resolve(undefined);
    }
    executeProxyCommand<T>(command: string, ...args: unknown[]): Promise<T | null> {
        logger.debug(`Proxy command: ${command}`);
        if (command === "mcu-debug-proxy.startProxyServer") {
            const policy = args[0] as ProxyLaunchPolicy;
            if (policy && policy.mode.includes("wsl")) {
                const ret = startProxyServerFromWsl(policy, logger);
                if (ret) {
                    return Promise.resolve(ret as T | null);
                }
            }
        }
        return proxyServerCommand(command, logger, ...args) as Promise<T | null>;
    }
    createSWORTTWebView(extensionPath: string, graphs: GraphConfiguration[]): ISWORTTView {
        throw new Error("SWO RTT WebView not supported in CLI mode.");
    }
    loadFunctionSymbols(session: any): SymbolInformation[] {
        return [];
    }
    createSerialPortView(device: string, serialConfig: SerialParams, isNew: boolean, tcpPort: number): ISerialPortView {
        const port = new CLISerialPortView(device, serialConfig, false, tcpPort);
        this.serialPortViews.push(port);
        return port;
    }
    showSerialPortError(_device: string, _serialConfig: SerialParams, _reason: string): void {
        // SerialPortManager already logs the failure via debugConsoleError() -> logger.error().
    }
    getSerialPortViews(): CLISerialPortView[] {
        return this.serialPortViews;
    }

    showQuickPick(items: { label: string; description?: string; detail?: string }[], opts?: { title?: string; placeHolder?: string }): Promise<string | undefined> {
        return Promise.resolve(undefined);
    }
    createOutputChannel(name: string): IOutputChannel {
        return new CliOutputChannel(name);
    }

    initializeLocalSettings(): void {
        // For CLI, we don't want to wipe off existing settings, so we just initialize the AdapterSettings instance.
        // So, we do nothing. resolveConfiguration will call this to populate the settings, but we have already done that
    }

    private platforms = { win32: ".win32", darwin: ".osx", linux: ".linux" };
    // This emulates VSCode behavior for platform-specific settings in the CLI mode.
    // If both the platform-specific setting and the generic setting exist, the generic setting takes precedence.
    // and the platform-specific setting is never used/seen if the generic setting exists.
    private sanitizePlatformSpecificSettings(settings: { [key: string]: string }): void {
        const platSuffixes = Object.values(this.platforms);
        const newSettings: { [key: string]: string } = { ...settings };
        for (const key of Object.keys(settings)) {
            if (!newSettings.hasOwnProperty(key)) {
                continue; // Already deleted or not present in newSettings, skip it.
            }
            if (key.startsWith("mcu-debug.") || key.startsWith("cortex-debug.")) {
                const suffixIx = key.lastIndexOf(".");
                if (suffixIx > 0) {
                    const suffix = key.slice(suffixIx);
                    if (platSuffixes.includes(suffix)) {
                        const prefix = key.slice(0, suffixIx);
                        if (!newSettings.hasOwnProperty(prefix)) {
                            for (const suffix of platSuffixes) {
                                const fullKey = prefix + suffix;
                                this.debugMessage(`Deleting platform-specific setting: ${fullKey} because generic setting exists.`);
                                delete newSettings[fullKey];
                            }
                        }
                    }
                }
            }
        }
        this.adapterSettings.initialize(newSettings);
    }

    private flattenSettings(obj: object): { [key: string]: string } {
        const result: { [key: string]: string } = {};
        const recurse = (prefix: string, value: any) => {
            if (typeof value === "object" && value !== null) {
                for (const key of Object.keys(value)) {
                    recurse(prefix ? `${prefix}.${key}` : key, value[key]);
                }
            } else if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) {
                    recurse(`${prefix}[${i}]`, value[i]);
                }
            } else if (isScalar(value)) {
                result[prefix] = value.toString();
            } else {
                logger.warn(`Skipping non-scalar value at ${prefix}`);
            }
        };
        recurse("", obj);
        return result;
    }

    private initSettings() {
        const settingsFile = this.cliArgs.settings;
        const settingsFiles = [os.homedir() + "/.mcu-debug/settings.json", settingsFile].filter((f) => f !== undefined) as string[];
        for (const file of settingsFiles) {
            if (fs.existsSync(file)) {
                let newSettings: { [key: string]: string } = {};
                try {
                    newSettings = this.flattenSettings(JSONC.parse(fs.readFileSync(file, "utf8")));
                    this.sanitizePlatformSpecificSettings(newSettings);
                } catch (error) {
                    logger.error("Failed to load configuration from settings file: " + (error instanceof Error ? error.message : String(error)));
                    process.exit(1);
                }
                // Replace any variable that is referenced in the configuration with a value from the previous
                // settings -- in the parsed values, not the file's text, where the escape rules mangled JSON's
                // own escapes (a Windows path `C:\\tools` came back with a tab in it).
                const allSettings = { ...this.adapterSettings.settingsDict, ...newSettings }; // Use both new and old settings for variable substitution
                const resolvedSettings = resolveVarMap(allSettings, "config:", undefined);
                newSettings = mapConfigStrings(newSettings, (str) =>
                    processVarSubstitution(
                        str,
                        resolvedSettings,
                        "config:",
                        (msg) => {
                            logger.warn(`In config: variable substitution for ${file}: ${msg}`);
                        },
                        "none",
                        true,
                    ),
                );
                // Merge the old and processed new settings
                this.adapterSettings.initialize({ ...this.adapterSettings.settingsDict, ...newSettings });
            } else if (file !== settingsFiles[0]) {
                // Don't warn about the default settings file if it doesn't exist
                logger.warn(`Settings file ${file} does not exist.`);
            }
        }
    }

    public getSettings(): { [key: string]: any } {
        return this.adapterSettings.settingsDict;
    }
}

export class CliOutputChannel implements IOutputChannel {
    public readonly name: string;

    constructor(name: string) {
        this.name = name;
    }

    append(value: string): void {
        logger.info(`[${this.name}] ${value}`);
    }
    appendLine(value: string): void {
        logger.info(`[${this.name}] ${value}`);
    }
    replace(value: string): void {
        logger.info(`[${this.name}] ${value}`);
    }
    clear(): void {
        // No-op, we can't really clear the console
    }
    show(preserveFocus?: boolean): void {
        // No-op, the console is always visible in CLI
    }
    hide(): void {
        // No-op, we can't hide the console in CLI
    }
    dispose(): void {
        // No-op, nothing to dispose in CLI
    }
}
