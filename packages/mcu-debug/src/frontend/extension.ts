// Copyright (c) 2026 MCU-Debug Authors.
// This source code is licensed under the MIT license found in the
// LICENSE-MIT file in the root directory of this source tree.

import * as vscode from "vscode";
import * as path from "path";
import * as os from "os";
import * as fs from "fs";

import { MCUDebugChannel } from "./dbgmsgs";
import { LiveWatchTreeProvider, LiveVariableNode } from "./views/live-watch";
import { EditableTreeViewProvider } from "./webview_tree/editable-tree";
import { CockpitPanel } from "./views/CockpitPanel";
import { SerialPortManager } from "../common/serial-manager";

import { RTTCore, SWOCore } from "../common/swo/swo-core";
import { ConfigurationArguments, RTTConsoleDecoderOpts, MCUDebugKeys, ChainedEvents, ChainedConfig, getHelperExecutable } from "../adapter/servers/common";
import { Reporting } from "../analytics/reporting";

import { McuDebugConfigurationProvider } from "./configprovider";
import { VscodeAdapter } from "./vscode-adapter";
import { setHostAdapter, IDebugSession } from "../common/host-adapter";
import { SocketRTTSource, SocketSWOSource, PeMicroSocketSource } from "../common/swo/sources/socket";
import { FifoSWOSource } from "../common/swo/sources/fifo";
import { FileSWOSource } from "../common/swo/sources/file";
import { SerialSWOSource } from "../common/swo/sources/serial";
import { UsbSWOSource } from "../common/swo/sources/usb";
import { SymbolInformation } from "../adapter/symbols";
import { IOTerminal } from "./io-terminal";
import { GDBServerConsole } from "./server-console";
import { CDebugSession, CDebugChainedSessionItem } from "../common/cli-session";
import { ServerConsoleLog } from "../adapter/server-console-log";
import { logger } from "../common/logger";
import { VscodeOutputChannelTransport } from "./vscode-transport";
import { isVarRefGlobalOrStatic } from "../adapter/var-scopes";
import { getWSLNetworkingMode, ProvisioningResults, ProxyProvisionRequest, setDevelopmentModeEnvVars } from "@mcu-debug/shared";
import { handleRTTConfigureEvent } from "../common/rtt-source";
import { AICockpit } from "./ai-cockpit";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "fs";
import { checkProxyCommand, ensureRemoteAgentProvisioned, probeAgentStatusCommand, promptProxyInstallOnce, registerProxyHello } from "./activate-proxy";
import { PROXY_START_CMD } from "./proxy-ext-policy";
interface SVDInfo {
    expression: RegExp;
    path: string;
}
class ServerStartedPromise {
    constructor(
        public readonly name: string,
        public readonly promise: Promise<vscode.DebugSessionCustomEvent>,
        public readonly resolve: any,
        public readonly reject: any,
    ) {}
}

export class MCUDebugExtension {
    private gdbServerConsole: GDBServerConsole | null = null;

    private liveWatchProvider!: LiveWatchTreeProvider;
    private liveWatchWebview!: EditableTreeViewProvider;
    public cockpitPanel!: CockpitPanel;

    private SVDDirectory: SVDInfo[] = [];
    private functionSymbols: SymbolInformation[] = [];
    private serverStartedEvent: ServerStartedPromise | null = null;
    private serialPortManager: SerialPortManager;

    constructor(private context: vscode.ExtensionContext) {
        this.serialPortManager = new SerialPortManager();
    }

    public async initialize() {
        const context: vscode.ExtensionContext = this.context;
        const config = vscode.workspace.getConfiguration("mcu-debug");
        this.startServerConsole(context, config.get(MCUDebugKeys.SERVER_LOG_FILE_NAME, "")); // Creates the object only; the TCP server is started on first use

        try {
            // Auto-write/update wrapper scripts
            this.ensureWrapperScripts(context.extension.extensionPath);

            // Check PATH and prompt if necessary (delayed by 20 seconds)
            setTimeout(() => {
                const promptDismissedKey = "mcu-debug.cliPromptDismissed";
                if (!this.isBinDirInPath() && !context.globalState.get<boolean>(promptDismissedKey, false)) {
                    vscode.window.showInformationMessage("The mcu-debug CLI tools are ready. Would you like to add them to your PATH?", "Yes", "No", "Don't Ask Again").then((selection) => {
                        if (selection === "Yes") {
                            vscode.commands.executeCommand("mcu-debug.installCli");
                        } else if (selection === "No") {
                            return;
                        } else if (selection === "Don't Ask Again") {
                            context.globalState.update(promptDismissedKey, true);
                        }
                    });
                }
            }, 20000);
        } catch (error) {
            MCUDebugChannel.debugMessage("Failed to write wrapper files needed by CLI tools: " + error);
            vscode.window.showWarningMessage("Failed to write wrapper files needed by CLI tools: " + error);
        }

        this.cockpitPanel = new CockpitPanel(context.extensionUri);
        AICockpit.getInstance(context);
        context.subscriptions.push(
            vscode.window.registerWebviewViewProvider(CockpitPanel.viewId, this.cockpitPanel),
            vscode.commands.registerCommand("mcu-debug.cockpit.addUart", () => {
                // TODO: show port picker and call this.cockpitPanel.addTab(new UartManagedTab(...))
                vscode.window.showInformationMessage("Add UART — not yet implemented");
            }),
            // The webview's right-click menu passes back the data-vscode-context of the
            // element under the pointer, which carries the tab that was clicked.
            vscode.commands.registerCommand("mcu-debug.cockpit.clear", (menuContext?: { tabId?: string }) => {
                this.cockpitPanel.clearTab(menuContext?.tabId);
            }),
        );

        this.liveWatchProvider = new LiveWatchTreeProvider(this.context);
        this.liveWatchWebview = new EditableTreeViewProvider(this.context.extensionUri, this.liveWatchProvider);
        this.liveWatchProvider.setRefreshCallback(() => this.liveWatchWebview.refresh());
        this.liveWatchProvider.setUpdateItemsCallback((items) => this.liveWatchWebview.updateComposite(items));
        context.subscriptions.push(vscode.window.registerWebviewViewProvider("mcu-debug.liveWatch", this.liveWatchWebview));

        vscode.commands.executeCommand("setContext", `mcu-debug:${MCUDebugKeys.VARIABLE_DISPLAY_MODE}`, config.get(MCUDebugKeys.VARIABLE_DISPLAY_MODE, true));

        const uriHandler = new MyUriHandler(this.context);
        context.subscriptions.push(
            vscode.window.registerUriHandler(uriHandler),
            vscode.commands.registerCommand("mcu-debug.varHexModeTurnOn", this.variablesNaturalMode.bind(this, false)),
            vscode.commands.registerCommand("mcu-debug.varHexModeTurnOff", this.variablesNaturalMode.bind(this, true)),
            vscode.commands.registerCommand("mcu-debug.toggleVariableHexFormat", this.toggleVariablesHexMode.bind(this)),

            vscode.commands.registerCommand("mcu-debug.examineMemory", this.examineMemory.bind(this)),

            vscode.commands.registerCommand("mcu-debug.resetDevice", this.resetDevice.bind(this)),
            vscode.commands.registerCommand("mcu-debug.pauseAll", this.pauseAll.bind(this)),
            vscode.commands.registerCommand("mcu-debug.resumeAll", this.resumeAll.bind(this)),

            vscode.commands.registerCommand("mcu-debug.listAvailableSerialPorts", (noDisplay?: boolean) => this.serialPortManager.listAvailablePortsCmd(noDisplay)),

            // Two separate diagnostics, because "proxy" means two things. This one is about the
            // companion *extension*: is it reachable, and do the versions agree? The answer
            // cannot be obtained from vscode.extensions in a remote window -- see
            // activate-proxy.ts -- so this asks the proxy directly.
            vscode.commands.registerCommand("mcu-debug.checkProxyExtension", () => checkProxyCommand(context)),
            // ...and this one is about the long-lived `mcu-debug-agent proxy` daemon (the Probe Agent) on
            // the machine with the probe, which outlives every window and was invisible from here.
            vscode.commands.registerCommand("mcu-debug.probeAgentStatus", () => probeAgentStatusCommand(context)),

            vscode.commands.registerCommand("mcu-debug.liveWatch.addExpr", this.addLiveWatchExpr.bind(this)),
            vscode.commands.registerCommand("mcu-debug.liveWatch.removeExpr", this.removeLiveWatchExpr.bind(this)),
            vscode.commands.registerCommand("mcu-debug.liveWatch.editExpr", this.editLiveWatchExpr.bind(this)),
            vscode.commands.registerCommand("mcu-debug.liveWatch.addToLiveWatch", this.addToLiveWatch.bind(this)),
            vscode.commands.registerCommand("mcu-debug.liveWatch.moveUp", this.moveUpLiveWatchExpr.bind(this)),
            vscode.commands.registerCommand("mcu-debug.liveWatch.moveDown", this.moveDownLiveWatchExpr.bind(this)),

            vscode.commands.registerCommand("mcu-debug.depositProvision", (data: ProvisioningResults) => this.depositProvision(data)),

            vscode.commands.registerCommand("mcu-debug.cockpit.startDebugSession", (arg: string | undefined) => {
                AICockpit.getInstance(this.context)?.startDebugSession(arg);
            }),

            vscode.commands.registerCommand("mcu-debug.installCli", () => {
                context.globalState.update("mcu-debug.cliPromptDismissed", true);
                const installerScriptPath = path.join(context.extensionPath, "support", "install-cli.js");
                const terminal = vscode.window.createTerminal({
                    name: "mcu-debug CLI Installer",
                });
                terminal.sendText(`node "${installerScriptPath}"`);
                terminal.show();
            }),

            vscode.workspace.onDidChangeConfiguration(this.settingsChanged.bind(this)),
            vscode.debug.onDidReceiveDebugSessionCustomEvent(this.receivedCustomEvent.bind(this)),
            vscode.debug.onDidStartDebugSession(this.debugSessionStarted.bind(this)),
            vscode.debug.onDidTerminateDebugSession(this.debugSessionTerminated.bind(this)),

            vscode.debug.registerDebugConfigurationProvider("mcu-debug", new McuDebugConfigurationProvider(context, this.serialPortManager)),
        );
    }

    public static getActiveCDSession() {
        const session = vscode.debug.activeDebugSession;
        if (session?.type === "mcu-debug") {
            return session;
        }
        return null;
    }

    private resetDevice() {
        let session: IDebugSession | null = MCUDebugExtension.getActiveCDSession();
        if (session) {
            let mySession = CDebugSession.FindSession(session);
            const parentConfig = mySession?.config?.pvtParent;
            while (mySession && parentConfig) {
                // We have a parent. See if our life-cycle is managed by our parent, if so
                // send a reset to the parent instead
                const chConfig = mySession.config?.pvtMyConfigFromParent as ChainedConfig;
                if (chConfig?.lifecycleManagedByParent && parentConfig.__sessionId) {
                    // __sessionId is not documented but has existed forever and used by VSCode itself
                    mySession = CDebugSession.FindSessionById(parentConfig.__sessionId);
                    if (!mySession) {
                        break;
                    }
                    session = mySession.session || session;
                } else {
                    break;
                }
            }
            session.customRequest("reset-device", "reset");
        }
    }

    private pauseAll() {
        for (const s of CDebugSession.CurrentSessions) {
            if (s.status === "running") {
                s.session.customRequest("pause", { threadId: 1 });
            }
        }
    }

    private resumeAll() {
        for (const s of CDebugSession.CurrentSessions) {
            if (s.status === "stopped") {
                s.session.customRequest("continue", { threadId: 1, singleThread: false });
            }
        }
    }

    private updateSessionContext() {
        const sessions = CDebugSession.CurrentSessions;
        vscode.commands.executeCommand("setContext", `mcu-debug:${MCUDebugKeys.CHAINED_SESSIONS_ACTIVE}`, sessions.length > 1);
        vscode.commands.executeCommand(
            "setContext",
            `mcu-debug:${MCUDebugKeys.HAS_RUNNING_SESSIONS}`,
            sessions.some((s) => s.status === "running"),
        );
        vscode.commands.executeCommand(
            "setContext",
            `mcu-debug:${MCUDebugKeys.HAS_STOPPED_SESSIONS}`,
            sessions.some((s) => s.status === "stopped"),
        );
    }

    /**
     * Only constructs the console. The TCP server behind it is started lazily, on the first
     * debug session that asks for its port -- we activate on `onStartupFinished`, so starting it
     * here would bind a port in every window whether or not it is ever used to debug. A failure
     * to bind now surfaces from resolveDebugConfiguration(), where it is in context and where the
     * user can act on it.
     */
    private startServerConsole(context: vscode.ExtensionContext, logFName: string = ""): void {
        try {
            this.gdbServerConsole = new GDBServerConsole(context, logFName);
        } catch (e: any) {
            this.gdbServerConsole?.dispose();
            this.gdbServerConsole = null;
            vscode.window.showErrorMessage(`Could not create gdb-server-console. Please report this problem. ${e.toString()}`);
        }
    }

    private settingsChanged(e: vscode.ConfigurationChangeEvent) {
        if (e.affectsConfiguration(`mcu-debug.${MCUDebugKeys.VARIABLE_DISPLAY_MODE}`)) {
            const config = vscode.workspace.getConfiguration("mcu-debug");
            const isHex = config.get(MCUDebugKeys.VARIABLE_DISPLAY_MODE, true) ? false : true;
            let foundStopped = false;
            for (const s of CDebugSession.CurrentSessions) {
                try {
                    // Session may not have actually started according to VSCode but we know of it
                    if (this.isDebugging(s.session)) {
                        s.session.customRequest("set-var-format", { hex: isHex }).then(() => {
                            if (s.status === "stopped" && this.liveWatchProvider?.isSameSession(s.session)) {
                                this.liveWatchProvider?.refresh();
                            }
                        });
                        if (s.status === "stopped") {
                            foundStopped = true;
                        }
                    }
                } catch (e) {
                    console.error("set-var-format", e);
                }
            }
            if (!foundStopped) {
                const fmt = isHex ? "hex" : "dec";
                const msg = `mcu-debug: Variables window format "${fmt}" will take effect next time the session pauses`;
                vscode.window.showInformationMessage(msg);
            }
        }
        if (e.affectsConfiguration(`mcu-debug.${MCUDebugKeys.SERVER_LOG_FILE_NAME}`)) {
            const config = vscode.workspace.getConfiguration("mcu-debug");
            const fName = config.get(MCUDebugKeys.SERVER_LOG_FILE_NAME, "");
            this.gdbServerConsole?.createLogFile(fName);
        }
    }

    private getSVDFile(device: string): string {
        const entry = this.SVDDirectory.find((de) => de.expression.test(device));
        return entry ? entry.path : "";
    }

    public registerSVDFile(expression: RegExp | string, path: string): void {
        if (typeof expression === "string") {
            expression = new RegExp(`^${expression}$`, "");
        }

        this.SVDDirectory.push({ expression: expression, path: path });
    }

    private examineMemory() {
        const cmd = "mcu-debug.memory-view.addMemoryView";
        vscode.commands.executeCommand(cmd).then(
            () => {},
            (e) => {
                const installExt = "Install MemoryView Extension";
                vscode.window
                    .showErrorMessage(
                        `Unable to execute ${cmd}. Perhaps the MemoryView extension is not installed. ` + "Please install extension and try again. A restart may be needed",
                        {
                            title: installExt,
                        },
                        {
                            title: "Cancel",
                        },
                    )
                    .then((v) => {
                        if (v && v.title === installExt) {
                            vscode.commands.executeCommand("workbench.extensions.installExtension", "mcu-debug.memory-view");
                        }
                    });
            },
        );
    }

    private getConfigSource(config: vscode.WorkspaceConfiguration, section: string): [vscode.ConfigurationTarget, boolean] {
        const configurationTargetMapping: [string, vscode.ConfigurationTarget][] = [
            ["workspaceFolder", vscode.ConfigurationTarget.WorkspaceFolder],
            ["workspace", vscode.ConfigurationTarget.Workspace],
            ["global", vscode.ConfigurationTarget.Global],
            // Modify user settings if setting isn't configured yet
            ["default", vscode.ConfigurationTarget.Global],
        ];
        const info = config.inspect(section);
        for (const inspectKeySuffix of ["LanguageValue", "Value"]) {
            for (const mapping of configurationTargetMapping) {
                const [inspectKeyPrefix, mappingTarget] = mapping;
                const inspectKey = inspectKeyPrefix + inspectKeySuffix;
                if (info && (info as any)[inspectKey] !== undefined) return [mappingTarget, inspectKeySuffix == "LanguageValue"];
            }
        }
        // Shouldn't get here unless new configuration targets get added to the
        // VSCode API, only those sources have values for this setting, and this
        // setting doesn't have a default value. Still, do something rational
        // just in case.
        return [vscode.ConfigurationTarget.Global, false];
    }

    // Settings changes
    private variablesNaturalMode(newVal: boolean, cxt?: any) {
        // 'cxt' contains the treeItem on which this menu was invoked. Maybe we can do something
        // with it later
        const config = vscode.workspace.getConfiguration("mcu-debug");

        vscode.commands.executeCommand("setContext", `mcu-debug:${MCUDebugKeys.VARIABLE_DISPLAY_MODE}`, newVal);
        try {
            const [target, languageOverride] = this.getConfigSource(config, MCUDebugKeys.VARIABLE_DISPLAY_MODE);
            config.update(MCUDebugKeys.VARIABLE_DISPLAY_MODE, newVal, target, languageOverride);
        } catch (e) {
            console.error(e);
        }
    }

    private toggleVariablesHexMode() {
        // 'cxt' contains the treeItem on which this menu was invoked. Maybe we can do something
        // with it later
        const config = vscode.workspace.getConfiguration("mcu-debug");
        const curVal = config.get(MCUDebugKeys.VARIABLE_DISPLAY_MODE, true);
        const newVal = !curVal;
        vscode.commands.executeCommand("setContext", `mcu-debug:${MCUDebugKeys.VARIABLE_DISPLAY_MODE}`, newVal);
        try {
            const [target, languageOverride] = this.getConfigSource(config, MCUDebugKeys.VARIABLE_DISPLAY_MODE);
            config.update(MCUDebugKeys.VARIABLE_DISPLAY_MODE, newVal, target, languageOverride);
        } catch (e) {
            console.error(e);
        }
    }

    // Debug Events
    private debugSessionStarted(session: vscode.DebugSession) {
        if (session.type !== "mcu-debug") {
            return;
        }

        const newSession = CDebugSession.NewSessionStarted(session);
        this.updateSessionContext();

        this.functionSymbols = [];
        session.customRequest("get-arguments").then(
            (args) => {
                newSession.config = args;
                let svdfile = args.svdFile;
                if (!svdfile) {
                    svdfile = this.getSVDFile(args.device);
                }

                Reporting.beginSession(session.id, args as ConfigurationArguments);

                if (newSession.swoSource) {
                    this.initializeSWO(session, args);
                }
                if (Object.keys(newSession.rttPortMap).length > 0) {
                    this.initializeRTT(session, args);
                }
            },
            (error) => {
                vscode.window.showErrorMessage(`Internal Error: Could not get startup arguments. Many debug functions can fail. Please report this problem. Error: ${error}`);
            },
        );
    }

    private debugSessionTerminated(session: vscode.DebugSession) {
        if (session.type !== "mcu-debug") {
            return;
        }
        const mySession = CDebugSession.FindSession(session);
        try {
            Reporting.endSession(session.id);

            this.liveWatchProvider?.debugSessionTerminated(session);
            if (mySession?.swo) {
                mySession.swo.debugSessionTerminated();
            }
            if (mySession?.swoSource) {
                mySession.swoSource.dispose();
            }
            if (mySession?.rtt) {
                mySession.rtt.debugSessionTerminated();
            }
            if (mySession?.rttPortMap) {
                for (const ch of Object.keys(mySession.rttPortMap)) {
                    mySession.rttPortMap[Number(ch)].dispose();
                }
                mySession.rttPortMap = {};
            }
        } catch (e: any) {
            vscode.window.showInformationMessage(`Debug session did not terminate cleanly ${e}\n${e ? e.stackstrace : ""}. Please report this problem`);
        } finally {
            CDebugSession.RemoveSession(session);
            this.updateSessionContext();
        }
    }

    private receivedCustomEvent(e: vscode.DebugSessionCustomEvent) {
        const session = e.session;
        if (session.type !== "mcu-debug") {
            return;
        }
        switch (e.event) {
            case "custom-stop":
                this.receivedStopEvent(e);
                break;
            case "custom-continued":
                this.receivedContinuedEvent(e);
                break;
            case "swo-configure":
                this.receivedSWOConfigureEvent(e);
                break;
            case "rtt-configure":
                this.receivedRTTConfigureEvent(e);
                break;

            case "post-initialized":
                this.receivedPostInitializedEvent(e);
                break;
            case "record-event":
                this.receivedEvent(e);
                break;
            case "custom-event-post-connect-server":
                this.receivedPostConnectServerEvent(e);
                break;
            case "custom-event-post-start-server":
                this.startChainedConfigs(e, ChainedEvents.POSTSTART);
                break;
            case "custom-event-post-start-gdb":
                this.startChainedConfigs(e, ChainedEvents.POSTINIT);
                break;
            case "custom-event-session-terminating":
                ServerConsoleLog(`Got event for sessions terminating PID=${process.pid}`);
                this.endChainedConfigs(e);
                break;
            case "custom-event-session-reset":
                this.resetOrResartChained(e, "reset");
                break;
            case "custom-event-popup": {
                const msg = e.body.info?.message;
                switch (e.body.info?.type) {
                    case "warning":
                        vscode.window.showWarningMessage(msg);
                        break;
                    case "error":
                        vscode.window.showErrorMessage(msg);
                        break;
                    default:
                        vscode.window.showInformationMessage(msg);
                        break;
                }
                break;
            }
            case "custom-event-ports-allocated":
                this.registerPortsAsUsed(e);
                break;
            case "custom-event-ports-done":
                this.signalPortsAllocated(e);
                break;
            case "custom-live-watch-updates":
                this.liveWatchProvider?.receivedVariableUpdates(e);
                break;
            case "custom-live-watch-connected":
                this.liveWatchProvider?.liveWatchConnected(e);
                break;
            default:
                break;
        }
    }

    private receivedPostConnectServerEvent(e: vscode.DebugSessionCustomEvent) {
        // Handle the post-connect-server event here
        this.liveWatchProvider?.debugSessionStarted(e);
    }

    private receivedPostInitializedEvent(e: vscode.DebugSessionCustomEvent) {}

    private signalPortsAllocated(e: vscode.DebugSessionCustomEvent) {
        if (this.serverStartedEvent) {
            this.serverStartedEvent.resolve(e);
            this.serverStartedEvent = null;
        }
    }

    private registerPortsAsUsed(e: vscode.DebugSessionCustomEvent) {
        // We can get this event before the session starts
        const mySession = CDebugSession.GetSession(e.session);
        mySession.addUsedPorts(e.body?.info || []);
    }

    private async startChainedConfigs(e: vscode.DebugSessionCustomEvent, evType: ChainedEvents) {
        const adapterArgs = e?.body?.info as ConfigurationArguments;
        const cDbgParent = CDebugSession.GetSession(e.session, adapterArgs);
        if (!adapterArgs || !adapterArgs.chainedConfigurations?.enabled) {
            return;
        }
        const unique = adapterArgs.chainedConfigurations.launches.filter((x, ix) => {
            return ix === adapterArgs.chainedConfigurations.launches.findIndex((v, ix) => v.name === x.name);
        });
        const filtered = unique.filter((launch) => {
            return launch.enabled && launch.waitOnEvent === evType && launch.name;
        });

        let delay = 0;
        let count = filtered.length;
        for (const launch of filtered) {
            count--;
            const childOptions: vscode.DebugSessionOptions = {
                consoleMode: vscode.DebugConsoleMode.Separate,
                noDebug: adapterArgs.noDebug,
                compact: false,
            };
            if (launch.lifecycleManagedByParent) {
                // VSCode 'lifecycleManagedByParent' does not work as documented. The fact that there
                // is a parent means it is managed and 'lifecycleManagedByParent' if ignored.
                childOptions.lifecycleManagedByParent = true;
                childOptions.parentSession = e.session;
            }
            delay += Math.max(launch.delayMs || 0, 0);
            const child = new CDebugChainedSessionItem(cDbgParent, launch, childOptions);
            const folder = this.getWsFolder(launch.folder, e.session.workspaceFolder, launch.name);
            if (!folder && launch.folder) {
                vscode.window.showErrorMessage(
                    `Chained configuration for '${launch.name}' specified folder is '${launch.folder}' which is not part of the current workspace. Cannot launch this configuration.`,
                );
                continue;
            }
            setTimeout(() => {
                vscode.debug.startDebugging(folder, launch.name, childOptions).then(
                    (success) => {
                        if (!success) {
                            vscode.window.showErrorMessage("Failed to launch chained configuration " + launch.name);
                        }
                        CDebugChainedSessionItem.RemoveItem(child);
                    },
                    (e) => {
                        vscode.window.showErrorMessage(`Failed to launch chained configuration ${launch.name}: ${e}`);
                        CDebugChainedSessionItem.RemoveItem(child);
                    },
                );
            }, delay);
            if (launch && launch.detached && count > 0) {
                try {
                    const prevStartedPromise = new Promise<vscode.DebugSessionCustomEvent>((resolve, reject) => {
                        this.serverStartedEvent = new ServerStartedPromise(launch.name, prevStartedPromise, resolve, reject);
                    });
                    let to: NodeJS.Timeout | undefined = undefined;
                    to = setTimeout(() => {
                        if (this.serverStartedEvent) {
                            this.serverStartedEvent.reject(new Error(`Timeout starting chained session: ${launch.name}`));
                            this.serverStartedEvent = null;
                        }
                        to = undefined;
                    }, 5000);
                    await prevStartedPromise;
                    if (to) {
                        clearTimeout(to);
                    }
                } catch (e) {
                    vscode.window.showErrorMessage(`Detached chained configuration launch failed? Aborting rest. Error: ${e}`);
                    break; // No more children after this error
                }
                delay = 0;
            } else {
                delay += 5;
            }
        }
    }

    private endChainedConfigs(e: vscode.DebugSessionCustomEvent) {
        const mySession = CDebugSession.FindSession(e.session);
        if (mySession && mySession.hasChildren()) {
            // Note that we may not be the root, but we have children. Also we do not modify the tree while iterating it
            const deathList: CDebugSession[] = [];
            const orphanList: CDebugSession[] = [];
            mySession.broadcastDFS((s) => {
                if (s === mySession) {
                    return;
                }
                if (s.config.pvtMyConfigFromParent.lifecycleManagedByParent) {
                    deathList.push(s); // Qualifies to be terminated
                } else {
                    orphanList.push(s); // This child is about to get orphaned
                }
            }, false);

            // According to current scheme, there should not be any orphaned children.
            while (orphanList.length > 0) {
                const s = orphanList.pop();
                if (s) {
                    s.moveToRoot(); // Or should we move to our parent. TODO: fix for when we are going to have grand children
                }
            }

            while (deathList.length > 0) {
                const s = deathList.pop();
                if (!s || !s.session) {
                    continue;
                }
                // We cannot actually use the following API. We have to do this ourselves. Probably because we own
                // the lifetime management.
                // vscode.debug.stopDebugging(s.session);
                ServerConsoleLog(`Sending custom-stop-debugging to ${s.session.name} PID=${process.pid}`);
                s.session.customRequest("custom-stop-debugging", e.body.info).then(
                    () => {},
                    (reason) => {
                        vscode.window.showErrorMessage(`mcu-debug: Bug? session.customRequest('set-stop-debugging-type', ... failed ${reason}\n`);
                    },
                );
            }
            // Following does not work. Apparently, a customRequest cannot be sent probably because this session is already
            // terminating.
            // mySession.session.customRequest('notified-children-to-terminate');
        }
    }

    private resetOrResartChained(e: vscode.DebugSessionCustomEvent, type: "reset" | "restart") {
        const mySession = CDebugSession.FindSession(e.session);
        if (mySession && mySession.hasChildren()) {
            mySession.broadcastDFS((s) => {
                if (s === mySession) {
                    return;
                }
                if (s.config.pvtMyConfigFromParent.lifecycleManagedByParent) {
                    s.session.customRequest("reset-device", type).then(
                        () => {},
                        (reason) => {},
                    );
                }
            }, false);
        }
    }

    private getWsFolder(folder: string, def: vscode.WorkspaceFolder | undefined, childName: string): vscode.WorkspaceFolder | undefined {
        if (folder && def) {
            const orig = folder;
            const normalize = (fsPath: string) => {
                fsPath = path.normalize(fsPath).replace(/\\/g, "/");
                fsPath = fsPath === "/" ? fsPath : fsPath.replace(/\/+$/, "");
                if (process.platform === "win32") {
                    fsPath = fsPath.toLowerCase();
                }
                return fsPath;
            };
            // Folder is always a full path name
            folder = normalize(folder);
            for (const f of vscode.workspace.workspaceFolders || []) {
                const tmp = normalize(f.uri.fsPath);
                if (f.uri.fsPath === folder || f.name === folder || tmp === folder) {
                    return f;
                }
            }
            vscode.window.showInformationMessage(
                `Chained configuration for '${childName}' specified folder is '${orig}' normalized path is '${folder}'` + " did not match any workspace folders. Using parents folder.",
            );
        }
        return def;
    }

    private getCurrentArgs(session: IDebugSession | null | undefined): ConfigurationArguments | undefined {
        if (!session) {
            const currentSession = vscode.debug.activeDebugSession;
            if (!currentSession || currentSession.type !== "mcu-debug") {
                return undefined;
            }
            session = currentSession;
        }
        const ourSession = CDebugSession.FindSession(session);
        if (ourSession) {
            return ourSession.config as ConfigurationArguments;
        }
        return session.configuration as unknown as ConfigurationArguments;
    }

    // Assuming 'session' valid and it is a mcu-debug session
    private isDebugging(session: IDebugSession) {
        const args = this.getCurrentArgs(session);
        return args?.noDebug !== true; // If it is exactly equal to 'true' we are doing a 'run without debugging'
    }

    private receivedStopEvent(e: vscode.DebugSessionCustomEvent) {
        const mySession = CDebugSession.FindSession(e.session);
        if (mySession) {
            mySession.status = "stopped";
            this.updateSessionContext();
            this.liveWatchProvider?.debugStopped(e.session);
            if (mySession.swo) {
                mySession.swo.debugStopped();
            }
            if (mySession.rtt) {
                mySession.rtt.debugStopped();
            }
        }
    }

    private receivedContinuedEvent(e: vscode.DebugSessionCustomEvent) {
        const mySession = CDebugSession.FindSession(e.session);
        if (mySession) {
            mySession.status = "running";
            this.updateSessionContext();
            this.liveWatchProvider?.debugContinued(e.session);
            if (mySession.swo) {
                mySession.swo.debugContinued();
            }
            if (mySession.rtt) {
                mySession.rtt.debugContinued();
            }
        }
    }

    private receivedEvent(e: vscode.DebugSessionCustomEvent) {
        const str = JSON.stringify(e.body);
        // console.log(`Event: ${e.body.category}, ${e.body.action}, ${e.body.label}, ${str}`);
        Reporting.sendEvent(e.event, { body: str });
    }

    private receivedSWOConfigureEvent(e: vscode.DebugSessionCustomEvent) {
        const mySession = CDebugSession.GetSession(e.session);
        if (e.body.type === "socket") {
            let src: SocketSWOSource | PeMicroSocketSource;
            const decoderSpec = mySession.config.swoConfig.pre_decoder;
            if (mySession.config.servertype === "pe") {
                src = new PeMicroSocketSource(e.body.port, decoderSpec);
            } else {
                src = new SocketSWOSource(e.body.port, decoderSpec);
            }
            mySession.swoSource = src;
            this.initializeSWO(e.session, e.body.args);
            src.start().then(
                () => {
                    MCUDebugChannel.debugMessage(`Connected after ${src.nTries} tries`);
                    // Do nothing...
                },
                (e) => {
                    vscode.window.showErrorMessage(`Could not open SWO TCP port ${e.body.port} ${e} after ${src.nTries} tries`);
                },
            );
            return;
        } else if (e.body.type === "fifo") {
            mySession.swoSource = new FifoSWOSource(e.body.path);
        } else if (e.body.type === "file") {
            mySession.swoSource = new FileSWOSource(e.body.path);
        } else if (e.body.type === "serial") {
            mySession.swoSource = new SerialSWOSource(e.body.device, e.body.baudRate);
        } else if (e.body.type === "usb") {
            mySession.swoSource = new UsbSWOSource(e.body.device, e.body.port);
        }

        this.initializeSWO(e.session, e.body.args);
    }

    private receivedRTTConfigureEvent(e: vscode.DebugSessionCustomEvent) {
        const mySession = CDebugSession.GetSession(e.session);
        handleRTTConfigureEvent(e.body, mySession, (decoder: RTTConsoleDecoderOpts, src: SocketRTTSource) => {
            const newTerminal = new IOTerminal(decoder, src);
            if (vscode.debug.activeDebugConsole) {
                vscode.debug.activeDebugConsole.appendLine(`Created RTT terminal for channel ${decoder.port} on tcp port ${decoder.pvtTcpPort}`);
            }
        });
    }

    private initializeSWO(session: vscode.DebugSession, args: ConfigurationArguments) {
        const mySession = CDebugSession.FindSession(session);
        if (!mySession) {
            return;
        }
        if (!mySession.swoSource) {
            vscode.window.showErrorMessage("Tried to initialize SWO Decoding without a SWO data source");
            return;
        }

        if (!mySession.swo) {
            mySession.swo = new SWOCore(session, mySession.swoSource, args, this.context.extensionPath);
        }
    }

    private initializeRTT(session: vscode.DebugSession, args: ConfigurationArguments) {
        const mySession = CDebugSession.FindSession(session);
        if (mySession && !mySession.rtt) {
            mySession.rtt = new RTTCore(mySession.rttPortMap, args, this.context.extensionPath);
        }
    }

    private addLiveWatchExpr() {
        this.liveWatchWebview.add();
    }

    private addToLiveWatch(arg: any) {
        if (!arg || !arg.sessionId) {
            return;
        }
        const mySession = CDebugSession.FindSessionById(arg.sessionId);
        if (!mySession) {
            vscode.window.showErrorMessage(`addToLiveWatch: Unknown debug session id ${arg.sessionId}`);
            return;
        }
        const parent = arg.container;
        const parentVarRef = parent ? parent.variablesReference : 0;
        if (!parent || !isVarRefGlobalOrStatic(parentVarRef)) {
            vscode.window.showErrorMessage(`Cannot add ${arg.variable?.evaluateName} to Live Watch. Must be a global or static variable`);
            return;
        }
        const expr = arg.variable?.evaluateName;
        this.liveWatchProvider.addWatchExpr(expr);
    }

    private removeLiveWatchExpr(node: any) {
        this.liveWatchProvider.removeWatchExpr(node);
    }

    private editLiveWatchExpr(node: any) {
        this.liveWatchProvider.editNode(node);
    }

    private moveUpLiveWatchExpr(node: any) {
        this.liveWatchProvider.moveUpNode(node);
    }

    private moveDownLiveWatchExpr(node: any) {
        this.liveWatchProvider.moveDownNode(node);
    }

    private ensureWrapperScripts(extensionPath: string) {
        const binDir = path.join(os.homedir(), ".mcu-debug", "bin");
        try {
            mkdirSync(binDir, { recursive: true });

            const serverExePath = getHelperExecutable(extensionPath);
            if (!existsSync(serverExePath)) {
                MCUDebugChannel.debugMessage(`Wrapper script creation failed. Missing mcu-debug-agent executable at ${serverExePath}`);
                return;
            }
            const fSlashPath = serverExePath.replace(/\\/g, "/");

            // macOS & Linux wrapper
            const bashWrapperPath = path.join(binDir, "mcu-debug");
            const bashContent = `#!/usr/bin/env bash
exec "${fSlashPath}" "\$@"
`;

            // Windows wrapper
            const winWrapperPath = path.join(binDir, "mcu-debug.cmd");
            const windowsExtPath = path.normalize(fSlashPath);
            const winContent = `@"${windowsExtPath}" %*
`;

            this.writeIfDifferent(bashWrapperPath, bashContent, true);
            this.writeIfDifferent(winWrapperPath, winContent, false);
        } catch (error) {
            MCUDebugChannel.debugMessage(`Failed to create wrapper scripts directory: ${error}`);
        }
    }

    private writeIfDifferent(filePath: string, content: string, setExecutable: boolean) {
        let shouldWrite = true;
        if (existsSync(filePath)) {
            try {
                const existing = readFileSync(filePath, "utf8");
                if (existing === content) {
                    shouldWrite = false;
                }
            } catch {}
        }
        if (shouldWrite) {
            try {
                writeFileSync(filePath, content, { mode: setExecutable ? 0o755 : undefined });
            } catch (error) {
                MCUDebugChannel.debugMessage(`Failed to write wrapper script ${filePath}: ${error}`);
            }
        }
    }

    private isBinDirInPath(): boolean {
        const binDir = path.resolve(os.homedir(), ".mcu-debug", "bin").toLowerCase();
        const paths = (process.env.PATH || "").split(path.delimiter);
        for (const p of paths) {
            try {
                if (path.resolve(p).toLowerCase() === binDir) {
                    return true;
                }
            } catch {}
        }
        return false;
    }

    private depositProvision(data: ProvisioningResults) {
        const toLower = (s: string) => {
            if (os.platform() === "win32") {
                return s.toLowerCase();
            }
            return s;
        };
        const platPath = toLower(data?.resultsFile || "");
        if (!platPath || !platPath.startsWith(toLower(os.tmpdir()))) {
            MCUDebugChannel.debugMessage(`Error: resultsFile must be in the temporary directory. Provisioning results deposited at: ${data.resultsFile}`);
            return;
        }
        try {
            fs.writeFileSync(data.resultsFile, JSON.stringify(data), { encoding: "utf8" });
            MCUDebugChannel.debugMessage(`Provisioning results deposited at: ${data.resultsFile}`);
        } catch (error) {
            MCUDebugChannel.debugMessage(`Error writing provisioning results to file: ${error}`);
        }
    }
}

function logTmp(msg: string) {
    const tmpFile = os.tmpdir() + "/mcu-debug-uri.log";
    const currentTime = new Date().toLocaleString();
    fs.appendFileSync(tmpFile, currentTime + ": " + msg + "\n");
}

class MyUriHandler implements vscode.UriHandler {
    constructor(private context: vscode.ExtensionContext) {
        // Nothing to do in the constructor for now
    }
    // This function will get run when something redirects to VS Code
    // with your extension id as the authority.
    handleUri(uri: vscode.Uri): vscode.ProviderResult<void> {
        // vscode.window.showInformationMessage(`[mcu-debug] handleUri called with URI: ${uri.toString()}`);
        logTmp(`[mcu-debug] handleUri called with URI: ${uri.toString()}`);
        if (uri.path === "/provision" && uri.query) {
            // The request is one JSON param (`req`) so every field keeps its real
            // type — `v` is a number, `args` is an array. (URLSearchParams would
            // otherwise String()-coerce everything to strings / "[object Object]".)
            // A `const` (via IIFE) so the narrowing below survives into the async
            // `.then()` closures where `obj` is used.
            const obj: ProxyProvisionRequest | undefined = (() => {
                const raw = new URLSearchParams(uri.query).get("req");
                if (!raw) {
                    return undefined;
                }
                try {
                    return JSON.parse(raw) as ProxyProvisionRequest;
                } catch {
                    return undefined; // malformed JSON → treat as no valid request
                }
            })();
            logTmp(`[mcu-debug] handleUri parsed request: ${JSON.stringify(obj)}`);
            if (obj && obj.v === 1 && obj.api && obj.resultsFile) {
                const cmd = `mcu-debug-proxy.${obj.api}`;
                void (async () => {
                    try {
                        let args = obj.args || [];
                        if (cmd === PROXY_START_CMD && vscode.env.remoteName !== undefined && args.length < 2) {
                            const agentRef = await ensureRemoteAgentProvisioned(this.context.extensionPath, this.context.extension.packageJSON.version as string);
                            if (agentRef) {
                                args = [...args, agentRef];
                            }
                        }
                        const res = await vscode.commands.executeCommand(cmd, ...args);
                        if (res) {
                            this.depositProvision(obj, "", res);
                        } else {
                            this.depositProvision(obj, `No result returned from command: ${cmd}`, undefined);
                        }
                    } catch (e) {
                        this.depositProvision(obj, cmd + ": Error: " + (e ? e.toString() : "unknown error"), undefined);
                    }
                })();
            }
        }
    }

    private depositProvision(obj: ProxyProvisionRequest, error: string, result: any) {
        const results: ProvisioningResults = {
            resultsFile: obj.resultsFile,
            error: error,
            result: result,
        };
        logTmp(`[mcu-debug] handleUri parsed request: ${JSON.stringify(obj)}`);
        vscode.commands.executeCommand("mcu-debug.depositProvision", results).then((reason) => {
            logTmp(`[mcu-debug] depositProvision completed: ${reason}`);
        });
    }

    public validateAuthority(authority: string): Promise<boolean> {
        return new Promise<boolean>(async (resolve) => {
            let resolved = false;
            let permissions = this.context.globalState.get<string[]>("mcu-debug-proxy.authorizedAuthorities", []);
            if (permissions.includes(authority)) {
                return resolve(true);
            }
            const timer = setTimeout(() => {
                if (!resolved) {
                    resolved = true;
                    return resolve(false);
                }
            }, 30_000); // 30 seconds timeout for user to respond
            const choices = ["Deny", "Allow", "Always Allow"];
            const result = await vscode.window.showWarningMessage(`The authority "${authority}" is requesting access to the MCU Debug Proxy. Do you want to allow it?`, { modal: true }, ...choices);

            if (result === choices[1] || result === choices[2]) {
                if (result === choices[2]) {
                    permissions.push(authority);
                    this.context.globalState.update("mcu-debug-proxy.authorizedAuthorities", permissions);
                }
                if (!resolved) {
                    clearTimeout(timer);
                    resolved = true;
                    return resolve(true);
                }
            }
            if (!resolved) {
                clearTimeout(timer);
                resolved = true;
                return resolve(false);
            }
        });
    }
}

export async function activate(context: vscode.ExtensionContext) {
    try {
        console.log("[mcu-debug] Activating mcu-debug extension");
        if (context.extensionMode === vscode.ExtensionMode.Development) {
            console.log("[mcu-debug] Running in development mode");
            setDevelopmentModeEnvVars();
        }
        setHostAdapter(new VscodeAdapter(context));
        Reporting.activateTelemetry(context);
        MCUDebugChannel.createDebugChannel();
        logger.add(new VscodeOutputChannelTransport(MCUDebugChannel.outputChannel, { level: "debug" }));

        // Registered in every window, before anything waits on it: the proxy announces itself
        // through this the moment it activates, which may be well after us when the pack is
        // still installing it.
        registerProxyHello(context);
        // Nudge the user to install the companion proxy extension before anything depends on
        // it -- the failure this avoids is discovering it is missing at the moment F5 is
        // pressed. Remote windows only: a local window starts the agent from our own bin/ and
        // never needs the proxy. Fire-and-forget so activation is never held up by a dialog;
        // it remembers a "Don't Ask Again" and stays quiet once the proxy answers.
        if (vscode.env.remoteName) {
            promptProxyInstallOnce(context).catch((err) => {
                logger.error(`MCU-Debug Proxy install prompt failed: ${err}`);
            });
        }

        const packageJson = context.extension.packageJSON;
        const version = packageJson.version || "unknown";
        MCUDebugChannel.debugMessage(`Starting mcu-debug extension. Version = ${version}, Path = ${context.extensionPath}, PID=${process.pid}`);
        let wsType = vscode.env.remoteName ?? "local";
        if (wsType === "wsl") {
            wsType += "-" + getWSLNetworkingMode();
        }
        MCUDebugChannel.debugMessage(`Workspace location type: ${wsType}`);
        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
            MCUDebugChannel.debugMessage(`Extension startup workspace: ${vscode.workspace.name}, folders:\n  ${vscode.workspace.workspaceFolders?.map((f) => f.name).join(",\n  ")}`);
            MCUDebugChannel.debugMessage(`Workspace URI:\n  ${vscode.workspace.workspaceFolders?.map((f) => f.uri.toString()).join(",\n  ")}`);
        } else {
            MCUDebugChannel.debugMessage("Extension startup: No workspace");
        }
    } catch (_e) {
        /* empty */
    }

    const ret = new MCUDebugExtension(context);
    try {
        await ret.initialize();
    } catch (e) {
        console.error(e);
        vscode.window.showErrorMessage(`mcu-debug: Extension initialization failed. Some features may not work. Error: ${e}`);
    }
    return ret;
}

export async function deactivate() {
    SerialPortManager.Dispose();
}
