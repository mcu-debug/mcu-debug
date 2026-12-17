import { DebugProtocol } from "@vscode/debugprotocol";
import { GDBServerController, ConfigurationArguments, createPortName, TcpPortDef, TcpPortDefMap } from "./common";
import * as os from "os";
import { EventEmitter } from "events";
import { commandExists } from "@mcu-debug/shared";
const EXECUTABLE_NAMES = ["qemu-system-arm"];

export class QEMUServerController extends EventEmitter implements GDBServerController {
    public portsNeeded: string[] = ["gdbPort"];
    public name = "QEMU";

    private args = {} as ConfigurationArguments;
    public ports: TcpPortDefMap = {};

    constructor() {
        super();
    }

    public setArguments(args: ConfigurationArguments): void {
        this.args = args;
    }

    public customRequest(command: string, response: DebugProtocol.Response, args: any): boolean {
        return false;
    }

    public connectCommands(): string[] {
        const gdbport = this.ports[createPortName(this.args.targetProcessor)].localPort;

        return [`target-select extended-remote 127.0.0.1:${gdbport}`];
    }

    public launchCommands(): string[] {
        const commands: string[] = [];
        return commands;
    }

    public attachCommands(): string[] {
        const commands: string[] = [];
        return commands;
    }

    public resetCommands(): string[] {
        const commands: string[] = ['interpreter-exec console "monitor stop"', 'interpreter-exec console "monitor system_reset"'];

        return commands;
    }

    public swoAndRTTCommands(): string[] {
        return [];
    }

    public serverExecutable() {
        if (this.args.serverpath) {
            return this.args.serverpath;
        }
        const defaultName = os.platform() === "win32" ? "qemu-system-arm.exe" : "qemu-system-arm";
        for (const name of [defaultName, ...EXECUTABLE_NAMES]) {
            if (commandExists(name)) {
                return name;
            }
        }
        return defaultName;
    }

    public allocateRTTPorts(): Promise<void> {
        return Promise.resolve();
    }

    public serverArguments(): string[] {
        const gdbport = this.ports["gdbPort"].remotePort;

        let cmdargs = [
            "-cpu",
            this.args.cpu,
            "-machine",
            this.args.machine,
            "-nographic",
            "-semihosting-config",
            "enable=on,target=native",
            "-gdb",
            "tcp:127.0.0.1:" + gdbport.toString(),
            "-S",
            "-kernel",
            this.args.executable,
        ];

        if (this.args.serverArgs) {
            cmdargs = cmdargs.concat(this.args.serverArgs);
        }

        return cmdargs;
    }

    public initMatch(): RegExp | null {
        return null;
    }

    public serverLaunchStarted(): void {}
    public serverLaunchCompleted(): void {}
    public debuggerLaunchStarted(): void {}
    public debuggerLaunchCompleted(): void {}
}
