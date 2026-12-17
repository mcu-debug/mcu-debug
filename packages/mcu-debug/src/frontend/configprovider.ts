import * as vscode from "vscode";
import { ConfigurationArguments } from "../adapter/servers/common";
import { createServerController } from "../adapter/servers/factory";
import { McuDebugConfigurationProviderBase } from "../common/config-provider";
import { VscodeAdapter } from "./vscode-adapter";
import { ensureProxyForLaunch, needsProxyExtension } from "./activate-proxy";
import { SerialPortManager } from "../common/serial-manager";
import { getHostAdapter } from "../common/host-adapter";

const REMOTE_DOCS_URL = "https://mcu-debug.github.io/mcu-debug/docs/remote#configuring-the-gdb-server-for-remote";
const SKIP_REMOTE_HOST_PROMPT_SERVERS = new Set(["external", "qemu", "bmp"]);
const RUN_ON_REMOTE_COUNT_KEY = "mcu-debug.remoteHostConfig.runOnRemoteCount";
const RUN_ON_REMOTE_SUPPRESS_THRESHOLD = 3;

export class McuDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
    private readonly base: McuDebugConfigurationProviderBase;

    private readonly ourVersion: string;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly serialPortManager: SerialPortManager,
    ) {
        this.base = new McuDebugConfigurationProviderBase(new VscodeAdapter(context));
        this.ourVersion = context.extension.packageJSON.version as string;
    }

    public provideDebugConfigurations(): vscode.ProviderResult<vscode.DebugConfiguration[]> {
        return this.base.provideDebugConfigurations() as vscode.DebugConfiguration[];
    }

    public async resolveDebugConfiguration(
        folder: vscode.WorkspaceFolder | undefined,
        config: vscode.DebugConfiguration,
        _token?: vscode.CancellationToken,
    ): Promise<vscode.DebugConfiguration | undefined> {
        return this.base.resolveDebugConfiguration(folder?.uri.fsPath, config as unknown as ConfigurationArguments & { [key: string]: any }) as Promise<vscode.DebugConfiguration | undefined>;
    }

    public async resolveDebugConfigurationWithSubstitutedVariables(
        folder: vscode.WorkspaceFolder | undefined,
        config: vscode.DebugConfiguration,
        _token?: vscode.CancellationToken,
    ): Promise<vscode.DebugConfiguration | undefined> {
        if (vscode.env.remoteName !== undefined && config.hostConfig === undefined) {
            const action = await this.promptForMissingRemoteHostConfig(vscode.env.remoteName, config);
            if (action === "cancel") {
                return undefined;
            }
            if (action === "try-host") {
                config.hostConfig = true;
            }
        }

        // Only the remote-probe modes route through the proxy extension, and only a remote
        // window needs it -- a local window starts its own probe agent. Cancel the launch if it
        // is needed and unavailable: the user has been told why and offered the install.
        if (vscode.env.remoteName !== undefined && needsProxyExtension(config.hostConfig) && !(await ensureProxyForLaunch(this.ourVersion))) {
            return undefined;
        }
        const resolved = await this.base.resolveDebugConfigurationWithSubstitutedVariables(folder?.uri.fsPath, config as unknown as ConfigurationArguments & { [key: string]: any });
        if (resolved) {
            this.openSerialPorts(resolved as ConfigurationArguments);
        }
        return resolved as vscode.DebugConfiguration | undefined;
    }

    /**
     * When running in a remote workspace (WSL, Dev Container, Remote-SSH) and `hostConfig` is
     * omitted from `launch.json`, ask whether the debug probe is attached to the local host or
     * directly to the remote machine.
     *
     * Skipped for server types that do not launch a host gdb-server (`external`, `qemu`, `bmp`),
     * and suppressed for this workspace after the user chooses "Run on Remote" three times.
     */
    private async promptForMissingRemoteHostConfig(remoteName: string, config: vscode.DebugConfiguration): Promise<"try-host" | "run-remote" | "cancel"> {
        const serverType = typeof config.servertype === "string" ? config.servertype.toLowerCase() : "";
        if (SKIP_REMOTE_HOST_PROMPT_SERVERS.has(serverType)) {
            return "run-remote";
        }

        const runOnRemoteCount = this.context.workspaceState.get<number>(RUN_ON_REMOTE_COUNT_KEY, 0);
        if (runOnRemoteCount >= RUN_ON_REMOTE_SUPPRESS_THRESHOLD) {
            return "run-remote";
        }

        let serverExe = "";
        try {
            serverExe = createServerController(config as unknown as ConfigurationArguments).serverExecutable();
        } catch {
            serverExe = typeof config.serverpath === "string" ? config.serverpath : "";
        }

        const hasPathSep = serverExe.includes("/") || serverExe.includes("\\");
        const serverPrereq = serverExe
            ? hasPathSep
                ? `gdb-server path that will be launched on your local host:\n  ${serverExe}\nMake sure this path is valid on your local host (not just inside ${remoteName}).`
                : `gdb-server executable that will be launched on your local host:\n  ${serverExe}\nMake sure "${serverExe}" is on your local host's PATH, or set a host-valid "serverpath" in launch.json.`
            : `Make sure the gdb-server for "${config.servertype}" is installed on your local host (on PATH or via "serverpath").`;

        const BTN_TRY_HOST_PROBE = "Try Host Probe";
        const BTN_RUN_ON_REMOTE = "Run on Remote";
        const BTN_LEARN_REMOTE = "Learn About Remote Debugging";

        const detail = [
            `This workspace is running remotely (${remoteName}), and your debug configuration does not set "hostConfig".`,
            "",
            `• Probe plugged into your local machine (host): choose "${BTN_TRY_HOST_PROBE}" for this run. To make it permanent, add "hostConfig": true to your launch.json.`,
            `• Probe attached directly to the remote machine (e.g., usbipd or remote USB): choose "${BTN_RUN_ON_REMOTE}", or add "hostConfig": false to skip this prompt.`,
            "",
            serverPrereq,
        ].join("\n");

        while (true) {
            const choice = await vscode.window.showInformationMessage(
                `Remote workspace (${remoteName}) without "hostConfig"`,
                { modal: true, detail },
                BTN_TRY_HOST_PROBE,
                BTN_RUN_ON_REMOTE,
                BTN_LEARN_REMOTE,
            );
            if (choice === BTN_LEARN_REMOTE) {
                await vscode.env.openExternal(vscode.Uri.parse(REMOTE_DOCS_URL));
                continue;
            }
            if (choice === BTN_TRY_HOST_PROBE) {
                return "try-host";
            }
            if (choice === BTN_RUN_ON_REMOTE) {
                const nextCount = runOnRemoteCount + 1;
                await this.context.workspaceState.update(RUN_ON_REMOTE_COUNT_KEY, nextCount);
                if (nextCount >= RUN_ON_REMOTE_SUPPRESS_THRESHOLD) {
                    void vscode.window.showInformationMessage(
                        `MCU-Debug will stop asking about "hostConfig" in this workspace. Add "hostConfig": true to launch.json anytime to debug via a host-attached probe.`,
                    );
                }
                return "run-remote";
            }
            return "cancel";
        }
    }

    /**
     * Open this launch's serial ports now, before the adapter has even started.
     *
     * Nothing has touched the target yet, so the ports attach before the firmware prints its first
     * byte. This used to wait for the adapter's `uart-configure` event, sent only after GDB had
     * connected; the open then raced the firmware, which was often past `main` before the port was
     * attached.
     *
     * Deliberately not awaited. A slow port must not hold up the launch — programming a KitProg3's
     * line settings has measured 3.37 s — and a port that fails to open must not fail it.
     * `SerialPortManager` reports its own errors; the catch only keeps a rejection from going unhandled.
     *
     * Given a JSON copy rather than `config` itself: `createSerialPorts` edits its argument
     * synchronously (it deletes a disabled or empty `serialConfig`), which would otherwise land in the
     * launch configuration before VS Code sends it to the adapter. The copy is exactly the data the
     * adapter used to echo back in `uart-configure`.
     */
    private openSerialPorts(config: ConfigurationArguments) {
        const copy = JSON.parse(JSON.stringify(config)) as ConfigurationArguments;
        this.serialPortManager.createSerialPorts(copy).catch((e) => {
            const msg = `Failed to open serial ports: ${e instanceof Error ? e.message : String(e)}`;
            getHostAdapter().debugMessage(msg);
            getHostAdapter().showError(msg);
        });
    }
}
