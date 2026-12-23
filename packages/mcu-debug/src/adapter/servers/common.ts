import { Event } from "@vscode/debugadapter";
import { DebugProtocol } from "@vscode/debugprotocol";
import { EventEmitter } from "events";
import { DefaultPortBase, TcpPortScanner } from "@mcu-debug/shared";
import type { SerialParams } from "@mcu-debug/shared/serial-helper/SerialParams";
import * as childProcess from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as stream from "stream";
import * as path from "path";
import { GDBDebugSession } from "../gdb-session";
import { DecoderSpec } from "@mcu-debug/shared";
import * as readline from "readline";

export enum MCUDebugKeys {
    REGISTER_DISPLAY_MODE = "registerUseNaturalFormat",
    VARIABLE_DISPLAY_MODE = "variableUseNaturalFormat",
    SERVER_LOG_FILE_NAME = "dbgServerLogfile",
    CHAINED_SESSIONS_ACTIVE = "chainedSessionsActive",
    HAS_RUNNING_SESSIONS = "hasRunningSessions",
    HAS_STOPPED_SESSIONS = "hasStoppedSessions",
}

export enum NumberFormat {
    Auto = 0,
    Hexadecimal,
    Decimal,
    Binary,
}

export interface NodeSetting {
    node: string;
    expanded?: boolean;
    format?: NumberFormat;
    pinned?: boolean;
}

export class GenericCustomEvent extends Event implements DebugProtocol.Event {
    constructor(suffix: string, info: any) {
        super("custom-event-" + suffix, { info: info });
    }
}

export class CustomStoppedEvent extends Event implements DebugProtocol.Event {
    public readonly body: {
        reason: string;
        threadID: number;
    };
    constructor(reason: string, threadID: number) {
        super("custom-stop");
        this.body = { reason: reason, threadID: threadID ?? 1 };
    }
}

/**
 * The user selected another frame or thread while stopped (`up`, `down`, `frame N`, `thread N` typed
 * at the gdb console), from gdb's `=thread-selected`. `frameId` is the same kind of handle `stackTrace`
 * hands out, so a client can evaluate in that frame without mapping the level itself. Sent only while
 * the target is stopped; clients should still treat it as advisory.
 */
export class CustomFrameSelectedEvent extends Event implements DebugProtocol.Event {
    public readonly body: {
        threadId: number;
        level: number;
        frameId: number;
        func?: string;
        file?: string;
        line?: number;
    };
    constructor(body: CustomFrameSelectedEvent["body"]) {
        super("custom-frame-selected");
        this.body = body;
    }
}

export const SocketTimout = 1000 * 60 * 5;
export interface SWOConfigureBody {
    type: string;
    args: any; // Configuration arguments
    port?: string; // [hostname:]port
    path?: string; // path to file, fifo, etc.
    device?: string; // path to serial port
    baudRate?: number;
}

export class SWOConfigureEvent extends Event implements DebugProtocol.Event {
    public body: SWOConfigureBody = {} as SWOConfigureBody;
    public event: string = "swo-configure";

    constructor(params: SWOConfigureBody) {
        super("swo-configure");
        this.body = params;
    }
}

export class PostInitializedEvent extends Event implements DebugProtocol.Event {
    public event: string = "post-initialized";
    public body: any;

    constructor(params: ConfigurationArguments) {
        super("post-initialized");
        this.body = params;
    }
}

export interface RTTConfigureBody {
    type: string; // Currently, only 'socket' is supported
    decoder: RTTCommonDecoderOpts;
}
export class RTTConfigureEvent extends Event implements DebugProtocol.Event {
    public body: RTTConfigureBody = {} as RTTConfigureBody;

    constructor(params: RTTConfigureBody) {
        super("rtt-configure");
        this.body = params;
    }
}

export enum TerminalInputMode {
    COOKED = "cooked",
    RAW = "raw",
    RAWECHO = "rawecho",
    DISABLED = "disabled",
}

export interface SWOCommonDecoderOpts {
    type: string; // 'console', 'graph', ...
    port?: number; // ITM Port number
    ports?: number[];
}

export interface RTTCommonDecoderOpts {
    type: string; // 'console', 'graph', 'pipe', ...
    pvtTcpPort: string; // [hostname:]port
    port: number; // RTT Channel number

    // Following two used for 'Advanced' category
    pvtTcpPorts: string[];
    ports: number[];

    /** Report byte rates for this decoder to the debug console. See `ThroughputMonitor`. */
    stats?: boolean;
    /** Seconds between rate reports. Default 5. */
    statsInterval?: number;
}

export enum TextEncoding {
    UTF8 = "utf8",
    UTF16LE = "utf16le",
    ASCII = "ascii",
    UCS2 = "ucs2",
}

export enum BinaryEncoding {
    UNSIGNED = "unsigned",
    SIGNED = "signed",
    Q1616 = "Q16.16",
    FLOAT = "float",
}

export interface CTIOpenOCDConfig {
    enabled: boolean;
    initCommands: string[];
    pauseCommands: string[];
    resumeCommands: string[];
}

export interface RTTConsoleDecoderOpts extends RTTCommonDecoderOpts {
    // Console  options
    label: string; // label for window
    prompt: string; // Prompt to use
    noprompt: boolean; // disable prompt
    noclear: boolean; // do not clear screen buffer on connect
    logfile: string; // log IO to file
    inputmode: TerminalInputMode;
    iencoding: TextEncoding; // Encoding used for input
    timestamp: boolean;
    // Binary only options
    scale: number;
    encoding: BinaryEncoding;
}
export class TelemetryEvent extends Event implements DebugProtocol.Event {
    public body: {
        category: string;
        action: string;
        label: string;
        parameters: { [key: string]: string };
    };

    constructor(category: string, action: string, label: string, parameters: { [key: string]: string } = {}) {
        const body = { category: category, action: action, label: label, parameters: parameters };
        super("record-event", body);
        this.body = body;
    }
}

export enum ChainedEvents {
    POSTSTART = "postStart", // Default - a connection was established with the gdb-server, before initialization is done
    POSTINIT = "postInit" /* all init functionality has been done. Generally past programming and stopped at or
     * past reset-vector but depends on customizations */,
}
export interface ChainedConfig {
    enabled: boolean;
    name: string; // Debug configuration to launch (could be attach or launch)
    delayMs: number;
    waitOnEvent: ChainedEvents;
    detached: boolean;
    lifecycleManagedByParent: boolean;
    folder: string;
    overrides: { [key: string]: any };
    inherits: string[];
}

export interface ChainedConfigurations {
    enabled: boolean;
    launches: ChainedConfig[];
    waitOnEvent: ChainedEvents;
    detached: boolean;
    lifecycleManagedByParent: boolean;
    delayMs: number;
    overrides: { [key: string]: any };
    inherits: string[];
}

export interface SWOConfiguration {
    enabled: boolean;
    cpuFrequency: number;
    swoFrequency: number;
    swoEncoding?: "manchester" | "uart";
    pre_decoder?: PreDecoder;
    decoders: SWOCommonDecoderOpts[];
    profile?: boolean;
    source?: string;
    swoPort?: string;
    swoPath?: string;
}

/**
 * Which implementation reads RTT out of the target.
 *
 * Two of these are ours and one is the gdb-server's, and the distinction that matters to most of
 * the code is not which engine runs but **who serves the TCP ports the decoders connect to** --
 * see `rttBuiltinServes`. `"auto"` deliberately never resolves to `"gdb-server"`: arriving from
 * cortex-debug with no `engine` at all should land on our own engine, which is the one we measure
 * and the one that needs no server-side setup.
 *
 * Never two engines at once. Each keeps its own idea of the ring buffer's read pointer, so a pair
 * of them would consume each other's bytes and corrupt the channel.
 */
export type RttEngine = "auto" | "builtin-rust" | "builtin-typescript" | "gdb-server";

/**
 * Where a *builtin* engine serves the decoded channels.
 *
 * Meaningless for `"gdb-server"`, which serves on ports of its own choosing -- one telnet port for
 * J-Link, one per channel for OpenOCD.
 *
 * `tcpPorts` is keyed by RTT channel rather than being a second array parallel to the decoder's
 * `ports`, because the parallel-array version could be misaligned and the code that consumed it
 * said so out loud: "Hopefully ports and tcpPorts are a matched set".
 */
export interface RTTServerConfig {
    hostName?: string;
    /** Port for the lowest channel; any others are chosen free from there. */
    tcpPort?: number;
    /** Exact port per channel. Wins over `tcpPort` for any channel it names. */
    tcpPorts?: { [channel: number]: number };
}

/**
 * True when *we* serve the RTT TCP ports for this configuration, false when the gdb-server does.
 *
 * Deliberately answerable from the configuration alone -- no probe, no Probe Agent, no host. That
 * is what lets the debug adapter, the VS Code frontend and the CLI all reach the same answer
 * without anything being passed between them, and it is the whole reason the `pvtRttConfig` swap
 * could be deleted. The swap existed only to make the gdb-server's RTT setup skip itself, and cost
 * us a J-Link channel-select string written into target memory when the CLI read the stub.
 *
 * Which *builtin* engine reads the target is a separate question, asked only inside the debug
 * adapter, because only it knows whether a Probe Agent exists. Nothing out here needs the answer:
 * both builtins serve the same ports and feed the same decoders.
 */
export function rttBuiltinServes(cfg: RTTConfiguration | undefined): boolean {
    return !!cfg?.enabled && (cfg.engine ?? "auto") !== "gdb-server";
}

/** Servertypes whose gdb-server can serve RTT itself, i.e. the ones with a working `rttCommands()`. */
export const RTT_SERVER_CAPABLE = ["openocd", "jlink"];

/** The outcome of resolving `rttConfig.engine` against the rest of the configuration. */
export interface RttEngineResolution {
    /** Concrete, never `"auto"`. */
    engine: Exclude<RttEngine, "auto">;
    /** Why the answer differs from what was asked. Worth printing; not a failure on its own. */
    why?: string;
    /**
     * What to write instead. Always set when `error` is -- and that is a requirement, not a habit.
     *
     * A refusal reaches the user as a notification from the config resolver and nothing else: the
     * resolver returns `undefined`, so the debug adapter never starts and there is no Debug Console
     * to explain anything in. The message is read once, out of context, so it has to carry its own
     * remedy. Kept apart from `why` because the fallback path prints `why` alone -- there, telling
     * someone what to write would be wrong, since it has already been done for them.
     */
    remedy?: string;
    /** The ask was explicit and impossible. A static configuration error. */
    error?: boolean;
}

/**
 * Turn `rttConfig.engine` into a concrete engine, or say why it cannot be.
 *
 * **Everything this needs is in the configuration**, which is the point: it runs in the config
 * resolver, before the debug adapter starts, so one place decides and the adapter only reports.
 * That was not obvious -- the decision used to take a live `ProxyClient` -- but a session gets a
 * Probe Agent for every servertype except `"external"`, and a client that fails to start throws the
 * session rather than leaving a null behind. So "is there an Agent" is `servertype !== "external"`,
 * and `debugFlags.rspMux` was always just a config field.
 *
 * Having two deciders is the specific failure this avoids. Two sites once tested the engine
 * independently, drifted, and attached a second GDB connection to probe-rs -- which permits one and
 * refused it.
 *
 * **Only `"auto"` substitutes.** Naming an engine is how a user asks *not* to be handed a different
 * one, which is the reason the setting exists, so an explicit ask that cannot be met is an error.
 * `"auto"` is the default, so nobody is refused for having no opinion.
 *
 * **Idempotent**, because the CLI resolves a configuration twice. Re-resolving a written-back value
 * sees an explicit ask rather than `"auto"`, and that is safe only because nothing it tests changes
 * between the passes: a value this function chose is a value it would accept.
 */
export function resolveRttEngine(cfg: RTTConfiguration | undefined, servertype: string, rspMux: boolean | undefined): RttEngineResolution | null {
    if (!cfg?.enabled) {
        return null;
    }
    const asked = cfg.engine ?? "auto";
    if (asked === "gdb-server") {
        if (!RTT_SERVER_CAPABLE.includes(servertype)) {
            return {
                engine: "gdb-server",
                error: true,
                why: `servertype "${servertype}" has no RTT of its own -- only ${RTT_SERVER_CAPABLE.map((v) => `"${v}"`).join(" and ")} can serve it`,
                remedy: 'Remove "engine" to use our own RTT, which works with every supported gdb-server.',
            };
        }
        return { engine: "gdb-server" };
    }
    if (asked === "builtin-typescript") {
        return { engine: "builtin-typescript" };
    }

    // `"auto"` and `"builtin-rust"` want the Agent's engine and differ only in what happens when it
    // cannot run: `"auto"` falls back, `"builtin-rust"` refuses. Both branches below serve both
    // outcomes, which is why `remedy` is conditional -- a fallback has already done the thing, so
    // prescribing it would be noise, and a field set where it must not be printed is an invitation
    // to print it.
    const explicit = asked === "builtin-rust";
    if (servertype === "external") {
        return {
            engine: "builtin-typescript",
            error: explicit,
            why: 'servertype "external" does not start a Probe Agent, and Agent-side RTT needs one',
            remedy: explicit ? 'Use "builtin-typescript", or remove "engine" to fall back automatically.' : undefined,
        };
    }
    if (rspMux === false) {
        // The engine reads target memory through the multiplexer, so without it there is nothing to
        // run on. For `"auto"`, falling back beats losing RTT -- but it must be said out loud:
        // `rspMux: false` is normally set to isolate a problem, and silently changing a second thing
        // at the same time would make the result meaningless.
        return {
            engine: "builtin-typescript",
            error: explicit,
            why: '"debugFlags.rspMux" is false, and Agent-side RTT reads target memory through the multiplexer',
            remedy: explicit ? 'Remove "debugFlags.rspMux": false, or use "builtin-typescript" instead.' : undefined,
        };
    }
    return { engine: "builtin-rust" };
}

/** True when the gdb-server serves the RTT TCP ports. The exact complement of `rttBuiltinServes`. */
export function rttServerServes(cfg: RTTConfiguration | undefined): boolean {
    return !!cfg?.enabled && (cfg.engine ?? "auto") === "gdb-server";
}

export interface PreDecoder extends DecoderSpec {
    channels?: number[] | null;
}
export interface RTTConfiguration {
    enabled: boolean;
    engine?: RttEngine;
    address?: string;
    searchSize?: number;
    searchId?: string;
    /** Builtins only. See `RTTServerConfig`. */
    serve?: RTTServerConfig;
    clearSearch?: boolean;
    polling_interval?: number;
    rtt_start_retry?: number;
    pre_decoder?: PreDecoder;
    decoders: RTTCommonDecoderOpts[];
    /**
     * Why `engine` differs from what was configured, written by `resolveRttEngine` for the debug
     * adapter to print once. A diagnostic, never an input -- the resolver has already decided.
     */
    pvtEngineNote?: string;
}

export interface ElfSection {
    name: string;
    address: number | string; // base address — number or hex string from launch.json, or hex string when created internally
    addressOrig?: string; // original ELF VMA as hex string, set by the DA during symbol loading
}
export interface SymbolFile {
    file: string;
    offset?: number | string; // number or hex string
    textaddress?: number | string; // number or hex string
    sections: ElfSection[];
    sectionMap: { [name: string]: ElfSection };
}

export interface LiveWatchConfig {
    enabled: boolean;
    samplesPerSecond?: number;
}

// Helper function to create a symbolFile object properly with required elements
export function defSymbolFile(file: string): SymbolFile {
    const ret: SymbolFile = {
        file: file,
        sections: [],
        sectionMap: {},
    };
    return ret;
}

export interface HWBreakpointInfo {
    require: boolean;
    limit?: number;
}

export interface HWWatchpointInfo {
    require: boolean;
    limit?: number;
}

// Flags in `debugFlags` that the Probe Agent acts on rather than this extension. They are
// carried to it on `initialize` and change nothing about what we print, so they must not
// count towards `anyFlags` -- which means "show this extension's own debug output".
// Without this, `rspMux: true` would silently switch on every GDB/MI trace in the Debug
// Console, and the two Agent flags would behave differently from each other purely because
// one of them happens to be a string.
export const AGENT_DEBUG_FLAGS = ["rspTrace", "rspMux", "rspTier", "rttDrainBytes"] as const;

export interface DebugFlags {
    gdbTraces?: boolean;
    vscodeRequests?: boolean;
    gdbTracesParsed?: boolean;
    liveGdbTraces?: boolean;
    liveGdbTracesParsed?: boolean;
    timestamps?: boolean;
    disableGdbTimeouts?: boolean;
    pathResolution?: boolean;
    debugDisassembly?: boolean;
    // Agent-side (see AGENT_DEBUG_FLAGS). rspTrace is "off" | "packets" | "all" and writes
    // its own file beside the proxy log, not to the Debug Console; the path is logged when
    // it opens. rspMux defaults to on; set it false to take the multiplexer out of the path
    // for this session only. Both are per session because one Agent serves many.
    //
    // Which RTT engine to use is *not* here: it belongs to the feature it configures,
    // `rttConfig.engine`.
    rspTrace?: string;
    rspMux?: boolean;
    // What the Agent may assume this gdb-server can do: "full" | "haltedOnly" | "unsupported".
    // Unset uses the measured default for the servertype. OpenOCD, ST-LINK, J-Link and probe-rs are
    // all measured as "full"; pyOCD is "haltedOnly" because it queues a read until the next halt
    // rather than refusing it. Setting this is how to find out where a server the matrix has not
    // reached belongs -- see docs-internal/gdb-rsp.md section 7.
    rspTier?: string;
    // Bytes per RTT drain, overriding the measured per-server default in `caps::drain_cap_for_server`.
    //
    // A **measurement knob, not a setting**: the right value is a property of the gdb-server's reply
    // buffer, which cannot be read off its advertised `PacketSize` -- that bounds what the server
    // *accepts*, not what it can send, and ST-LINK advertises plenty while truncating a reply of
    // exactly 1024 bytes. So the value has to be measured per server, and this is how a sweep is run
    // before a new default is committed. It lives here rather than in `rttConfig` for that reason:
    // nobody configuring a debug session should have to hold an opinion about it.
    //
    // Avoid 510, 1022 and 2046: a hex `m` reply is 2n + 4 bytes, so those land on 1024, 2048 and 4096
    // exactly, and a server whose buffer is that size has no room left for its terminator.
    rttDrainBytes?: number;
    anyFlags?: boolean;
}

export enum SessionMode {
    Launch = "launch",
    Attach = "attach",
    Reset = "reset",
}

/**
 * Determines whether file synchronization is needed based on the host configuration.
 * hostConfig Regardless of syncFiles, does the configuration even require syncing?
 * If type is local we don't sync files unless `pvtForceSync` is true to emulate a remote debug
 * Plan is to always use the proxy server. But for the type is local, we only sync if `pvtForceSync` is true.
 * So, avoid syncing if the host is local and `pvtForceSync` is not true. Every other case requires syncing.
 *
 * We are expecting the hostConfig to already have gone through resolveDebugConfiguration or a similar resolution step.
 * @returns True if synchronization is needed, false otherwise.
 */
export function needsProxySync(hostConfig: HostConfig | any): boolean {
    if (hostConfig === undefined || hostConfig === null || hostConfig === false) {
        return false;
    }
    const isObject = typeof hostConfig === "object";
    if (isObject && hostConfig.type === "local") {
        // forceSync can only be true if the launch.json had an object for hostConfig.
        return hostConfig.forceSync === true;
    }
    return true;
}

export function addSyncFileIfNeeded(config: ConfigurationArguments, local: string, remote?: string): void {
    if (!needsProxySync(config.hostConfig)) {
        return;
    }
    if (typeof config.hostConfig !== "object" || config.hostConfig === null) {
        config.hostConfig = { type: "local", enabled: true };
    }
    if (!config.hostConfig.syncFiles) {
        config.hostConfig.syncFiles = [];
    }
    config.hostConfig.syncFiles.push({ local, remote });
}

export interface HostConfig {
    enabled: boolean;
    // User-facing fields (set in launch.json)
    type: "auto" | "ssh" | "local"; // "local" is internal/testing only, not exposed in package.json schema
    /** Settings for `type: "ssh"`, grouped so the SSH-only knobs stay together and the
     *  schema can require a host whenever any of them is set. Ignored for other types. */
    ssh?: {
        /** SSH host or ~/.ssh/config alias. */
        host: string;
        /** Daemon mode: port a Probe Agent is already listening on at the SSH host. */
        proxyPort?: number;
        /** Token of that pre-running agent. Required with `proxyPort`, ignored otherwise. */
        token?: string;
        /** Pre-installed mcu-debug on the SSH host; skips binary deployment. */
        serverPath?: string;
    };
    /** Connect to a Probe Agent the user started themselves. When set, all topology
     *  detection, launching and tunnelling is skipped — the DA dials host:port with
     *  token. All three fields are required; see `definitions.js` for why. Not used for
     *  the SSH topologies, which need their tunnel established first (see ssh.proxyPort). */
    proxy?: { host: string; port: number; token: string };
    syncFiles?: { local: string; remote?: string }[]; // List of files to sync (host-local path glob patterns and optional remote path)

    // Private/calculated fields — set by the frontend (which has VS Code APIs)
    // before passing ConfigurationArguments to the DA (which has no VS Code APIs).
    // The frontend resolves vscode.env.remoteName and computes the correct values.
    pvtProxyHost?: string; // Resolved proxy host: "127.0.0.1", "host.docker.internal", gateway IP, etc.
    pvtProxyBindHost?: string; // Resolved bind host for proxy helper launch (e.g. "127.0.0.1" or "0.0.0.0")
    pvtProxyPort?: number; // Proxy port — from Discovery JSON (extension-launched) or configured port (daemon)
    pvtProxyToken?: string; // Resolved token: generated for an agent we launch, or taken from ssh.token / proxy.token
    pvtProxyPlatform?: string; // Node.js platform of the Probe Agent host ("win32", "darwin", "linux")
    pvtProxyArch?: string; // Node.js CPU architecture of the Probe Agent host ("x64", "arm64", etc.)
    pvtSshTunnelLocalPort?: number; // Local port of the SSH -L tunnel (ssh type only)
    pvtNetworkMode?: string; // Resolved runtime network mode hint (e.g. local, ssh, auto-wsl, auto-dev-container)
    pvtResolved?: boolean; // Whether the config has been resolved and is ready to be used by the DA
    forceSync?: boolean; // Internal use only. Not for definitions.js/launch.json.
}

export class TcpPortDef {
    constructor(
        public name: string,
        public localPort: number,
        public remotePort: number,
    ) {}
}

export interface SerialConfig {
    enabled: boolean;
    ports: SerialParams[];
}

export type CliWatchOnStop = "tree" | "roots" | "changes" | "none";

/** CLI behaviour for `!!watch` or `!!live-watch`; the same shape for both. */
export interface CliWatchOptions {
    /** What to print when the target stops. */
    onStop?: CliWatchOnStop;
    /**
     * `!!watch` only: what to print when the user selects another frame or thread while stopped
     * (`up`, `down`, `frame N`). No "changes": a different frame's values are not changes.
     */
    onFrameChange?: "tree" | "roots" | "none";
    defaultDepth?: number;
    defaultFormat?: "natural" | "hex";
}

export interface CliLaunchJasonOptions {
    logFile?: string;
    watch?: CliWatchOptions;
    liveWatch?: CliWatchOptions;
}

export type TcpPortDefMap = { [name: string]: TcpPortDef };
export interface ConfigurationArguments extends DebugProtocol.LaunchRequestArguments {
    name: string;
    request: string;
    toolchainPath: string;
    toolchainPrefix: string;
    executable: string;
    servertype: string;
    serverpath: string;
    gdbPath: string;
    gdbInterruptMode: GDBInterruptMode;
    objdumpPath: string;
    serverArgs: string[];
    device: string;
    loadFiles: string[];
    symbolFiles: SymbolFile[];
    debuggerArgs: string[];
    routeGdbServerOutputToDebugConsole: boolean;
    overridePreEndSessionCommands: null | string[];
    preConnectCommands: string[];
    preLaunchCommands: string[];
    postLaunchCommands: string[];
    overrideLaunchCommands: string[];
    preAttachCommands: string[];
    postAttachCommands: string[];
    overrideAttachCommands: string[];
    preResetCommands: string[];
    postResetCommands: string[];
    overrideResetCommands: string[];
    postStartSessionCommands: string[];
    postResetSessionCommands: string[];
    overrideGDBServerStartedRegex: string;
    breakAfterReset: boolean;
    svdFile: string;
    svdAddrGapThreshold: number;
    ctiOpenOCDConfig: CTIOpenOCDConfig;
    rttConfig: RTTConfiguration;
    swoConfig: SWOConfiguration;
    serialConfig?: SerialConfig;
    liveWatch: LiveWatchConfig;
    hostConfig?: HostConfig | boolean;
    graphConfig?: any[];
    /// Triple slashes will cause the line to be ignored by the options-doc.py script
    /// We don't expect the following to be in booleann form or have the value of 'none' after
    /// The config provider has done the conversion. If it exists, it means output 'something'
    debugFlags: DebugFlags;
    cwd: string;
    extensionPath: string;
    rtos: string;
    interface: "jtag" | "swd" | "cjtag";
    targetId: string | number;
    runToMain: boolean; // Deprecated: kept here for backwards compatibility
    runToEntryPoint: string;
    registerUseNaturalFormat: boolean;
    variableUseNaturalFormat: boolean;
    chainedConfigurations: ChainedConfigurations;
    hardwareBreakpoints: HWBreakpointInfo;
    hardwareWatchpoints: HWWatchpointInfo;
    pvtSessionMode: SessionMode;
    pvtPorts: TcpPortDefMap;
    pvtParent: ConfigurationArguments;
    pvtMyConfigFromParent: ChainedConfig; // My configuration coming from the parent
    pvtAvoidPorts: number[];
    pvtOpenOCDDebug: boolean;
    pvtGdbServerConsolePort: number;
    env?: { [key: string]: string };
    envFile?: string;

    numberOfProcessors: number;
    targetProcessor: number;

    // J-Link Specific
    ipAddress: string;
    serialNumber: string;
    jlinkscript: string;

    // OpenOCD Specific
    configFiles: string[];
    searchDir: string[];
    openOCDLaunchCommands: string[];
    openOCDPreConfigLaunchCommands: string[];

    // PyOCD Specific
    boardId: string;
    cmsisPack: string;

    // StUtil Specific
    v1: boolean;

    // ST-LINK GDB server specific
    stm32cubeprogrammer: string;

    // BMP Specific
    BMPGDBSerialPort: string;
    powerOverBMP: string;

    // QEMU Specific
    cpu: string;
    machine: string;

    // External
    gdbTarget: string;

    // Stuff that should been already defined in DebugProtocol.LaunchRequestArguments
    osx: any;
    linux: any;
    windows: any;

    pvtIsCli?: boolean; // Whether this configuration is being used in the CLI (as opposed to the DA); set by the CLI session driver
    cliOptions?: CliLaunchJasonOptions; // launch.json `cliOptions`: read by the CLI, ignored by VS Code
    pvtCliOptions?: CliLaunchJasonOptions; // CLI-specific options; set by the CLI session driver
}

export interface DisassemblyInstruction {
    address: string;
    functionName: string;
    offset: bigint;
    instruction: string;
    opcodes: string;
}

export enum CTIAction {
    init,
    pause,
    resume,
}

export enum GDBInterruptMode {
    EXEC_INTERRUPT = "exec-interrupt",
    SIGINT = "SIGINT",
}

export interface GDBServerController extends EventEmitter {
    portsNeeded: string[];
    name: string;
    ports: { [name: string]: TcpPortDef };

    setArguments(args: ConfigurationArguments): void;

    customRequest(command: string, response: DebugProtocol.Response, args: any): boolean;
    connectCommands(): string[];
    launchCommands(): string[];
    attachCommands(): string[];
    resetCommands(): string[];
    allocateRTTPorts(): Promise<void>;
    swoAndRTTCommands(): string[];
    serverExecutable(): string;
    serverArguments(): string[];
    initMatch(): RegExp | null;
    serverLaunchStarted(): void;
    serverLaunchCompleted(): Promise<void> | void;
    debuggerLaunchStarted(obj?: GDBDebugSession): void;
    debuggerLaunchCompleted(): void;
    rttPoll?(): void;
    liveGdbInitCommands?(): string[];
    ctiStopResume?(action: CTIAction): void;
}

export function genDownloadCommands(config: ConfigurationArguments, preLoadCmds: string[]) {
    if (Array.isArray(config?.loadFiles)) {
        if (config.loadFiles.length === 0) {
            return [];
        } else {
            const ret = [...preLoadCmds];
            for (const f of config.loadFiles) {
                const tmp = f.replace(/\\/g, "/");
                ret.push(`file-exec-file "${tmp}"`, "target-download");
            }
            return ret;
        }
    }
    return [...preLoadCmds, "target-download"];
}

export class RTTServerHelper {
    // Channel numbers previously used on the localhost
    public rttLocalPortMap: { [channel: number]: string } = {};
    public allocDone = false;

    // For openocd, you cannot have have duplicate ports and neither can
    // a multiple clients connect to the same channel. Perhaps in the future
    // it wil
    /**
     * Resolve one TCP port per RTT channel any decoder looks at, into `rttLocalPortMap`.
     *
     * `isBuiltin` is the *caller's* intent -- "allocate the ports we will serve" from
     * `RttTcpServer`, versus "allocate the ports the gdb-server will serve" from a server
     * controller. Exactly one of those is right for a given configuration, so the other returns
     * without doing anything.
     *
     * Multiple decoders may watch the same channel (a `console` and a `binary` on channel 0, say);
     * they share its port, which is why the channel set is deduplicated before any port is sought.
     */
    public allocateRTTPorts(cfg: RTTConfiguration, isBuiltin = false, startPort: number = DefaultPortBase.rtt): Promise<void> {
        this.allocDone = true;
        if (!cfg || !cfg.enabled || !cfg.decoders || cfg.decoders.length === 0) {
            return Promise.resolve();
        }
        if (isBuiltin !== rttBuiltinServes(cfg)) {
            // Asked to allocate for the side that is not serving this session.
            return Promise.resolve();
        }

        const channels: number[] = [];
        for (const dec of cfg.decoders) {
            for (const ch of dec.ports && dec.ports.length > 0 ? dec.ports : [dec.port]) {
                if (typeof ch === "number" && !channels.includes(ch)) {
                    channels.push(ch);
                }
            }
        }
        channels.sort((a, b) => a - b);

        // `serve` describes ports *we* bind, so it means nothing on the gdb-server path -- J-Link
        // picks its own telnet port and OpenOCD is told ports by `rttCommands()`.
        const named: { [channel: number]: number } = (isBuiltin && cfg.serve?.tcpPorts) || {};
        const needFree: number[] = [];
        for (const ch of channels) {
            if (typeof named[ch] === "number") {
                this.rttLocalPortMap[ch] = named[ch].toString();
            } else {
                needFree.push(ch);
            }
        }

        if (needFree.length === 0) {
            this.assignPorts(cfg);
            return Promise.resolve();
        }

        // The RTT base already sits in its own band clear of the gdb-server ports (see
        // DefaultPortBase), so no nudge is needed. J-Link passes its own base, 19021, which is
        // the port its documentation tells users to expect for RTT telnet.
        //
        // `serve.tcpPort` names where to *start looking*, not a port to insist on: a single channel
        // lands exactly there whenever it is free, and a busy port yields the next one rather than
        // an unbindable session. Insisting is what `serve.tcpPorts` is for.
        if (isBuiltin && typeof cfg.serve?.tcpPort === "number") {
            startPort = cfg.serve.tcpPort;
        }

        return TcpPortScanner.findFreePorts(needFree.length, { start: startPort, consecutive: false, avoid: undefined }).then((ports) => {
            needFree.forEach((ch, ix) => {
                this.rttLocalPortMap[ch] = ports[ix].toString();
            });
            this.assignPorts(cfg);
        });
    }

    /**
     * Copy the resolved ports from `rttLocalPortMap` onto the decoders that asked for them.
     *
     * Every channel in `rttLocalPortMap` has a real port by the time this runs. The version this
     * replaced had two faults that the channel-keyed map removes rather than fixes: it handed
     * `ports[0]` to *every* channel needing one, so two console decoders on different channels
     * collided on one TCP port; and on the `ports[]` (advanced) path it used the channel number
     * itself as the TCP port, so channel 0 became port 0.
     */
    private assignPorts(cfg: RTTConfiguration) {
        for (const dec of cfg.decoders) {
            if (dec.ports && dec.ports.length > 0) {
                dec.pvtTcpPorts = dec.ports.map((p) => this.rttLocalPortMap[p]);
            } else {
                dec.pvtTcpPort = this.rttLocalPortMap[dec.port];
            }
        }
    }

    /**
     * Announce each decoder's resolved port, so the host connects a source to it.
     *
     * Guarded by `isBuiltin` for the same reason as `allocateRTTPorts`, and more sharply: with the
     * `pvtRttConfig` swap gone there is one `rttConfig` object and one set of decoder objects, so
     * the side that is not serving would otherwise emit the ports the serving side had just written
     * onto those same decoders -- two sources per channel, both reading the one socket.
     */
    public emitConfigures(cfg: RTTConfiguration, obj: EventEmitter, isBuiltin = false): boolean {
        let ret = false;
        if (isBuiltin !== rttBuiltinServes(cfg)) {
            return false;
        }
        if (cfg.enabled) {
            for (const dec of cfg.decoders) {
                if (dec.pvtTcpPort || dec.pvtTcpPorts) {
                    obj.emit(
                        "event",
                        new RTTConfigureEvent({
                            type: "socket",
                            decoder: dec,
                        }),
                    );
                    ret = true;
                }
            }
        }
        return ret;
    }

    /**
     * Zero the RTT search id before anything starts polling for it. Optional; `[]` when a server has
     * no way to write target memory before the program runs.
     *
     * Separate from `rttCommands()` because of *when* it has to happen, not what it does.
     * `rttCommands()` is issued from `runSessionModeCommands()`, which fires on `configurationDone` --
     * and the Agent's RTT engine is started by `postInitComplete()`, which is deliberately not
     * awaited. So the engine is already searching by then. Observed: engine started at 19:33:46.410,
     * control block "found" at .411, 78 `Invalid` descriptor errors following.
     *
     * The search id sits in `.data`, which the target's startup copies from flash to SRAM -- and SRAM
     * survives a reset. So a launch finds the *previous* run's id at 0 ms, before this run has
     * initialised anything, and reads a descriptor that is either garbage (an error) or stale and
     * self-consistent (silently delivers whatever bytes are at those offsets as RTT output).
     *
     * This is why the clear cannot move into the Agent, tempting though it is: it is only safe while
     * the target is halted *before* startup copies `.data` over it. Afterwards it destroys a valid
     * block the firmware will never rewrite, and RTT is dead for the session. Only this side knows
     * "we are launching and the image has just been loaded".
     */
    public static clearSearchCommands(args: ConfigurationArguments): string[] {
        const cfg = args.rttConfig;
        if (!cfg?.enabled || !cfg.clearSearch || args.request !== "launch" || args.pvtSessionMode === SessionMode.Reset) {
            return [];
        }
        if (!cfg.address || !cfg.address.toLowerCase().startsWith("0x")) {
            // We expect address and searchId to be valid and defined at this point.
            throw new Error("RTT clear search requires address to be defined and address must start with 0x.");
        }
        // Write 16 bytes of zero to clear the RTT search id.
        return [`-data-write-memory-bytes ${cfg.address} 00 10`];
    }
}

export function calculatePortMask(decoders: any[]) {
    if (!decoders) {
        return 0;
    }

    let mask: number = 0;
    decoders.forEach((d) => {
        if (d.type === "advanced") {
            for (const port of d.ports) {
                mask = (mask | (1 << port)) >>> 0;
            }
        } else {
            mask = (mask | (1 << d.port)) >>> 0;
        }
    });
    return mask;
}

export function getGDBSWOInitCommands(config: SWOConfiguration): string[] {
    if (!config || typeof config !== "object") return [];

    const { decoders, swoFrequency, cpuFrequency, swoEncoding } = config;
    const portMask = "0x" + calculatePortMask(decoders).toString(16);
    const ratio = Math.floor(cpuFrequency / swoFrequency) - 1;

    const commands = [`set $cpuFreq = ${cpuFrequency}`, `set $swoFreq = ${swoFrequency}`, `set $swoPortMask = ${portMask}`, `set $swoFormat = ${swoEncoding === "manchester" ? 1 : 2}`, "SWO_Init"];

    if (config.profile) {
        commands.push("EnablePCSample");
    }
    return commands;
}

export function createPortName(procNum: number, prefix: string = "gdbPort"): string {
    return prefix + (procNum === 0 ? "" : procNum.toString());
}

// Every caller of this binds the port itself, immediately. The reservation only has to survive
// the scan, so drop the holding socket before handing the port back -- the port stays in
// TcpPortScanner.AvoidPorts so we will not offer it again.
export async function getAnyFreePort(preferred: number): Promise<number> {
    const ports = await TcpPortScanner.findFreePorts(1, { start: preferred, consecutive: false, avoid: undefined });
    await TcpPortScanner.unlockPortsIfFree(ports);
    TcpPortScanner.EmitAllocated(ports);
    return ports[0];
}

export function parseHexOrDecInt(str: string): number {
    return str.startsWith("0x") ? parseInt(str.substring(2), 16) : parseInt(str, 10);
}

export function toStringDecHexOctBinObsolete(val: number /* should be an integer */): string {
    if (Number.isNaN(val)) {
        return "NaN: Not a number";
    }
    if (!Number.isSafeInteger(val)) {
        // TODO: Handle bigNum's. We eventually have to. We need to use bigint as javascript
        // looses precision beyond 53 bits
        return "Big Num: " + val.toString() + "\nother-radix values not yet available. Sorry";
    }

    let ret = `dec: ${val}`;
    if (val < 0) {
        val = -val;
        val = (~(val >>> 0) + 1) >>> 0;
    }
    let str = val.toString(16);
    str = "0x" + "0".repeat(Math.max(0, 8 - str.length)) + str;
    ret += `\nhex: ${str}`;

    str = val.toString(8);
    str = "0".repeat(Math.max(0, 12 - str.length)) + str;
    ret += `\noct: ${str}`;

    str = val.toString(2);
    str = "0".repeat(Math.max(0, 32 - str.length)) + str;
    let tmp = "";
    while (true) {
        if (str.length <= 8) {
            tmp = str + tmp;
            break;
        }
        tmp = " " + str.slice(-8) + tmp;
        str = str.slice(0, -8);
    }
    ret += `\nbin: ${tmp}`;
    return ret;
}

export function toStringDecHexOctBin32or64(val: bigint, is64: boolean = false): string {
    if (is64) {
        return toStringDecHexOctBin(val, 64);
    } else {
        return toStringDecHexOctBin(val, 32);
    }
}

export function toStringDecHexOctBin(val: bigint, bitWidth_: number): string {
    const bitWidth = BigInt(bitWidth_);
    let ret = `dec: ${val}`;
    if (val < 0) {
        val = (1n << bitWidth) + val;
    }
    let str = val.toString(16).padStart(Number(bitWidth / 4n), "0");
    ret += `\nhex: ${str}`;

    str = val.toString(8).padStart(Number(bitWidth / 3n), "0");
    ret += `\noct: ${str}`;

    str = val.toString(2).padStart(Number(bitWidth), "0");
    let tmp = "";
    while (str.length > 0) {
        tmp = " " + str.slice(-8) + tmp;
        str = str.slice(0, -8);
    }
    ret += `\nbin:${tmp}`;
    return ret;
}

// nBits is 8,16,32,64 (atleast a multiple of 4)
export function formatHexValue(val: bigint, nBits: number): string {
    const bitWidth = BigInt(nBits);
    if (val < 0) {
        val = (1n << bitWidth) + val;
    }
    let str = val.toString(16).padStart(Number(bitWidth / 4n), "0");
    return `0x${str}`;
}

export function parseHostPort(hostPort: string) {
    let port: number;
    let host = "127.0.0.1";
    const match = hostPort.match(/(.*):([0-9]+)/);
    if (match) {
        host = match[1] ? match[1] : host;
        port = parseInt(match[2], 10);
    } else {
        if (hostPort.startsWith(":")) {
            hostPort = hostPort.slice(1);
        }
        port = parseInt(hostPort, 10);
    }
    return { port: port, host: host };
}

export class ResettableInterval {
    protected intervalId: NodeJS.Timeout | null = null;
    protected args: any[];

    constructor(
        protected cb: (...args: any[]) => void,
        protected interval: number,
        runNow: boolean = false,
        ...args: any[]
    ) {
        this.args = args;
        if (runNow) {
            this.cb(...this.args);
        }
        this.intervalId = setInterval(this.cb, this.interval, ...this.args);
    }

    public kill() {
        if (this.isRunning()) {
            clearInterval(this.intervalId!);
            this.intervalId = null;
        }
    }

    public reset(interval?: number) {
        this.kill();
        if (interval !== undefined) {
            this.interval = interval;
        }
        this.intervalId = setInterval(this.cb, this.interval, ...this.args);
    }

    public isRunning() {
        return this.intervalId != null;
    }
}

export class ResettableTimeout {
    protected timeoutId: NodeJS.Timeout | null = null;
    protected args: any[];

    constructor(
        protected cb: (...args: any) => void,
        protected interval: number,
        ...args: any[]
    ) {
        this.args = args;
        this.timeoutId = setTimeout(
            (...args) => {
                this.timeoutId = null;
                this.cb(...this.args);
            },
            this.interval,
            ...this.args,
        );
    }

    public kill() {
        if (this.isRunning()) {
            clearTimeout(this.timeoutId!);
            this.timeoutId = null;
        }
    }

    public reset(interval?: number) {
        this.kill();
        if (interval !== undefined) {
            this.interval = interval;
        }
        this.timeoutId = setTimeout(this.cb, this.interval, ...this.args);
    }

    public isRunning() {
        return this.timeoutId !== null;
    }
}

export class HrTimer {
    private start: bigint;
    constructor() {
        this.start = process.hrtime.bigint();
    }

    public restart(): void {
        this.start = process.hrtime.bigint();
    }

    public getStart(): bigint {
        return this.start;
    }

    public static getNow(): bigint {
        return process.hrtime.bigint();
    }

    public deltaNs(): string {
        return (process.hrtime.bigint() - this.start).toString();
    }

    public deltaUs(): string {
        return this.toStringWithRes(3);
    }

    public deltaMs(): string {
        return this.toStringWithRes(6);
    }

    public createPaddedMs(padding: number): string {
        const hrUs = this.deltaMs().padStart(padding, "0");
        // const hrUsPadded = (hrUs.length < padding) ? '0'.repeat(padding - hrUs.length) + hrUs : '' + hrUs ;
        // return hrUsPadded;
        return hrUs;
    }

    public static toLocalISOString(date: Date): string {
        const pad = (num: number, len: number = 2) => String(num).padStart(len, "0");
        // const tzo = -date.getTimezoneOffset();
        // const dif = tzo >= 0 ? '+' : '-';

        return (
            date.getFullYear() +
            "-" +
            pad(date.getMonth() + 1) +
            "-" +
            pad(date.getDate()) +
            "T" +
            pad(date.getHours()) +
            ":" +
            pad(date.getMinutes()) +
            ":" +
            pad(date.getSeconds()) +
            "." +
            pad(date.getMilliseconds(), 3)
        );
        //    dif + pad(Math.floor(Math.abs(tzo) / 60)) +
        // ':' + pad(Math.abs(tzo) % 60);
    }

    public static createDateTimestamp(): string {
        const date = new Date();
        const ret = `[${HrTimer.toLocalISOString(date)}]`;
        return ret;
    }

    public createDateTimestampWithDelta(): string {
        const hrUs = this.createPaddedMs(6);
        const date = new Date();
        const ret = `[${HrTimer.toLocalISOString(date)} +${hrUs}ms]`;
        return ret;
    }

    private static tzStr = "";
    private static tzOffsetMins = 0;
    private static getGmtOffsetString(): string {
        if (HrTimer.tzStr === "") {
            const date = new Date();
            HrTimer.tzOffsetMins = date.getTimezoneOffset();
            const tzoHrs = HrTimer.tzOffsetMins / 60;
            date.setMinutes(date.getMinutes() - HrTimer.tzOffsetMins);
            HrTimer.tzStr = " GMT" + (tzoHrs < 0 ? "+" : "-") + tzoHrs.toFixed(1);
            if (HrTimer.tzStr.endsWith(".0")) {
                HrTimer.tzStr = HrTimer.tzStr.substring(0, HrTimer.tzStr.length - 2);
            }
        }
        return HrTimer.tzStr;
    }

    private toStringWithRes(res: number) {
        const diff = process.hrtime.bigint() - this.start + BigInt(10 ** res / 2);
        let ret = diff.toString();
        ret = ret.length <= res ? "0" : ret.substr(0, ret.length - res);
        return ret;
    }
}

// This is not very precise. It is for seeing if the string has any special characters
// where will need to put the string in quotes as a precaution. This is more a printing
// aid rather an using for an API
export function quoteShellAndCmdChars(s: string): string {
    const quote = /[\s"*[\]!@#$%^&*()\\:]/g.test(s) ? '"' : "";
    s = s.replace(/"/g, '\\"').replace(/\\/g, "\\\\");
    return quote + s.replace(/"/g, '\\"') + quote;
}

export function quoteShellCmdLine(list: string[]): string {
    return list.map((s) => quoteShellAndCmdChars(s)).join(" ");
}

//
// For callback `cb`, fatal = false when file exists but header does not match. fatal = true means
// we could not even read the file. Use `cb` to print what ever messages you want. It is optional.
//
// Returns true if the ELF header match the elf magic number, false in all other cases
//
export function validateELFHeader(exe: string, cb?: (str: string, fatal: boolean) => void): boolean {
    try {
        if (!fs.existsSync(exe)) {
            if (cb) {
                cb(`File not found "executable": "${exe}"`, true);
            }
            return false;
        }
        const buffer = Buffer.alloc(16);
        const fd = fs.openSync(exe, "r");
        const n = fs.readSync(fd, buffer, 0, 16, 0);
        fs.closeSync(fd);
        if (n !== 16) {
            if (cb) {
                cb(`Could not read 16 bytes from "executable": "${exe}"`, true);
            }
            return false;
        }
        // First four chars are 0x7f, 'E', 'L', 'F'
        if (buffer[0] !== 0x7f || buffer[1] !== 0x45 || buffer[2] !== 0x4c || buffer[3] !== 0x46) {
            if (cb) {
                cb(`Not a valid ELF file "executable": "${exe}". Many debug functions can fail or not work properly`, false);
            }
            return false;
        }
        return true;
    } catch (e) {
        if (cb) {
            cb(`Could not read file "executable": "${exe}" ${e ? e.toString() : ""}`, true);
        }
        return false;
    }
}

//
// You have two choices.
// 1. Get events that you subscribe to or
// 2. get immediate callback and you will not get events
//
// There are three events
//  emit('error', err)                -- only emit
//  emit('close') and cb(null)
//  emit('line', line)  or cb(line)   -- NOT both, line can be empty ''
//  emit('exit', code, signal)        -- Only emit, NA for a stream Readable
//
// Either way, you will get a promise though. On Error though no rejection is issued and instead, it will
// emit and error and resolve to false
//
// You can chose to change the callback anytime -- perhaps based on the state of your parser. The
// callback has to return true to continue reading or false to end reading
//
// On exit for program, you only get an event. No call back.
//
// Why? Stuff like objdump/nm can produce very large output and reading them into a mongo
// string is a disaster waiting to happen. It is slow and will fail at some point. On small
// output, it may be faster but not on large ones. Tried using temp files but that was also
// slow. In this mechanism we use streams and NodeJS readline to hook things up and read
// things line at a time. Most of that kind of output needs to be parsed line at a time anyways
//
// Another benefit was we can run two programs at the same time and get the output of both in
// the same time as running just one. NodeJS is amazing juggling stuff and although not-multi threaded
// it almost look like it
//
// Finally, you can also use a file or a stream to read instead of a program to run.
//
export class SpawnLineReader extends EventEmitter {
    public callback: null | ((line: string) => boolean) = null;
    private promise: Promise<boolean> | null = null;
    constructor() {
        super();
    }

    public startWithProgram(prog: string, args: readonly string[] = [], spawnOpts: childProcess.SpawnOptions = {}, cb: null | ((line: string) => boolean) = null): Promise<boolean> {
        if (this.promise) {
            throw new Error("SpawnLineReader: can't reuse this object");
        }
        this.callback = cb;
        this.promise = new Promise<boolean>((resolve) => {
            try {
                const child = childProcess.spawn(prog, args, spawnOpts);
                child.on("error", (err) => {
                    this.emit("error", err);
                    resolve(false);
                });
                child.on("exit", (code: number, signal: string) => {
                    this.emit("exit", code, signal);
                    // read-line will resolve. Not us
                });
                this.doReadline(child.stdout!, resolve);
            } catch (e) {
                this.emit("error", e);
            }
        });
        return this.promise;
    }

    public startWithStream(rStream: stream.Readable, cb: null | ((line: string) => boolean) = null): Promise<boolean> {
        if (this.promise) {
            throw new Error("SpawnLineReader: can't reuse this object");
        }
        this.callback = cb;
        this.promise = new Promise<boolean>((resolve) => {
            this.doReadline(rStream, resolve);
        });
        return this.promise;
    }

    public startWithFile(filename: fs.PathLike, options?: Parameters<typeof fs.createReadStream>[1], cb: null | ((line: string, err?: any) => boolean) = null): Promise<boolean> {
        if (this.promise) {
            throw new Error("SpawnLineReader: can't reuse this object");
        }
        this.callback = cb;
        this.promise = new Promise<boolean>((resolve) => {
            const readStream = fs.createReadStream(filename, options);
            readStream.on("error", (e) => {
                this.emit("error", e);
                resolve(false);
            });
            readStream.on("open", () => {
                this.doReadline(readStream, resolve);
            });
        });
        return this.promise;
    }

    private doReadline(rStream: stream.Readable, resolve: (value: boolean) => void) {
        try {
            const rl = readline.createInterface({
                input: rStream,
                crlfDelay: Infinity,
                terminal: false,
            });
            rl.on("line", (line) => {
                if (this.callback) {
                    if (!this.callback(line)) {
                        rl.close();
                    }
                } else {
                    this.emit("line", line);
                }
            });
            rl.once("close", () => {
                if (this.callback) {
                    this.callback("");
                }
                rStream.destroy();
                this.emit("close");
                resolve(true);
            });
        } catch (e) {
            this.emit("error", e);
        }
    }
}

// Both arguments are expected to be full path names
export function getPathRelative(base: string, target: string) {
    if (os.platform() === "win32") {
        base = base.replace(/\\/g, "/");
        target = target.replace(/\\/g, "/");
    }
    if (!path.isAbsolute(base) || !path.isAbsolute(target)) {
        return target;
    }
    const baseElts = base.split("/");
    const targetElts = target.split("/");
    if (!base || !target || base.length > target.length || baseElts[0] !== targetElts[0]) {
        // Roots don't even match or base is larger than the target, so no point
        return target;
    }
    while (baseElts.length && targetElts.length) {
        if (baseElts[0] !== targetElts[0]) {
            break;
        }
        baseElts.shift();
        targetElts.shift();
    }
    if (baseElts.length === 0) {
        return "./" + targetElts.join("/");
    }
    if (baseElts.length > 4) {
        return target;
    }
    while (baseElts.length) {
        targetElts.unshift("..");
        baseElts.shift();
    }
    const ret = targetElts.join("/");
    return ret;
}

/**
 * Converts a client-provided source file path to a canonical form for use as a map key.
 * Handles relative paths, different path separators, drive letter normalization on Windows,
 * file:// URI schemes, UNC paths, and WSL paths.
 *
 * @param sourcePath - The path from the client (may be relative, absolute, file:// URI, UNC, or WSL path)
 * @returns A canonical absolute path suitable for use as a map key
 */
export function canonicalizePath(sourcePath: string, doResolve: boolean = true): string {
    // Handle file:// URIs
    if (sourcePath.startsWith("file://")) {
        // Remove file:// prefix and decode URI components
        sourcePath = decodeURIComponent(sourcePath.substring(7));
        // On Windows, file:///C:/... becomes /C:/... so we need to strip the leading /
        if (os.platform() === "win32" && /^\/[a-zA-Z]:/.test(sourcePath)) {
            sourcePath = sourcePath.substring(1);
        }
    }

    // Handle WSL mount paths (/mnt/c/... -> C:/... when on Windows or in WSL)
    const wslMountMatch = sourcePath.match(/^\/mnt\/([a-z])\//i);
    if (wslMountMatch) {
        const driveLetter = wslMountMatch[1].toUpperCase();
        sourcePath = `${driveLetter}:/${sourcePath.substring(7)}`; // Skip "/mnt/c/"
    }

    // Convert to absolute path and normalize
    let canonical = doResolve || path.isAbsolute(sourcePath) ? path.resolve(sourcePath) : sourcePath;

    // On Windows, normalize separators and drive letters
    if (os.platform() === "win32") {
        canonical = canonical.replace(/\\/g, "/");

        // Normalize drive letter to uppercase (C:/ not c:/)
        if (/^[a-z]:/.test(canonical)) {
            canonical = canonical.charAt(0).toUpperCase() + canonical.slice(1);
        }

        // Normalize UNC paths (//server/share or \\server\share -> //SERVER/SHARE for consistency)
        // UNC paths start with // or \\
        if (canonical.startsWith("//")) {
            const parts = canonical.substring(2).split("/");
            if (parts.length >= 2) {
                // Normalize server and share names to uppercase for consistent keys
                parts[0] = parts[0].toUpperCase(); // server
                parts[1] = parts[1].toUpperCase(); // share
                canonical = "//" + parts.join("/");
            }
        }
    }

    return canonical;
}

/**
 * Copies properties from a source object to a new object,
 * keeping only properties defined by a specified interface.
 *
 * @param source The object to copy properties from.
 * @param template A template object (often an empty object cast to the interface)
 *                 whose keys define the properties to be copied.
 * @returns A new object with only the allowed properties.
 */
export function copyInterfaceProperties<T extends object, S extends T>(source: S, template: T): T {
    const result = {} as T;
    const allowedKeys = Object.keys(template) as Array<keyof T>;

    for (const key of allowedKeys) {
        if (Object.prototype.hasOwnProperty.call(source, key)) {
            result[key] = source[key];
        }
    }

    return result;
}

export function awaitWithTimeout<T>(p: Promise<T>, timeout: number): Promise<T> {
    // A promise that rejects after 'timeout' milliseconds
    let timer: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`Execution timeout of ${timeout}ms reached`));
        }, timeout);
        timer.unref();
    });

    // Race the original promise against the timeout promise. Clear the timer however the race
    // ends -- a bare race leaves it armed for the full duration even when `p` settled at once,
    // holding the closure alive with it.
    return Promise.race([p, timeoutPromise]).finally(() => {
        if (timer) {
            clearTimeout(timer);
            timer = undefined;
        }
    });
}

/**
 * Reads the first 20 bytes of a binary and returns true if it is a native
 * executable for the given platform and CPU architecture.  This prevents
 * accidentally running a macOS arm64 dev build inside a Linux x64 container
 * (or any similar mismatch) when the unqualified bin/<name> shortcut exists.
 *
 * Formats handled:
 *   ELF    (Linux)   – magic 7f 45 4c 46, e_machine at bytes 18-19 (LE)
 *   Mach-O (macOS)  – magic cf fa ed fe (64-bit LE), cputype at bytes 4-7
 *   PE     (Windows) – magic 4d 5a (MZ), any PE binary is treated as win32
 */
export function binaryMatchesPlatform(filePath: string, platform: NodeJS.Platform, arch: string): boolean {
    try {
        const fd = fs.openSync(filePath, "r");
        const buf = Buffer.alloc(20);
        fs.readSync(fd, buf, 0, 20, 0);
        fs.closeSync(fd);

        // ELF (Linux)
        if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
            if (platform !== "linux") {
                return false;
            }
            const machine = buf.readUInt16LE(18); // e_machine field
            if (arch === "x64") {
                return machine === 0x003e;
            } // EM_X86_64
            if (arch === "arm64") {
                return machine === 0x00b7;
            } // EM_AARCH64
            return false;
        }

        // Mach-O 64-bit little-endian (macOS)
        if (buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) {
            if (platform !== "darwin") {
                return false;
            }
            const cputype = buf.readUInt32LE(4);
            if (arch === "x64") {
                return cputype === 0x01000007;
            } // CPU_TYPE_X86_64
            if (arch === "arm64") {
                return cputype === 0x0100000c;
            } // CPU_TYPE_ARM64
            return false;
        }

        // PE (Windows) — MZ header
        if (buf[0] === 0x4d && buf[1] === 0x5a) {
            return platform === "win32";
        }

        return false; // Unrecognised format — treat as incompatible
    } catch {
        return false;
    }
}

/**
 * Returns the path to the mcu-debug executable for the current platform and architecture. Will throw if not found.
 *
 * @param extPath - VSCode extension path
 * @returns path to the exeutable (can be a debug version if it matches current platform and architecture)
 *
 * env.PROD_MCU_DEBUG_HELPER can be set to "1" to disable the check for a dev build and always use the
 * unqualified bin/mcu-debug (if it exists)
 */
export function getHelperExecutable(extPath: string): string {
    // const extPath = this.session.args.extensionPath;
    const platform = process.platform;
    const arch = process.arch;
    let helperName = "mcu-debug-agent";
    if (platform === "win32") {
        helperName += ".exe";
    }
    const devPath = `${extPath}/bin/${helperName}`;
    if (fs.existsSync(devPath) && process.env.PROD_MCU_DEBUG_HELPER !== "1") {
        if (binaryMatchesPlatform(devPath, platform, arch)) {
            return devPath;
        }
        // Binary exists but is for a different platform/arch (e.g. a macOS arm64
        // dev build present while running inside a Linux x64 container, or under WSL).
        // Fall through to the platform-specific subdirectory.
    }
    const helperPath = `${extPath}/bin/${platform}-${arch}/${helperName}`;
    if (fs.existsSync(helperPath)) {
        try {
            // Quick defensive check before returning
            if (process.platform !== "win32") {
                const stats = fs.statSync(helperPath);
                if (!(stats.mode & 0o100)) {
                    // Check if the owner-execute bit is missing
                    fs.chmodSync(helperPath, 0o755);
                }
            }
        } catch (e) {
            // If we fail to set permissions, we can still try to execute it. It might work if the file already has execute permissions or if the OS doesn't enforce them (e.g. Windows).
        }
        return helperPath;
    } else {
        throw new Error(`mcu-debug executable not found for platform ${platform} and architecture ${arch} at path ${helperPath}`);
    }
}

// processVarSubstitution — generic prefix-aware variable substitution with escape handling.
//
// prefix    : the string between "${" and the variable name, e.g. "env:", "config:", or "" for bare ${VAR}.
// vars      : map of variable name → replacement value.
// errFn     : optional callback invoked for each missing variable.
//
// Escape sequences (always processed regardless of prefix):
//   \\  → \        \n → newline    \r → CR    \t → tab
//   \${<prefix>VAR}  → literal ${<prefix>VAR}  (suppresses substitution)
//   \<x>  → x       (any other character)
// Substitution:
//   ${<prefix>VAR}   → vars[VAR] if defined, otherwise the original match is kept and errFn is called.
//   \\${<prefix>VAR} → literal \ followed by the substituted value (the escape only covers the backslash).
// resolveVarMap — expand references that appear inside the variable *values*.
//
// Why this is needed at all: `String.prototype.replace` never re-examines the text it inserts. So a
// variable whose value is itself a template substitutes once and stops --
// `builtins.executable = "${workspaceFolder}/target/app.elf"` turns `${executable}` into
// `"${workspaceFolder}/target/app.elf"` and leaves that reference standing. Resolving the map
// against itself first means one pass over the document is always enough, however deep the nesting.
//
// Running the whole substitution twice looks like it fixes this, and must not be used: the second
// pass also re-processes the *escapes*, so `\\` collapses to `\`, a literal `\n` becomes a newline,
// and `\${VAR}` -- written precisely to prevent substitution -- loses its backslash and is then
// substituted. Nesting is a property of the values; escaping is a property of the document. Only the
// former may be resolved more than once.
//
// References only: escapes are deliberately **not** processed here. Values are data, and on Windows
// they are full of backslashes -- running escape rules over `C:\Users\me` would eat them.
export function resolveVarMap(vars: { [key: string]: string }, prefix: string, errFn?: (msg: string, prop?: string) => void): { [key: string]: string } {
    const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const varNamePat = prefix === "" ? "[^}:]+" : "[^}]+";
    const pattern = `\\$\\{${esc}(${varNamePat})\\}`;
    const resolved: { [key: string]: string } = {};
    // Names currently being expanded, so a cycle is caught rather than recursed into for ever.
    const inProgress = new Set<string>();
    // "This name is part of a cycle, so it has no value." Propagated rather than patched over at the
    // point of detection: unwinding it all the way out is what lets every name in the cycle keep the
    // text its author wrote. Returning the half-expanded string instead compounds the surrounding
    // text once per level -- `A = "${A}/x"` came back as `"${A}/x/x"`, which is neither the input
    // nor a resolution.
    const CYCLIC = Symbol("cyclic");
    // Names already known to be in a cycle. Checked *before* the memo, because the loop below
    // records an authored value for each one -- and a later name reaching it must see "no value",
    // not mistake that authored text for a resolution and build on it. Without this, `A = "${B}/a"`
    // with `B = "${A}/b"` left A correct and B as `"${B}/a/b"`.
    const cyclicNames = new Set<string>();

    const expand = (name: string): string | typeof CYCLIC => {
        if (cyclicNames.has(name)) {
            return CYCLIC;
        }
        if (Object.prototype.hasOwnProperty.call(resolved, name)) {
            return resolved[name];
        }
        const raw = vars[name];
        if (raw === undefined) {
            return `\${${prefix}${name}}`;
        }
        if (inProgress.has(name)) {
            return CYCLIC;
        }
        inProgress.add(name);
        let cyclic = false;
        // A fresh RegExp per call: one shared global regex carries `lastIndex` across the nested
        // `replace` this recursion performs, and would skip matches in the outer value.
        let out = raw;
        if (typeof raw === "string") {
            // A defenive check. We know the dict should have only string values, but just in case
            // make sure. Normal props can be things other than strings if the caller did not take care of it
            out = raw.replace(new RegExp(pattern, "g"), (match, ref: string) => {
                if (vars[ref] === undefined) {
                    errFn?.(`Variable "\${${prefix}${ref}}" not found"`, ref);
                    return match;
                }
                const value = expand(ref);
                if (value === CYCLIC) {
                    cyclic = true;
                    return match;
                }
                return value;
            });
        }
        inProgress.delete(name);
        if (cyclic) {
            // Not memoised: this name is only cyclic *as reached from here*. Recording it would
            // poison an independent lookup that never enters the cycle.
            return CYCLIC;
        }
        resolved[name] = out;
        return out;
    };

    for (const name of Object.keys(vars)) {
        if (expand(name) === CYCLIC) {
            errFn?.(`Variable "\${${prefix}${name}}" refers to itself, directly or through another variable; left unsubstituted`, undefined);
            cyclicNames.add(name);
            resolved[name] = vars[name];
        }
    }
    return resolved;
}

/**
 * `fn` applied to every string in a JSON-like value (a launch configuration); objects and arrays are
 * rebuilt, anything else is kept as is. Keys are left alone. This is how variables are substituted in
 * a configuration: in its values, never in its JSON text, where escape rules collide with JSON's own.
 */
export function mapConfigStrings(value: any, fn: (str: string) => string): any {
    if (typeof value === "string") {
        return fn(value);
    }
    if (Array.isArray(value)) {
        const mapped = value.map((v) => mapConfigStrings(v, fn));
        return mapped;
    }
    if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapConfigStrings(v, fn)]));
    }
    return value;
}

/**
 * Replace `${<prefix>NAME}` references in `str` with values from `vars`.
 *
 * `escapes` decides what a backslash means:
 * - `"all"` (default) -- for free text: `\\` is one backslash, `\n` `\r` `\t` are control characters,
 *   `\${...}` is a literal reference, and any other `\x` is just `x`.
 * - `"none"` -- for a value that is already a decoded string, such as one from a parsed launch.json.
 *   Every backslash is literal and every reference is substituted, as in VS Code: a regex `\d+` or a
 *   Windows path `C:\Users\${VAR}` comes through intact. (A reference to an unknown name is left as is,
 *   which is the only way to keep a literal `${...}` -- VS Code has no escape for it either.)
 */
export function processVarSubstitution(
    str: string,
    vars: { [key: string]: string },
    prefix: string,
    errFn?: (msg: string, prop?: string) => void,
    escapes: "all" | "none" = "all",
    alreadyResolved: boolean = false,
): string {
    // Values first, document second. See `resolveVarMap` for why one pass over the document is then
    // sufficient, and why running this whole function twice instead is not a substitute for it.
    // Callers walking a whole config with `mapConfigStrings` can pre-resolve the map once and pass
    // `alreadyResolved = true` to avoid re-scanning every entry in `vars` for every string.
    if (!alreadyResolved) {
        vars = resolveVarMap(vars, prefix, errFn);
    }
    const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // When prefix is empty, exclude ':' from variable names so that ${env:FOO} and ${config:BAR}
    // are not matched as bare variables named "env:FOO" / "config:BAR".
    const varNamePat = prefix === "" ? "[^}:]+" : "[^}]+";
    const reference = `(\\$\\{${esc}(${varNamePat})\\})`;
    const re = escapes === "all" ? new RegExp(`\\\\(\\\\|\\$\\{${esc}${varNamePat}\\}|[\\s\\S])|${reference}`, "g") : new RegExp(`((?!))?${reference}`, "g"); // that first group can never match: no escapes
    return str.replace(re, (match, escaped, _varRef, varName) => {
        if (escaped !== undefined) {
            if (escaped === "\\") {
                return "\\";
            }
            if (escaped === "n") {
                return "\n";
            }
            if (escaped === "r") {
                return "\r";
            }
            if (escaped === "t") {
                return "\t";
            }
            return escaped; // \${<prefix>VAR} → ${<prefix>VAR}, \g → g, etc.
        }
        if (vars[varName] !== undefined) {
            return vars[varName];
        }
        errFn?.(`Variable "\${${prefix}${varName}}" not found"`, varName);
        return match;
    });
}

// Parses one line from an envFile.  Returns { key, value } or null for blank/comment lines.
//
// Quoting rules:
//   Unquoted  KEY=VALUE      — value is literal (trimmed); backslashes are NOT escape chars,
//                              so Windows paths work as-is (e.g. C:\Users\test).
//   Double-quoted KEY="VALUE" — surrounding quotes are stripped; recognised escape sequences:
//                              \\ → \   \" → "   \n → newline   \r → CR   \t → tab.
//                              Any other \x passes through as x.
//   Single-quoted KEY='VALUE' — surrounding quotes are stripped; value is fully literal,
//                              no escape processing of any kind.
//
// Lines whose first non-whitespace character is '#' are treated as comments and ignored.
// A '#' that appears after the '=' sign is part of the value, not a comment.
// Variable substitution (${env:VAR}) is not supported; use args.env in the launch
// configuration for dynamic values.
function parseEnvFileLine(raw: string): { key: string; value: string } | null {
    const line = raw.trim();
    if (!line || line.startsWith("#")) {
        return null;
    }

    const ix = line.indexOf("=");
    if (ix <= 0) {
        return null;
    }

    const key = line.substring(0, ix).trim();
    if (!key) {
        return null;
    }

    let value = line.substring(ix + 1).trim();

    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
        value = value.slice(1, -1).replace(/\\([\s\S])/g, (_, ch) => {
            switch (ch) {
                case "\\":
                    return "\\";
                case '"':
                    return '"';
                case "n":
                    return "\n";
                case "r":
                    return "\r";
                case "t":
                    return "\t";
                default:
                    return ch;
            }
        });
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
        value = value.slice(1, -1);
    }

    return { key, value };
}

export function processEnvForConfig(args: ConfigurationArguments, errFn?: (msg: string) => void): { [key: string]: string } {
    const env: { [key: string]: string } = {};
    const envMap: { [key: string]: string } = {};
    const plat = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "osx" : process.platform;
    envMap["platform"] = plat;
    env["platform"] = plat;

    for (const key in process.env) {
        if (Object.prototype.hasOwnProperty.call(process.env, key)) {
            const value = process.env[key];
            if (typeof value === "string") {
                envMap[key] = value;
            }
        }
    }
    if (args.env) {
        for (const key in args.env) {
            if (Object.prototype.hasOwnProperty.call(args.env, key)) {
                env[key] = args.env[key];
            }
        }
    }
    if (args.envFile) {
        try {
            const contents = fs.readFileSync(args.envFile, "utf-8");
            for (const raw of contents.split(/\r?\n/)) {
                const parsed = parseEnvFileLine(raw);
                if (parsed) {
                    // As parsed: substitution works on values, so nothing needs escaping for JSON text.
                    env[parsed.key] = parsed.value;
                }
            }
        } catch (e: any) {
            errFn?.(`Could not load environment variables from file: ${e.message}`);
        }
    }

    // Technically, process env vars should not be resolved and taken verbatim but
    // we are gonna resolve all of them anywyay to provide a consistent experience for users
    const resolvedEnv = resolveVarMap(env, "env:", errFn);
    for (const key in env) {
        if (Object.prototype.hasOwnProperty.call(env, key)) {
            // A decoded string from launch.json: backslashes are literal (`C:\\tools`, not a tab).
            env[key] = processVarSubstitution(env[key], resolvedEnv, "env:", errFn, "none", true);
        }
    }

    args.env = env;
    return env;
}

export function substituteProcessEnvVars(config: any, errFn?: (msg: string) => void): any {
    const env: { [key: string]: string } = {}; // Initialize an empty environment map
    Object.entries(process.env).forEach(([key, value]) => {
        if (value !== undefined) {
            env[key] = value;
        }
    });
    config = mapConfigStrings(config, (str) => processVarSubstitution(str, env, "env:", errFn, "none", true));
    return config;
}

export function substituteEnvVarsInConfig(args: any, errFn?: (msg: string) => void): any {
    if (!args || typeof args !== "object") {
        return args;
    }
    if (!args.env && !args.envFile) {
        return args;
    }
    const savedEnvFile = args.envFile; // getEnvFromConfig clears envFile; restore it after the round-trip for debugging/DA visibility
    processEnvForConfig(args, errFn); // resolves args.env (merging envFile entries) and clears args.envFile

    const env = args.env || {};
    const resolvedEnv = resolveVarMap(env, "env:", errFn);
    // In each string value, not in the config's JSON text (envFile is absent here, so it is not
    // touched). The text version applied escape rules to JSON's own escapes: any backslash anywhere in
    // the config -- a regex `\\d+`, a Windows path -- made the result unparsable, and the launch failed.
    const substitutedArgs = mapConfigStrings(args, (str) => processVarSubstitution(str, resolvedEnv, "env:", errFn, "none", true));
    if (savedEnvFile !== undefined) {
        substitutedArgs.envFile = savedEnvFile;
    }
    return substitutedArgs;
}

export function isScalar(value: unknown): boolean {
    const type = typeof value;
    return type === "string" || type === "number" || type === "boolean" || type === "bigint";
}

export function getBuiltinsDict(rootDir?: string): { [key: string]: any } {
    const builtins: { [key: string]: any } = {};
    // Populate built-in variables that can be used in launch.json. Only those that make sense
    // when no VSCode is involved. For example, ${workspaceFolder} is supported but ${file} is not since there is no file context.
    builtins.userHome = (os.homedir() || "").replace(/\\/g, "/");
    builtins.workspaceFolder = (rootDir || process.cwd()).replace(/\\/g, "/");
    builtins.workspaceFolderBasename = path.basename(builtins.workspaceFolder);
    builtins.cwd = (rootDir || process.cwd()).replace(/\\/g, "/");
    builtins.pathSeparator = "/"; // path.sep; We always use '/' as most gnu tools don't work with backslashes even on Windows.
    builtins["/"] = "/"; // Allow using ${/} as a platform-independent path separator in launch.json
    return builtins;
}
