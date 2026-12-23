import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { STLinkServerController } from "../adapter/servers/stlink";
import {
    ChainedConfigurations,
    ChainedEvents,
    MCUDebugKeys,
    validateELFHeader,
    SymbolFile,
    defSymbolFile,
    ConfigurationArguments,
    substituteEnvVarsInConfig,
    HostConfig,
    RttEngine,
    resolveRttEngine,
    mapConfigStrings,
    processVarSubstitution,
    resolveVarMap,
    getBuiltinsDict,
} from "../adapter/servers/common";
import { getHostAdapter, IHostAdapter } from "./host-adapter";
import { logger } from "./logger";

// ConfigOptions extends ConfigurationArguments with a string index signature so that
// dynamic property access (config[propName]) and OS-overlay merges compile cleanly.
type ConfigOptions = ConfigurationArguments & { [key: string]: any };

// Please confirm these names with OpenOCD source code. Their docs are incorrect as to case
const OPENOCD_VALID_RTOS: string[] = [
    "auto",
    "FreeRTOS",
    "ThreadX",
    "chibios",
    "Chromium-EC",
    "eCos",
    "embKernel",
    // 'hwthread',
    "linux",
    "mqx",
    "nuttx",
    "RIOT",
    "uCOS-III",
    "Zephyr",
];
const JLINK_VALID_RTOS: string[] = ["Azure", "ChibiOS", "embOS", "FreeRTOS", "NuttX", "Zephyr"];
export class McuDebugConfigurationProviderBase {
    protected readonly hostAdapter: IHostAdapter;
    constructor(private isCli: boolean = false) {
        this.hostAdapter = getHostAdapter();
    }

    public provideDebugConfigurations(): { [key: string]: any }[] {
        return [
            {
                name: "MCU Debug: Launch",
                cwd: "${workspaceFolder}",
                executable: "./bin/executable.elf",
                request: "launch",
                type: "mcu-debug",
                runToEntryPoint: "main",
                servertype: "jlink",
            },
        ];
    }

    public async resolveDebugConfiguration(folderPath: string | undefined, config: ConfigOptions): Promise<ConfigOptions | undefined> {
        // For every session, we need to ensure that the local settings are re-initialized based on the
        // current environment and settings.
        this.hostAdapter.initializeLocalSettings();
        // The console's TCP server is created on demand, here, rather than at extension startup.
        // This is the first point where a failure to bind it can be reported, and the only one
        // where the user has any context for it.
        let port = 0;
        try {
            port = await this.hostAdapter.getGdbServerConsolePort();
        } catch (e: any) {
            this.hostAdapter.showError(`Could not start the gdb-server console: ${e?.message ?? e}`);
            return undefined;
        }
        if (port <= 0) {
            this.hostAdapter.showError("GDB server console not yet ready. Please try again. Report this problem");
            return undefined;
        }
        let errs: string[] = [];
        config = substituteEnvVarsInConfig(config, (msg) => {
            errs.push(msg);
        });

        if (errs.length > 0) {
            this.hostAdapter.showError("Errors in environment variable substitution from env or envFile:\n" + errs.join("\n"));
            return undefined;
        }
        config.pvtGdbServerConsolePort = port;
        config.pvtAvoidPorts = this.hostAdapter.getUsedPorts();

        // Flatten the platform specific stuff as it is not done by VSCode at this point.
        switch (os.platform()) {
            case "darwin":
                Object.assign(config, config.osx);
                break;
            case "win32":
                Object.assign(config, config.windows);
                break;
            case "linux":
                Object.assign(config, config.linux);
                break;
            default:
                console.log(`Unknown platform ${os.platform()}`);
                break;
        }
        // Delete all OS props instead just the current one. See Issue#1114
        delete config.osx;
        delete config.windows;
        delete config.linux;

        this.sanitizeChainedConfigs(config);
        if ((config as any).debugger_args && !config.debuggerArgs) {
            config.debuggerArgs = (config as any).debugger_args;
        }
        if (!config.debuggerArgs) {
            config.debuggerArgs = [];
        }

        const type = config.servertype;

        let validationResponse: string | null = null;

        if (!config.swoConfig) {
            config.swoConfig = { enabled: false, decoders: [], cpuFrequency: 0, swoFrequency: 0, source: "probe" };
        } else if (config.swoConfig.enabled) {
            if (!config.swoConfig.cpuFrequency) {
                config.swoConfig.cpuFrequency = 1 * 1e6;
                this.hostAdapter.showWarning(`launch.json: Missing/Invalid swoConfig.cpuFrequency. setting to ${config.swoConfig.cpuFrequency} Hz`);
            }
            if (!config.swoConfig.swoFrequency) {
                config.swoConfig.swoFrequency = config.swoConfig.cpuFrequency / 2;
                this.hostAdapter.showWarning(`launch.json: Missing/Invalid swoConfig.swoFrequency. setting to ${config.swoConfig.swoFrequency} Hz`);
            }
            if (!config.swoConfig.swoEncoding) {
                config.swoConfig.swoEncoding = "uart";
            }
            if (!config.swoConfig.source) {
                config.swoConfig.source = "probe";
            }
            if (!config.swoConfig.decoders) {
                config.swoConfig.decoders = [];
            }
            for (const d of config.swoConfig.decoders) {
                if (d.type === "advanced") {
                    if (d.ports === undefined && d.port !== undefined) {
                        d.ports = [d.port];
                    }
                } else {
                    if (d.port === undefined && (d as any).number !== undefined) {
                        d.port = (d as any).number;
                    }
                }
            }
        }
        if (!config.rttConfig) {
            config.rttConfig = { enabled: false, decoders: [] };
        } else if (!config.rttConfig.decoders) {
            config.rttConfig.decoders = [];
        }

        if (!config.graphConfig) {
            config.graphConfig = [];
        }
        if (!config.preConnectCommands) {
            config.preConnectCommands = [];
        }
        if (!config.preLaunchCommands) {
            config.preLaunchCommands = [];
        }
        if (!config.postLaunchCommands) {
            config.postLaunchCommands = [];
        }
        if (!config.preAttachCommands) {
            config.preAttachCommands = [];
        }
        if (!config.postAttachCommands) {
            config.postAttachCommands = [];
        }
        if (!config.preResetCommands) {
            config.preResetCommands = (config as any).preRestartCommands || [];
        }
        if (!config.postResetCommands) {
            config.postResetCommands = (config as any).postRestartCommands || [];
        }
        if (config.overridePreEndSessionCommands === undefined) {
            config.overridePreEndSessionCommands = null;
        }
        if (!config.postResetSessionCommands) {
            config.postResetSessionCommands = (config as any).postRestartSessionCommands || null;
        }
        if (config.runToEntryPoint) {
            config.runToEntryPoint = config.runToEntryPoint.trim();
        }

        switch (type) {
            case "jlink":
                validationResponse = this.verifyJLinkConfiguration(config);
                break;
            case "openocd":
                validationResponse = this.verifyOpenOCDConfiguration(config);
                break;
            case "stutil":
                validationResponse = this.verifySTUtilConfiguration(config);
                break;
            case "stlink":
                validationResponse = this.verifySTLinkConfiguration(config);
                break;
            case "probe-rs":
                validationResponse = this.verifyProbeRSConfiguration(config);
                break;
            case "pyocd":
                validationResponse = this.verifyPyOCDConfiguration(config);
                break;
            case "bmp":
                validationResponse = this.verifyBMPConfiguration(config);
                break;
            case "pe":
                validationResponse = this.verifyPEConfiguration(config);
                break;
            case "external":
                validationResponse = this.verifyExternalConfiguration(config);
                break;
            case "qemu":
                validationResponse = this.verifyQEMUConfiguration(config);
                break;
            default: {
                const validValues = ["jlink", "openocd", "stutil", "stlink", "pyocd", "bmp", "pe", "external", "qemu"].map((s) => `"${s}"`).join(", ");
                validationResponse = "Invalid servertype parameters. The following values are supported: " + validValues;
                break;
            }
        }

        if (config.armToolchainPath) {
            config.toolchainPath = config.armToolchainPath;
        }
        this.setOsSpecficConfigSetting(config, process.platform, "toolchainPath", "armToolchainPath");

        if (!config.toolchainPath) {
            if (!config.armToolchainPath && config.servertype === "stlink") {
                // Special case to auto-resolve GCC toolchain for STM32CubeIDE users. Doesn't quite work
                // if you are using WSL or remote debug. It will be re-calcutate later anyways in the debug adapter
                const stController = new STLinkServerController();
                config.armToolchainPath = stController.getArmToolchainPath();
                config.toolchainPath = config.armToolchainPath;
            }
        }

        if (!config.toolchainPrefix) {
            config.toolchainPrefix = this.hostAdapter.getSetting("mcu-debug", "armToolchainPrefix") || "arm-none-eabi";
        }

        this.setOsSpecficConfigSetting(config, process.platform, "gdbPath");
        this.setOsSpecficConfigSetting(config, process.platform, "objdumpPath");
        config.extensionPath = this.hostAdapter.getExtensionPath();
        if (os.platform() === "win32") {
            config.extensionPath = config.extensionPath.replace(/\\/g, "/"); // GDB doesn't interpret the path correctly with backslashes.
        }

        const getBool = (section: string, key: string, defaultValue?: boolean): boolean => {
            const value = this.hostAdapter.getSetting(section, key);
            if (value === undefined) {
                return defaultValue === undefined ? false : defaultValue;
            }
            return value.toString().toLowerCase() === "true";
        };

        config.registerUseNaturalFormat = getBool("mcu-debug", MCUDebugKeys.REGISTER_DISPLAY_MODE, true);
        config.variableUseNaturalFormat = getBool("mcu-debug", MCUDebugKeys.VARIABLE_DISPLAY_MODE, true);

        if (validationResponse) {
            this.hostAdapter.showError(validationResponse);
            return undefined;
        }

        // Now that platform specific settings have been collected, perform variable substitution.
        config = this.substituteMcuConfigVariables(config);
        return config;
    }

    // Replace any `${config:mcu-debug.*}` or `${config:cortex-debug.*}` with the corresponding
    // value from tmpSettings. Lets say, you have x.y.z where z is a platform suffix. You cannot also
    // have x.y without the platform suffix and expect VSCode to resolve it correctly. localSettings contains
    // the stripped keys, so we can substitute them safely. So, we replace such references and wrap them with
    // `${mcuconfig:...}`. This will prevent VSCode from out special variables and we do those ourselves
    private substituteMcuConfigVariables(config: ConfigOptions) {
        const tmpSettings: { [key: string]: any } = {};
        config = mapConfigStrings(config, (str) =>
            processVarSubstitution(
                str,
                {},
                "config:",
                (_msg, prop) => {
                    if (prop && (prop.startsWith("mcu-debug.") || prop.startsWith("cortex-debug."))) {
                        tmpSettings[prop] = `\${mcuconfig:${prop}}`;
                    }
                },
                "none",
                true,
            ),
        );
        config = mapConfigStrings(config, (str) => processVarSubstitution(str, tmpSettings, "config:", undefined, "none", true));
        return config;
    }

    /**
     * Refuse `useBuiltinRTT`, then resolve `rttConfig.engine` to a concrete engine.
     *
     * Runs from `resolveDebugConfigurationWithSubstitutedVariables`, the later of the two resolvers,
     * so `servertype` and `debugFlags` are final. Everything the choice depends on is in the
     * configuration -- see `resolveRttEngine` -- so this is the one place that decides, and the
     * debug adapter only reports what it finds. Two sites deciding independently is what once
     * attached a second GDB connection to probe-rs, which permits one.
     *
     * `useBuiltinRTT` is not aliased on purpose. It packed two independent decisions into one field
     * -- who serves the ports, and which builtin reads the target -- and had to be typed
     * `boolean | object` to stay compatible with cortex-debug. Guessing which of the two a given
     * config meant would sometimes guess wrong, and someone who wrote `useBuiltinRTT: false`
     * deliberately chose the server's own RTT. A config that quietly means something else is worse
     * than one that fails with a sentence saying what to write instead.
     *
     * Returns a message to abort the launch with, or null. Every failure here is static -- wrong in
     * the file, wrong on every machine and every run -- which is why they abort rather than degrade.
     */
    private verifyRttConfiguration(config: ConfigOptions): string | null {
        const cfg = config.rttConfig;
        if (!cfg) {
            return null;
        }
        if ("useBuiltinRTT" in cfg) {
            const was = (cfg as any).useBuiltinRTT;
            const off = was === false || (was && typeof was === "object" && was.enabled === false);
            const ts = was && typeof was === "object" && was.implementation === "typescript";
            const replacement = off ? '"gdb-server"' : ts ? '"builtin-typescript"' : '"auto", or simply omit it';
            return (
                'launch.json: "rttConfig.useBuiltinRTT" has been replaced by "rttConfig.engine". ' +
                `For this configuration use "engine": ${replacement}. ` +
                'Any "hostName" or "tcpPort" under it moves to "rttConfig.serve".'
            );
        }
        const valid: RttEngine[] = ["auto", "builtin-rust", "builtin-typescript", "gdb-server"];
        if (cfg.engine !== undefined && !valid.includes(cfg.engine)) {
            return `launch.json: "rttConfig.engine" must be one of ${valid.map((v) => `"${v}"`).join(", ")}, not "${cfg.engine}".`;
        }

        const resolved = resolveRttEngine(cfg, config.servertype, config.debugFlags?.rspMux);
        if (!resolved) {
            return null;
        }
        if (resolved.error) {
            // This notification is the whole conversation. Returning a message from here makes the
            // resolver return `undefined`, which stops VS Code starting the debug adapter at all --
            // so there is no Debug Console, no session, and no second chance to explain. Hence the
            // remedy travels with the cause.
            return `launch.json: "rttConfig.engine": "${cfg.engine}" cannot be used -- ${resolved.why}. ${resolved.remedy}`;
        }
        // Written back, so the adapter, the frontend and the CLI all read one concrete value, and so
        // `get-arguments` shows what actually ran. Safe to re-run: see `resolveRttEngine`.
        cfg.engine = resolved.engine;
        if (resolved.why) {
            // Only ever set, never cleared. The CLI resolves a configuration twice, and the second
            // pass sees the concrete value this one wrote -- an explicit ask, which needs no
            // explanation and would otherwise wipe the explanation the first pass produced.
            cfg.pvtEngineNote = resolved.why;
        }
        return null;
    }

    public async resolveDebugConfigurationWithSubstitutedVariables(folderPath: string | undefined, config: ConfigOptions): Promise<ConfigOptions | undefined> {
        const remoteName = this.hostAdapter.getRemoteName();
        if (this.isCli && remoteName && config.hostConfig === undefined) {
            const serverType = typeof config.servertype === "string" ? config.servertype.toLowerCase() : "";
            if (serverType !== "external" && serverType !== "qemu" && serverType !== "bmp") {
                this.hostAdapter.showWarning(
                    `Remote environment (${remoteName}) detected without "hostConfig" in launch.json. ` +
                        `Add "hostConfig": true if your debug probe is attached to your local host (or "hostConfig": false to silence this notice). ` +
                        `See https://mcu-debug.github.io/mcu-debug/docs/remote#configuring-the-gdb-server-for-remote`,
                );
            }
        }
        if (!remoteName) {
            // This not a remote session. If no hostConfig is specified, we default to local.
            let hc = config.hostConfig as HostConfig | undefined | null | boolean;
            const isSsh = hc && typeof hc === "object" && hc?.type === "ssh" && hc?.enabled;
            if (!isSsh && (hc === undefined || hc === null || typeof hc === "boolean")) {
                config.hostConfig = { type: "local", enabled: true };
            } else if (!isSsh) {
                // If ssh then can't assume local
                hc.type = "local"; // auto becomes local by default
                hc.enabled = true;
            }
        }
        if (typeof config.hostConfig === "boolean") {
            if (config.hostConfig === false) {
                config.hostConfig = { type: "local", enabled: true };
            } else {
                config.hostConfig = { type: "auto", enabled: true };
            }
        }
        if (!config.hostConfig?.enabled) {
            config.hostConfig = { type: "local", enabled: true };
        }
        if (config.hostConfig?.enabled && config.hostConfig?.type === "auto" && !this.hostAdapter.getRemoteName()) {
            config.hostConfig = undefined;
        }
        if (config.hostConfig && !config.hostConfig.pvtResolved) {
            try {
                await this.hostAdapter.handleHostConfig(config.hostConfig, () => delete (config as any).hostConfig);
                if (config.hostConfig) {
                    config.hostConfig.pvtResolved = true;
                }
            } catch (error) {
                // All errors should already be surfaced in handleHostConfig, so we just return here to avoid cascading failures. The user can fix the issue and try again.
                return undefined; // Errors already surfaced in handleHostConfig
            }
        }

        // The following will perform os specific based on server platform and add new properties without the os suffix
        config = this.resolveServerHostSettings(config, folderPath);

        const wsFile = this.hostAdapter.getWorkspaceFilePath();
        let cwd = config.cwd || folderPath || (wsFile ? path.dirname(wsFile) : ".");
        const isAbsCwd = path.isAbsolute(cwd);
        if (!isAbsCwd && folderPath) {
            cwd = path.join(folderPath, cwd);
        } else if (!isAbsCwd) {
            cwd = path.resolve(cwd);
        }
        config.cwd = cwd;
        if (!cwd || !fs.existsSync(cwd)) {
            this.hostAdapter.showWarning(`Invalid "cwd": "${cwd}". Many operations can fail. Trying to continue`);
        }
        this.validateLoadAndSymbolFiles(config, cwd);

        if (config.liveWatch?.enabled) {
            const supportedList = ["openocd", "jlink", "stlink", "pyocd"];
            if (supportedList.indexOf(config.servertype) < 0) {
                const str = supportedList.join(", ");
                this.hostAdapter.showInfo(
                    `Live watch is not officially supported for servertype '${config.servertype}'. ` +
                        `Only ${str} are supported and tested. ` +
                        `Report back to us if it works with your servertype '${config.servertype}'.\n \n` +
                        'If you are using an "external" servertype and it is working for you, then you can safely ignore this message. ',
                );
            }
        }

        let validationResponse: string | null = null;
        switch (config.servertype) {
            case "jlink":
                validationResponse = this.verifyJLinkConfigurationAfterSubstitution(config);
                break;
            default:
                /* config.servertype was already checked in resolveDebugConfiguration */
                validationResponse = null;
                break;
        }
        // Resolved here, the later of the two resolvers, so `servertype` and `debugFlags` are final
        // and this is the one place that decides which RTT engine runs. See `resolveRttEngine`.
        if (!validationResponse) {
            validationResponse = this.verifyRttConfiguration(config);
        }
        if (validationResponse) {
            this.hostAdapter.showError(validationResponse);
            return undefined;
        }

        return config;
    }

    private validateLoadAndSymbolFiles(config: ConfigOptions, cwd: string) {
        // Right now, we don't consider a bad executable as fatal. Technically, you don't need an executable but
        // users will get a horrible debug experience ... so many things don't work.
        if (config.executable) {
            let exe = config.executable;
            exe = path.isAbsolute(exe) ? exe : path.join(cwd || ".", exe);
            config.executable = path.normalize(exe).replace(/\\/g, "/");
        }
        const def = defSymbolFile(config.executable);
        const symFiles: SymbolFile[] = config.symbolFiles?.map((v) => (typeof v === "string" ? defSymbolFile(v) : (v as SymbolFile))) || [def];
        if (!symFiles || symFiles.length === 0) {
            this.hostAdapter.showWarning('No "executable" or "symbolFiles" specified. We will try to run program without symbols');
        } else {
            for (const symF of symFiles) {
                let exe = symF.file;
                exe = path.isAbsolute(exe) ? exe : path.join(cwd, exe);
                exe = path.normalize(exe).replace(/\\/g, "/");
                if (!config.symbolFiles) {
                    config.executable = exe;
                } else {
                    symF.file = exe;
                }
                symF.sectionMap = {};
                symF.sections = symF.sections || [];
                for (const section of symF.sections) {
                    symF.sectionMap[section.name] = section;
                }
                validateELFHeader(exe, (str: string, fatal: boolean) => {
                    if (fatal) {
                        this.hostAdapter.showError(str);
                    } else {
                        // this.host.showWarning(str);
                    }
                });
            }
            if (config.symbolFiles) {
                config.symbolFiles = symFiles;
            }
        }

        if (config.loadFiles) {
            for (let ix = 0; ix < config.loadFiles.length; ix++) {
                let fName = config.loadFiles[ix];
                fName = path.isAbsolute(fName) ? fName : path.join(cwd, fName);
                fName = path.normalize(fName).replace(/\\/g, "/");
                config.loadFiles[ix] = fName;
            }
        } else if (config.executable && config.symbolFiles) {
            // This is a special case when you have symbol files, we don't pass anything to gdb on the command line
            // and a target load will fail. Create a loadFiles from the executable if it exists.
            config.loadFiles = [config.executable];
        }
    }

    private handleChainedInherits(config: ConfigOptions, parent: any, props: string[]) {
        if (!props) {
            return;
        }
        const blackList: string[] = ["type", "name", "request", "chainedConfigurations"];

        for (const propName of props) {
            if (blackList.includes(propName) || propName.startsWith("pvt")) {
                this.hostAdapter.showWarning(`Cannot inherit property '${propName}' for configuration '${config.name}' ` + `because it is reserved`);
                continue;
            }
            const val = parent[propName];
            if (val !== undefined) {
                config[propName] = val;
            } else {
                this.hostAdapter.showWarning(`Cannot inherit property '${propName}' for configuration '${config.name}' ` + `because it does not exist in parent configuration`);
            }
        }
    }

    private handleChainedOverrides(config: ConfigOptions, props: any) {
        if (!props) {
            return;
        }
        const blackList: string[] = ["type", "name", "request"];

        for (const propName of Object.keys(props)) {
            if (blackList.includes(propName) || propName.startsWith("pvt")) {
                continue;
            }
            const val = props[propName];
            if (val === null) {
                delete config[propName];
            } else {
                config[propName] = val;
            }
        }
    }

    private sanitizeChainedConfigs(config: ConfigOptions) {
        // First are we chained ... as in do we have a parent?
        const isChained = this.hostAdapter.findChainedSession(config.name);
        if (isChained) {
            (config as any).pvtParent = isChained.parent.config;
            (config as any).pvtMyConfigFromParent = isChained.config;
            this.handleChainedInherits(config, (config as any).pvtParent, isChained.config.inherits);
            this.handleChainedOverrides(config, isChained.config.overrides);
        }

        // See if we gave children and sanitize them
        const chained = config.chainedConfigurations;
        if (!chained || !chained.enabled || !chained.launches || chained.launches.length === 0) {
            config.chainedConfigurations = { enabled: false } as ChainedConfigurations;
            return;
        }
        if (!chained.delayMs) {
            chained.delayMs = 0;
        }
        if (!chained.waitOnEvent || !Object.values(ChainedEvents).includes(chained.waitOnEvent)) {
            chained.waitOnEvent = ChainedEvents.POSTINIT;
        }
        if (chained.detached === undefined || chained.detached === null) {
            chained.detached = config.servertype === "jlink" ? true : false;
        }
        if (chained.lifecycleManagedByParent === undefined || chained.lifecycleManagedByParent === null) {
            chained.lifecycleManagedByParent = true;
        }
        const overrides = chained.overrides || {};
        for (const launch of chained.launches) {
            if (launch.enabled === undefined || launch.enabled === null) {
                launch.enabled = true;
            }
            if (launch.delayMs === undefined) {
                launch.delayMs = chained.delayMs;
            }
            if (launch.detached === undefined || launch.detached === null) {
                launch.detached = chained.detached;
            }
            if (launch.waitOnEvent === undefined || !Object.values(ChainedEvents).includes(launch.waitOnEvent)) {
                launch.waitOnEvent = chained.waitOnEvent;
            }
            if (launch.lifecycleManagedByParent === undefined || launch.lifecycleManagedByParent === null) {
                launch.lifecycleManagedByParent = chained.lifecycleManagedByParent;
            }
            const inherits = (launch.inherits || []).concat(chained.inherits || []);
            if (inherits.length > 0) {
                launch.inherits = inherits;
            } else {
                delete (launch as any).inherits;
            }

            const tmp = launch.overrides || {};
            if (Object.keys(overrides).length > 0 || Object.keys(tmp).length > 0) {
                launch.overrides = Object.assign(overrides, tmp);
            } else {
                delete (launch as any).overrides;
            }
        }
    }

    // Return true if os-specific setting was applied
    private setOsSpecficConfigSetting_(config: ConfigOptions, configName: string, platform: string | undefined, dstName: string, propName: string): boolean {
        if (!config[dstName]) {
            const adapterSettings = this.hostAdapter.adapterSettings;
            const printName = propName ? `${dstName} (${propName})` : `${dstName}`;
            const osName = platform || os.platform();
            const osSuffix = osName === "win32" ? "windows" : osName === "darwin" ? "osx" : "linux";
            propName = propName || dstName;
            // Do a flat lookup for OS-specific setting first, no section specified
            const basePropName = `${configName}.${propName}`;
            // Looking up without a section for OS-specific setting allows a flat lookup
            let osVal = this.hostAdapter.getSetting("", `${basePropName}.${osSuffix}`);
            if (osVal !== undefined && osVal !== null) {
                config[dstName] = osVal;
                logger.debug(`Setting ${printName} for OS override: ${osSuffix}: ${osVal}`);
                if (!adapterSettings.hasSetting(basePropName)) {
                    adapterSettings.addSetting(basePropName, osVal.toString());
                }
                return true;
            }
            logger.debug(`No OS-specific setting found for ${printName} (${osSuffix})`);
            const obj = this.hostAdapter.getSetting(configName, propName);
            // Following code is not needed but is a defensive fallback in case the OS-specific setting was not found
            // The flat lookup above should have taken care of OS-specific settings, this is just a fallback
            if (obj !== undefined && obj !== null) {
                if (typeof obj === "object") {
                    // We should have flattened all OS-specific settings into scalar values by now, so this branch cannot be hit
                    throw new Error("setOsSpecficConfigSetting: Unexpected object encountered for OS-specific setting");
                    /*
                    // if a property like 'x.y.x' is set, the x.y is an object and z will be a prop. For us z is the os-specific suffix
                    // But, this should not happen if the OS-specific setting was already applied
                    const val = obj[osSuffix];
                    if (val !== undefined) {
                        config[dstName] = val;
                        logger.debug(`Setting ${printName} for OS override: ${osSuffix}: ${val}`);
                        return true;
                    }
                    */
                } else {
                    config[dstName] = obj;
                    logger.debug(`Setting ${printName} for OS default: ${obj}`);
                    return false;
                }
            }
        }
        return false;
    }

    private setOsSpecficConfigSetting(config: ConfigOptions, platform: string, dstName: string, propName: string = "") {
        for (const configName of ["mcu-debug", "cortex-debug"]) {
            this.setOsSpecficConfigSetting_(config, configName, platform, dstName, propName);
        }
    }

    /**
     * Resolve OS-specific settings for executables that run on the Probe Host (`serverpath` and
     * `stm32cubeprogrammer`). Runs in `resolveDebugConfigurationWithSubstitutedVariables` after
     * `handleHostConfig` so `config.hostConfig.pvtProxyPlatform` carries the real Probe Host OS
     * (including direct SSH lab servers), not just the local or UI host.
     */
    private resolveServerHostSettings(config: ConfigOptions, folderPath: string | undefined): ConfigOptions {
        const targetPlatform = (typeof config.hostConfig === "object" && config.hostConfig?.pvtProxyPlatform) || os.platform();

        switch (config.servertype) {
            case "qemu":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "qemupath");
                break;
            case "jlink":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "JLinkGDBServerPath");
                break;
            case "openocd":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "openocdPath");
                break;
            case "stutil":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "stutilPath");
                break;
            case "stlink":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "stlinkPath");
                this.setOsSpecficConfigSetting(config, targetPlatform, "stm32cubeprogrammer");
                break;
            case "probe-rs":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "probeRSPath");
                break;
            case "pyocd":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "pyocdPath");
                break;
            case "pe":
                this.setOsSpecficConfigSetting(config, targetPlatform, "serverpath", "PEGDBServerPath");
                break;
            default:
                break;
        }

        // VS Code's variable substitution already ran between resolveDebugConfiguration and
        // resolveDebugConfigurationWithSubstitutedVariables, so expand ${mcuconfig:...}, ${config:...},
        // ${env:...}, and built-in variables across the config until a fixed point (capped against cycles).
        // The builtings, envVars and localSettings should already resolved with resolveVarMap()
        return expandConfigStrings(folderPath, config);
    }

    private verifyQEMUConfiguration(config: ConfigOptions): string {
        // if (config.qemupath && !config.serverpath) { config.serverpath = config.qemupath; }

        if (!config.cpu) {
            config.cpu = "cortex-m3";
        }
        if (!config.machine) {
            config.machine = "lm3s6965evb";
        }

        if (config.swoConfig.enabled) {
            this.hostAdapter.showWarning("SWO support is not available when using QEMU.");
            config.swoConfig = { enabled: false, decoders: [], cpuFrequency: 0, swoFrequency: 0 };
            config.graphConfig = [];
        }

        if (config.rtos) {
            return "RTOS support is not available when using QEMU";
        }

        return "";
    }

    private verifyJLinkConfiguration(config: ConfigOptions): string {
        if (config.jlinkpath && !config.serverpath) {
            config.serverpath = config.jlinkpath;
        } // Obsolete
        if (!config.interface && config.jlinkInterface) {
            config.interface = config.jlinkInterface;
        }
        if (!config.interface) {
            config.interface = "swd";
        }

        if (!config.device) {
            return "Device Identifier is required for J-Link configurations. " + "Please see https://www.segger.com/downloads/supported-devices.php for supported devices";
        }

        if ((config.interface === "jtag" || config.interface === "cjtag") && config.swoConfig.enabled && config.swoConfig.source === "probe") {
            return "SWO Decoding cannot be performed through the J-Link Probe in JTAG mode.";
        }

        if (config.rttConfig && config.rttConfig.enabled && config.rttConfig.decoders && config.rttConfig.decoders.length !== 0) {
            let chosenPort;
            for (const dec of config.rttConfig.decoders) {
                if (dec.port === undefined) {
                    dec.port = 0;
                } else if (dec.port < 0 || dec.port > 15) {
                    return `Invalid port/channel '${dec.port}'.  JLink RTT port/channel must be between 0 and 15.`;
                }

                if (chosenPort !== undefined && chosenPort !== dec.port) {
                    return `Port/channel ${dec.port} selected but another decoder is using port ${chosenPort}. ` + "JLink RTT only allows a single RTT port/channel per debugging session.";
                } else {
                    chosenPort = dec.port;
                }
            }
        }

        return "";
    }

    private verifyJLinkConfigurationAfterSubstitution(config: ConfigOptions): string {
        const hc = typeof config.hostConfig === "object" ? config.hostConfig : undefined;
        const isLocalHost = !hc || !hc.enabled || hc.pvtNetworkMode === "local" || (!hc.pvtNetworkMode && hc.type === "local");
        const targetPlatform = hc?.pvtProxyPlatform || os.platform();

        function defaultExt() {
            switch (targetPlatform) {
                case "darwin":
                    return ".dylib";
                case "linux":
                    return ".so";
                case "win32":
                    return ".dll";
                default:
                    console.log(`Unknown platform ${targetPlatform}`);
                    return "";
            }
        }

        if (config.rtos) {
            if (JLINK_VALID_RTOS.indexOf(config.rtos) === -1) {
                /* When we do not have a file extension use the default OS one for file check, as J-Link allows the
                 * parameter to be used without one.
                 */
                if ("" === path.extname(config.rtos)) {
                    config.rtos = config.rtos + defaultExt();
                }

                // Only check local existence when J-Link runs on this machine; for remote Probe Hosts
                // the plugin path lives on the Probe Host filesystem and J-Link will validate it there.
                if (isLocalHost && !fs.existsSync(config.rtos)) {
                    return (
                        `JLink RTOS plugin file "${config.rtos}" not found.\n` +
                        `The following RTOS values are supported by J-Link: ${JLINK_VALID_RTOS.join(", ")}.` +
                        " A custom plugin can be used by supplying a complete path to a J-Link GDB Server Plugin."
                    );
                }
            } else {
                config.rtos = `GDBServer/RTOSPlugin_${config.rtos}` + defaultExt();
            }
        }

        return "";
    }

    private verifyOpenOCDConfiguration(config: ConfigOptions): string {
        if (config.openOCDPath && !config.serverpath) {
            config.serverpath = config.openOCDPath;
        } // Obsolete

        if (config.rtos && OPENOCD_VALID_RTOS.indexOf(config.rtos) === -1) {
            return `The following RTOS values are supported by OpenOCD: ${OPENOCD_VALID_RTOS.join(" ")}.` + 'You can always use "auto" and OpenOCD generally does the right thing';
        }

        if (!this.hostAdapter.findChainedSession(config.name)) {
            // Not chained so configFiles, searchDir matter
            if (!config.configFiles || config.configFiles.length === 0) {
                return "At least one OpenOCD Configuration File must be specified.";
            }

            if (!config.searchDir || config.searchDir.length === 0) {
                config.searchDir = [];
            }
        }

        return "";
    }

    private verifySTUtilConfiguration(config: ConfigOptions): string {
        if (config.stutilpath && !config.serverpath) {
            config.serverpath = config.stutilpath;
        } // obsolete

        if (config.rtos) {
            return "The st-util GDB Server does not have support for the rtos option.";
        }

        if (config.swoConfig.enabled && config.swoConfig.source === "probe") {
            this.hostAdapter.showWarning("SWO support is not available from the probe when using the ST-Util GDB server. Disabling SWO.");
            config.swoConfig = { enabled: false, decoders: [], cpuFrequency: 0, swoFrequency: 0 };
            config.graphConfig = [];
        }

        return "";
    }

    private verifySTLinkConfiguration(config: ConfigOptions): string {
        if (config.stlinkPath && !config.serverpath) {
            config.serverpath = config.stlinkPath;
        } // Obsolete

        if (config.rtos) {
            return "The ST-Link GDB Server does not have support for the rtos option.";
        }

        return "";
    }

    private verifyProbeRSConfiguration(config: ConfigOptions): string {
        if (config.probeRSPath && !config.serverpath) {
            config.serverpath = config.probeRSPath;
        }

        if (config.rtos) {
            return "The probe-rs GDB Server does not have support for the rtos option.";
        }

        return "";
    }

    private verifyPyOCDConfiguration(config: ConfigOptions): string {
        if (config.pyocdPath && !config.serverpath) {
            config.serverpath = config.pyocdPath;
        } // Obsolete

        if (config.rtos) {
            return "The PyOCD GDB Server does not have support for the rtos option.";
        }

        if (config.board && !config.boardId) {
            config.boardId = config.board;
        }
        if (config.target && !config.targetId) {
            config.targetId = config.target;
        }

        return "";
    }

    private verifyBMPConfiguration(config: ConfigOptions): string {
        if (!config.BMPGDBSerialPort) {
            return "A Serial Port for the Black Magic Probe GDB server is required.";
        }
        if (!config.powerOverBMP) {
            config.powerOverBMP = "lastState";
        }
        if (!config.interface) {
            config.interface = "swd";
        }
        if (!config.targetId) {
            config.targetId = 1;
        }

        if (config.rtos) {
            return "The Black Magic Probe GDB Server does not have support for the rtos option.";
        }

        return "";
    }

    private verifyPEConfiguration(config: ConfigOptions): string {
        if (config.configFiles && config.configFiles.length > 1) {
            return "Only one pegdbserver Configuration File is allowed.";
        }

        if (!config.device) {
            return "Device Identifier is required for PE configurations. Please run `pegdbserver_console.exe -devicelist` for supported devices";
        }

        if (config.swoConfig.enabled && config.swoConfig.source !== "socket") {
            return "The PE GDB Server Only supports socket type SWO";
        }

        return "";
    }

    private verifyExternalConfiguration(config: ConfigOptions): string {
        if (config.swoConfig.enabled) {
            if (config.swoConfig.source === "socket" && !config.swoConfig.swoPort) {
                this.hostAdapter.showWarning('SWO source type "socket" requires a "swoPort". Disabling SWO support.');
                config.swoConfig = { enabled: false, decoders: [], cpuFrequency: 0, swoFrequency: 0 };
                config.graphConfig = [];
            } else if (config.swoConfig.source !== "socket" && !config.swoConfig.swoPath) {
                this.hostAdapter.showWarning(`SWO source type "${config.swoConfig.source}" requires a "swoPath". Disabling SWO support.`);
                config.swoConfig = { enabled: false, decoders: [], cpuFrequency: 0, swoFrequency: 0 };
                config.graphConfig = [];
            }
        }

        if (!config.gdbTarget) {
            return 'External GDB server type must specify the GDB target. This should either be a "hostname:port" combination or a serial port.';
        }

        return "";
    }
}

export function expandConfigStrings(folderPath: string | undefined, config: ConfigOptions) {
    const adapter = getHostAdapter();
    const envVars: { [key: string]: string } = {};
    for (const [k, v] of Object.entries(process.env)) {
        if (typeof v === "string") {
            envVars[k] = v;
        }
    }
    if (config.env && typeof config.env === "object") {
        for (const [k, v] of Object.entries(config.env)) {
            if (typeof v === "string") {
                envVars[k] = v;
            }
        }
    }

    const builtins = getBuiltinsDict(folderPath);
    builtins.executable = config.executable ?? "";
    // Pre-resolve each variable map once outside `mapConfigStrings` so we don't re-scan every
    // entry in `process.env` / `adapterSettings` for every string in the launch configuration.
    const resolvedLocalSettings = resolveVarMap(adapter.adapterSettings.settingsDict, "mcuconfig:");
    const resolvedEnvVars = resolveVarMap(envVars, "env:");
    const resolvedBuiltins = resolveVarMap(builtins, "");
    config = mapConfigStrings(config, (str) => expandSettingValue(resolvedBuiltins, resolvedEnvVars, resolvedLocalSettings, str));
    return config;
}

function expandSettingValue(builtins: { [key: string]: string }, envVars: { [key: string]: string }, settings: { [key: string]: string }, val: string): string {
    if (typeof val !== "string" || !val.includes("${")) {
        return val;
    }
    const adapter = getHostAdapter();
    const MAX_PASSES = 10;
    let out = val;
    for (let pass = 0; pass < MAX_PASSES; pass++) {
        const before = out;
        if (out.includes("${mcuconfig:")) {
            out = processVarSubstitution(out, settings, "mcuconfig:", undefined, "none", true);
        }
        if (out.includes("${config:")) {
            out = out.replace(/\$\{config:([^}]+)\}/g, (match, key: string) => {
                const resolved = adapter.getSetting("", key);
                return typeof resolved === "string" ? resolved : match;
            });
        }
        if (out.includes("${env:")) {
            out = processVarSubstitution(out, envVars, "env:", undefined, "none", true);
        }
        if (out.includes("${")) {
            out = processVarSubstitution(out, builtins, "", undefined, "none", true);
        }
        if (out === before || !out.includes("${")) {
            break;
        }
    }
    return out;
}
