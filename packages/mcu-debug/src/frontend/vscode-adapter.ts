// VscodeAdapter implements IHostAdapter using VS Code extension APIs.
import * as vscode from "vscode";
import * as fs from "fs";
import type { ProxyLaunchResults } from "@mcu-debug/shared";
import { ensureRemoteAgentProvisioned, getLastProxyHostEnv, handleDaemonCompatibility } from "./activate-proxy";
import { PROXY_START_CMD } from "./proxy-ext-policy";
import { HostConfig, ChainedConfig, isScalar, processVarSubstitution, mapConfigStrings, resolveVarMap } from "../adapter/servers/common";
import { IHostAdapter, ISWORTTView, IOutputChannel, ISerialPortView, IDebugSession, AdapterSettings } from "../common/host-adapter";
import { handleHostConfig } from "../common/proxy";
import { GraphConfiguration } from "../common/swo/common";
import { MCUDebugChannel } from "./dbgmsgs";
import { CDebugSession, CDebugChainedSessionItem } from "../common/cli-session";
import { GDBServerConsole } from "./server-console";
import { SWOWebview } from "./swo-view";
import { SerialPortView } from "./serial-view";
import { SymbolInformation } from "../adapter/symbols";
import { SerialParams } from "@mcu-debug/shared/serial-helper/SerialParams";

// It lives here (frontend/) so that common/ stays free of vscode imports.
export class VscodeAdapter implements IHostAdapter {
    adapterSettings: AdapterSettings = new AdapterSettings();
    constructor(private readonly context: vscode.ExtensionContext) {}

    showError(msg: string): void {
        vscode.window.showErrorMessage(msg);
    }

    showWarning(msg: string): void {
        vscode.window.showWarningMessage(msg);
    }

    showInfo(msg: string): void {
        vscode.window.showInformationMessage(msg);
    }

    initializeLocalSettings(): void {
        this.adapterSettings = new AdapterSettings();
        for (const section of ["mcu-debug", "cortex-debug"]) {
            const cfg = vscode.workspace.getConfiguration(section);
            this.collectSettingsFlat(cfg, section);
        }
        let settings = this.adapterSettings.settingsDict;
        const resolvedSettings = resolveVarMap(settings, "config:", undefined);
        settings = mapConfigStrings(settings, (str) => processVarSubstitution(str, resolvedSettings, "config:", undefined, "none"));
        const envVars: { [key: string]: string } = {};
        for (const key in process.env) {
            if (process.env.hasOwnProperty(key)) {
                envVars[key] = process.env[key]!;
            }
        }
        settings = mapConfigStrings(settings, (str) => processVarSubstitution(str, envVars, "env:", undefined, "none", true));
        this.adapterSettings.settingsDict = settings;
    }

    private collectSettingsFlat(obj: Object, prefix = ""): void {
        for (const [key, value] of Object.entries(obj)) {
            const fullKey = prefix ? `${prefix}.${key}` : key;
            // Check if value is a plain nested object (and not null or an array)
            if (value !== null && typeof value === "object" && !Array.isArray(value)) {
                this.collectSettingsFlat(value, fullKey);
            } else if (isScalar(value)) {
                this.adapterSettings.addSetting(fullKey, value.toString());
            }
        }
    }

    getSetting(section: string, key: string, defaultValue?: any): string | undefined {
        const returnValue = (value: any, defaultValue: any): string | undefined => {
            if (value === null || value === undefined) {
                return defaultValue;
            }
            if (!isScalar(value)) {
                throw new Error("vscode-adapter:getSetting: value must be a scalar");
            }
            return value.toString();
        };
        if (defaultValue !== undefined && !isScalar(defaultValue)) {
            throw new Error("vscode-adapter:getSetting:defaultValue must be a scalar value");
        }
        defaultValue = defaultValue === undefined ? undefined : defaultValue.toString();
        if (section) {
            // Make sure defaultValue is a string if provided.
            // Lookup without any translations for exact section and key first
            if (this.adapterSettings.hasSetting(`${section}.${key}`)) {
                // An adapter local setting takes precedence over VS Code configuration.
                return this.adapterSettings.getSetting(`${section}.${key}`);
            }
            let cfg = vscode.workspace.getConfiguration(section);
            if (cfg && cfg.has(key)) {
                const value = cfg.get<string | undefined | null>(key, defaultValue);
                return returnValue(value, defaultValue);
            }
        } else if (this.adapterSettings.hasSetting(key)) {
            return this.adapterSettings.getSetting(key);
        }
        key = section ? section + "." + key : key;
        const parts = key.split(".");
        if (parts.length > 1) {
            key = parts[parts.length - 1];
            section = parts.slice(0, parts.length - 1).join(".");
        } else {
            const value = vscode.workspace.getConfiguration().get<any | undefined | null>(key, defaultValue);
            return returnValue(value, defaultValue);
        }
        let cfg = vscode.workspace.getConfiguration(section);
        if (cfg && cfg.has(key)) {
            const value = cfg.get<any | undefined | null>(key, defaultValue);
            return returnValue(value, defaultValue);
        }
        return defaultValue;
    }

    getExtensionPath(): string {
        return this.context.extensionPath;
    }

    getGdbServerConsolePort(): Promise<number> {
        return GDBServerConsole.getBackendPort();
    }

    getUsedPorts(): number[] {
        return CDebugSession.getAllUsedPorts();
    }

    stopDebugging(session: IDebugSession): void {
        vscode.debug.stopDebugging(session as unknown as vscode.DebugSession);
    }

    async handleHostConfig(hostConfig: HostConfig | undefined, onDelete: () => void): Promise<void> {
        return handleHostConfig(hostConfig, onDelete);
    }

    getWorkspaceFilePath(): string | undefined {
        return vscode.workspace.workspaceFile?.fsPath;
    }

    findChainedSession(name: string): { parent: { config: any }; config: ChainedConfig } | undefined {
        return CDebugChainedSessionItem.FindByName(name);
    }

    debugMessage(msg: string): void {
        MCUDebugChannel.debugMessage(msg);
    }

    debugConsoleMessage(msg: string): void {
        if (vscode.debug.activeDebugSession) {
            vscode.debug.activeDebugSession.customRequest("output-message", { type: "console", message: msg });
        }
        this.debugMessage(msg);
    }

    debugConsoleError(msg: string): void {
        if (vscode.debug.activeDebugSession) {
            vscode.debug.activeDebugSession.customRequest("output-message", { type: "stderr", message: msg });
        }
        this.debugMessage("Error:" + msg);
    }

    getRemoteName(): string | undefined {
        return vscode.env.remoteName;
    }

    async showErrorWithChoice(msg: string, modal: boolean, ...choices: string[]): Promise<string | undefined> {
        return vscode.window.showErrorMessage(msg, { modal }, ...choices);
    }

    async executeProxyCommand<T>(command: string, ...args: unknown[]): Promise<T | null> {
        if (command === PROXY_START_CMD && vscode.env.remoteName !== undefined) {
            const agentRef = await ensureRemoteAgentProvisioned();
            const finalArgs = agentRef && args.length < 2 ? [...args, agentRef] : args;
            const result = await vscode.commands.executeCommand<T | null>(command, ...finalArgs);
            if (result && typeof result === "object" && "serverPort" in result) {
                const launchRes = result as unknown as ProxyLaunchResults;
                // Backfill platform/arch from cached ping when talking to an older mcu-debug-proxy
                // (e.g. 0.2.2) whose startProxyServer predates Discovery platform/arch fields.
                const hostEnv = getLastProxyHostEnv();
                if (!launchRes.platform && hostEnv?.platform) {
                    launchRes.platform = hostEnv.platform;
                }
                if (!launchRes.arch && hostEnv?.arch) {
                    launchRes.arch = hostEnv.arch;
                }
                const ok = await handleDaemonCompatibility(launchRes);
                if (!ok) {
                    return null;
                }
            }
            return result;
        }
        return vscode.commands.executeCommand<T | null>(command, ...args);
    }

    createSWORTTWebView(extensionPath: string, graphs: GraphConfiguration[]): ISWORTTView {
        return new SWOWebview(extensionPath, graphs);
    }

    createOutputChannel(name: string): IOutputChannel {
        return new VSCodeOutputChannel(name);
    }

    loadFunctionSymbols(session: any): SymbolInformation[] {
        let symbols: SymbolInformation[] = [];
        session.customRequest("load-function-symbols").then(
            async (result: any) => {
                try {
                    const filePath = result.file as string;
                    const fileContent = await fs.promises.readFile(filePath, "utf8");
                    const parsed = JSON.parse(fileContent, (key, value) => {
                        return key === "address" || key === "addressOrig" ? BigInt(value) : value;
                    });
                    symbols.push(...parsed.functionSymbols);
                    await fs.promises.unlink(filePath);
                } catch (e) {
                    MCUDebugChannel.debugMessage(`Error loading function symbols: ${e instanceof Error ? e.message : String(e)}`);
                    symbols = [];
                }
            },
            (error: any) => {
                MCUDebugChannel.debugMessage(`Error loading function symbols: ${error instanceof Error ? error.message : String(error)}`);
                symbols = [];
            },
        );

        return symbols;
    }

    async showQuickPick(items: { label: string; description?: string; detail?: string }[], opts?: { title?: string; placeHolder?: string }): Promise<string | undefined> {
        const result = await vscode.window.showQuickPick(items, {
            title: opts?.title,
            placeHolder: opts?.placeHolder,
            canPickMany: false,
            matchOnDescription: true,
            matchOnDetail: true,
        });
        return result?.label;
    }

    createSerialPortView(device: string, serialConfig: SerialParams, isNew: boolean, tcpPort: number): ISerialPortView {
        return SerialPortView.createOrGetTab(device, serialConfig, isNew, tcpPort);
    }

    showSerialPortError(device: string, serialConfig: SerialParams, reason: string): void {
        SerialPortView.showOpenError(device, serialConfig, reason);
        this.showError(reason);
    }
}
export class VSCodeOutputChannel implements IOutputChannel {
    private output: vscode.OutputChannel;
    constructor(name: string) {
        this.output = vscode.window.createOutputChannel(name);
    }

    get name(): string {
        return this.output.name;
    }

    append(value: string): void {
        this.output.append(value);
    }

    appendLine(value: string): void {
        this.output.appendLine(value);
    }

    clear(): void {
        this.output.clear();
    }

    show(preserveFocus?: boolean): void {
        this.output.show(preserveFocus);
    }

    hide(): void {
        this.output.hide();
    }

    replace(value: string): void {
        this.output.clear();
        this.output.append(value);
    }

    dispose(): void {
        this.output.dispose();
    }
}
