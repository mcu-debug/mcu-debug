import { JLinkServerController } from "./jlink";
import { OpenOCDServerController } from "./openocd";
import { STUtilServerController } from "./stutil";
import { STLinkServerController } from "./stlink";
import { PyOCDServerController } from "./pyocd";
import { BMPServerController } from "./bmp";
import { PEServerController } from "./pemicro";
import { QEMUServerController } from "./qemu";
import { ExternalServerController } from "./external";
import { ProbeRsServerController } from "./probe-rs";
import { ConfigurationArguments, GDBServerController } from "./common";

const SERVER_TYPE_MAP: Record<string, new () => GDBServerController> = {
    jlink: JLinkServerController,
    openocd: OpenOCDServerController,
    stutil: STUtilServerController,
    stlink: STLinkServerController,
    pyocd: PyOCDServerController,
    pe: PEServerController,
    bmp: BMPServerController,
    qemu: QEMUServerController,
    "probe-rs": ProbeRsServerController,
    external: ExternalServerController,
};

/**
 * Instantiate and configure the `GDBServerController` for `args.servertype`.
 *
 * Lives in its own module (free of `GDBDebugSession` / `@vscode/debugadapter`) so both the
 * debug adapter and the VS Code frontend can query controller metadata such as
 * `serverExecutable()` without pulling the DAP server into the extension host bundle.
 */
export function createServerController(args: ConfigurationArguments): GDBServerController {
    const serverType = args.servertype || "openocd";
    const ServerControllerClass = SERVER_TYPE_MAP[serverType.toLowerCase()];
    if (!ServerControllerClass) {
        throw new Error(`Unsupported server type: ${serverType}`);
    }
    const ret = new ServerControllerClass();
    ret.setArguments(args);
    return ret;
}
