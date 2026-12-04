import * as net from "net";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { GDBDebugSession } from "./gdb-session";
import { GDBServerSession } from "./server-session";
import { canonicalizePath, ConfigurationArguments, TcpPortDef, TcpPortDefMap, processEnvForConfig, HostConfig, needsProxySync, createPortName } from "./servers/common";
import { Stderr, Stdout } from "./gdb-mi/mi-types";
import { DefaultPortBase } from "@mcu-debug/shared";
import { ControlMessage } from "@mcu-debug/shared/proxy-protocol/ControlMessage";
import { PROXY_KEEPALIVE_MS } from "../common/utils";
import { PortReserved } from "@mcu-debug/shared/proxy-protocol/PortReserved";
import { RttStartConfig } from "@mcu-debug/shared/proxy-protocol/RttStartConfig";
import { RttChannelStream } from "@mcu-debug/shared/proxy-protocol/RttChannelStream";
import { PortSet } from "@mcu-debug/shared/proxy-protocol/PortSet";
import { PortAllocatorSpec } from "@mcu-debug/shared/proxy-protocol/PortAllocatorSpec";
import { EventEmitter } from "stream";
import * as crypto from "crypto";
import { glob, GlobOptions } from "glob";
import { isUnsafeRelativeSyncPath, resolveSyncRelativePathForFile } from "./sync-files-utils";
import { gitCommitHash, pkgJsonVersion } from "../commit-hash";
import { agentIdentityLine } from "./session-identity";

type StreamStatus = "starting" | "connected" | "ready" | "timedOut" | "closed";

const traceTraffic = false;

export class PortReservedInfo {
    constructor(
        public port: number,
        public stream_id: number,
        public stream_id_str: string,
        public status: StreamStatus = "starting",
    ) {}
}

// How long to wait for the proxy to acknowledge `endSession`, instead of the 20-second
// general request timeout. The wait is worth making at all -- the proxy kills *and reaps*
// the gdb-server before it answers, so the response is proof the probe has been released --
// but 20 seconds is the wrong order of magnitude for a local socket, and it is spent at the
// exact moment VS Code is deciding whether to kill us for taking too long to disconnect.
const END_SESSION_TIMEOUT_MS = 2000;

export class ProxyClient extends EventEmitter {
    private endingSession: boolean = false;
    private pendingPromises: Map<number, { resolve: (value: any) => void; reject: (reason?: any) => void }> = new Map();
    private timeout = 20 * 1000; // 20 seconds
    private nextSeq: number = 1;
    private args: ConfigurationArguments;
    private socket: net.Socket | null = null;
    private clientStreams: Map<number, RemoteServer> = new Map();
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private cwd: string = process.cwd();
    private securityFile: string | null = null;
    constructor(
        public session: GDBDebugSession,
        public serverSession: GDBServerSession,
    ) {
        super();
        this.args = session.args;
    }

    public logDebug(message: string) {
        if (this.session.args.debugFlags.anyFlags) {
            this.session.handleMsg(Stdout, `[proxy-client] ${message}`);
        }
    }

    public logInfo(message: string) {
        this.session.handleMsg(Stdout, `[proxy-client] ${message}`);
    }

    public logError(message: string) {
        this.session.handleMsg(Stderr, `[proxy-client] ${message}`);
    }

    async start(): Promise<boolean> {
        this.args = this.session.args;
        if (!this.args.hostConfig || typeof this.args.hostConfig !== "object") {
            return false;
        }
        const networkMode = this.args.hostConfig.pvtNetworkMode || this.args.hostConfig.type;
        const remoteHost = this.args.hostConfig.pvtProxyHost || "127.0.0.1";
        const remotePort = this.args.hostConfig.pvtProxyPort;
        // Resolved value first — see the note in serial-manager.ts's connect().
        const token = this.args.hostConfig.pvtProxyToken;
        if (!remotePort) {
            this.logError(`Bug? Proxy port is not specified in hostConfig.pvtProxyPort`);
            return false;
        }
        if (!token) {
            this.logError(`Bug? Proxy token is not specified in hostConfig.pvtProxyToken`);
            return false;
        }
        this.logDebug(`Starting proxy client with network mode: ${networkMode}, remote host: ${remoteHost}, remote port: ${remotePort}, token: ${token}`);
        try {
            if (!(await this.connectToProxy(remoteHost, remotePort))) {
                this.logError(`Failed to connect to proxy on ${remoteHost}:${remotePort} (network mode: ${networkMode}). Please ensure the proxy is running.`);
                return false;
            }
        } catch (err) {
            this.logError(`Failed to connect to proxy (network mode: ${networkMode}). Please ensure the proxy is running and accessible. ${err}`);
            return false;
        }
        try {
            let cwd = canonicalizePath(this.args.cwd || process.cwd());
            let cdir = crypto.createHash("sha256").update(cwd).digest("hex");
            cdir = cdir.length > 16 ? cdir.substring(0, 16) : cdir;
            let sdir = crypto.createHash("sha256").update(this.args.name).digest("hex");
            sdir = sdir.length > 16 ? sdir.substring(0, 16) : sdir;
            const cmd: ControlMessage = {
                seq: this.nextSeq++,
                method: "initialize",
                params: {
                    token: token,
                    version: pkgJsonVersion,
                    workspace_uid: cdir,
                    session_uid: sdir,
                    // Mapped across rather than forwarding debugFlags wholesale: the Agent acts on
                    // these two and nothing else in that object. This is where a session's switches
                    // have to arrive -- the Agent is shared, so its command line cannot speak for
                    // one session without speaking for all of them.
                    debug_flags: {
                        rsp_trace: this.args.debugFlags?.rspTrace ?? null,
                        rsp_mux: this.args.debugFlags?.rspMux ?? null,
                        rsp_tier: this.args.debugFlags?.rspTier ?? null,
                    },
                    // The Agent is handed a path to an executable, not a kind, so it cannot work
                    // this out for itself -- and what its own features may do while the target runs
                    // depends on the kind (gdb-rsp.md §7).
                    server_type: this.args.servertype ?? null,
                },
            };
            const reply = await this.sendControlCommand(cmd);
            // Said out loud, not merely logged: this is the identity of the process on the other end
            // of the connection this session will use, which is stronger evidence than the discovery
            // anchor -- that describes whichever daemon last wrote the file. A matching version with
            // a differing build is the signature of a singleton that never exited to pick up a
            // rebuild, and no version check can see it.
            const agent = (reply as { initialize?: { version?: string; build?: string; pid?: number } } | undefined)?.initialize;
            if (agent?.version) {
                this.session.handleMsg(
                    Stdout,
                    agentIdentityLine({
                        version: agent.version,
                        build: agent.build ?? "",
                        pid: agent.pid ?? 0,
                        ourVersion: pkgJsonVersion,
                        ourBuild: gitCommitHash,
                    }) + "\n",
                );
            }
            this.logDebug(`Proxy session initialized`);
            this.cwd = cwd;
            return true;
        } catch (err) {
            this.logError(`Failed to initialize proxy session: ${err}`);
            return false;
        }
    }

    /**
     * Sync files listed in hostConfig.syncFiles.
     *
     * Each entry has the shape:
     *   { local: string, remote?: string }
     *
     * local:
     * - A glob pattern (resolved from launch/attach configuration "cwd"), or
     * - A direct file path (absolute or relative).
     *
     * remote:
     * - Optional destination path on the remote side.
     * - Always interpreted relative to the proxy session root directory on the server.
     * - Must be a safe relative path (no absolute paths, no ".." traversal).
     *
     * Destination behavior:
     * - If a matched local file is inside this.cwd:
     *   - Preserve its path relative to this.cwd.
     *   - If remote is provided, prepend remote as a base directory.
     * - If a matched local file is outside this.cwd:
     *   - If remote is provided and only one file is matched, remote is treated as the exact destination file path.
     *   - If remote is provided and multiple files are matched, remote is treated as a directory and each basename is appended.
     *   - If remote is omitted, fall back to the local basename at session root.
     *
     * Notes:
     * - Paths sent to the server always use forward slashes for cross-platform consistency.
     * - The server creates parent directories under the session root as needed.
     * - There are limits on the number (20) and size (100 KB) of files that can be synced to prevent abuse and performance issues.
     */
    private async syncFiles() {
        const cwd = this.cwd;
        const isHostConfigObject = typeof this.session.args.hostConfig === "object" && this.session.args.hostConfig !== null;
        const hostConfig = isHostConfigObject ? (this.session.args.hostConfig as HostConfig) : null;
        if (!needsProxySync(hostConfig)) {
            return;
        }
        const syncFiles = (hostConfig && hostConfig?.syncFiles) || [];
        let counter = 0;
        const maxFiles = 20; // Limit the number of files to sync to prevent abuse and performance issues
        let hitMaxFiles = false;
        let hadSyncFailures = false;
        const maxFileSize = 10 * 1024 * 1024; // 10 MB limit for syncing files, we don't want to accidentally try to sync huge files
        for (const file of syncFiles) {
            if (hitMaxFiles) {
                break;
            }
            const localPattern = file.local;
            if (!localPattern) {
                continue;
            }
            const remotePath = file.remote ? canonicalizePath(file.remote, false) : "";
            if (remotePath && (path.isAbsolute(remotePath) || isUnsafeRelativeSyncPath(remotePath))) {
                this.logError(`Security violation: Remote path for syncing files must be a relative path. Skipping sync for pattern ${localPattern} with remote path ${remotePath}`);
                hadSyncFailures = true;
                continue;
            }
            try {
                const directPath = path.isAbsolute(localPattern) ? localPattern : path.resolve(cwd, localPattern);
                const files = fs.existsSync(directPath) ? [directPath] : await this.findFiles(cwd, localPattern);
                const remoteMustBeDir = files.length > 1;
                for (const f of files) {
                    if (counter >= maxFiles) {
                        this.logError(`Reached maximum number of files to sync (${maxFiles}). Skipping remaining files.`);
                        hadSyncFailures = true;
                        hitMaxFiles = true;
                        break;
                    }
                    counter++;
                    try {
                        const localFilePath = path.isAbsolute(f) ? f : path.resolve(cwd, f);
                        const stats = fs.statSync(localFilePath);
                        if (stats.isDirectory()) {
                            this.logError(`Path ${f} is a directory, skipping. Syncing directories is not supported yet`);
                            hadSyncFailures = true;
                            continue;
                        }
                        if (stats.size > maxFileSize) {
                            // 10 MB limit for syncing files, we don't want to accidentally try to sync huge files
                            this.logError(`File ${f} is too large to sync (${stats.size} bytes), skipping`);
                            hadSyncFailures = true;
                            continue;
                        }
                        const content = Buffer.from(fs.readFileSync(localFilePath)).toJSON().data as Array<number>;

                        const rPath = resolveSyncRelativePathForFile(cwd, localFilePath, remotePath || "", remoteMustBeDir);
                        if (!rPath) {
                            this.logError(`Security violation or potential bug: Destination path for syncing files must be a relative path. Skipping sync for file ${f}`);
                            hadSyncFailures = true;
                            continue;
                        }
                        const cmd: ControlMessage = {
                            seq: this.nextSeq++,
                            method: "syncFile",
                            params: {
                                relative_path: rPath,
                                content: content,
                            },
                        };
                        this.logDebug(`Syncing file ${f} to remote path ${rPath} with size ${content.length} bytes`);
                        await this.sendControlCommand(cmd).catch((err) => {
                            hadSyncFailures = true;
                            this.logError(`Failed to sync file ${f} to ${remotePath}: ${err}`);
                        });
                    } catch (err) {
                        hadSyncFailures = true;
                        this.logError(`Failed to read file for syncing: ${f}, error: ${err}`);
                    }
                }
            } catch (err) {
                hadSyncFailures = true;
                this.logError(`Failed to find files for syncing with pattern ${localPattern}: ${err}`);
            }
        }

        if (hadSyncFailures) {
            throw new Error("hostConfig.syncFiles failed");
        }
    }

    private async findFiles(cwd: string, globPattern: string): Promise<string[]> {
        try {
            const options: GlobOptions = {
                cwd: cwd,
                nodir: true,
                absolute: false,
                follow: false,
            };
            const files = (await glob(globPattern, options)) as string[];
            return files;
        } catch (error) {
            this.logError(`Failed to find files with pattern ${globPattern} in ${cwd}: ${error}`);
            return [];
        }
    }

    /**
     * Send a control command and wait for the proxy's response.
     *
     * The timeout lives here rather than in a wrapper at the call site, so that it can name the
     * command that hung and -- more importantly -- drop the entry from `pendingPromises`. An outer
     * timeout racing this promise abandons that entry permanently.
     *
     * @param useTimeout milliseconds to wait. <= 0 waits indefinitely, until a response or until
     * the socket closes.
     */
    private sendControlCommand(cmd: ControlMessage, useTimeout: number = this.timeout): Promise<any> {
        if (!this.socket) {
            this.logError("Proxy socket is not connected");
            return Promise.reject(new Error(`Proxy socket is not connected ('${cmd.method}' seq ${cmd.seq})`));
        }

        return new Promise((resolve, reject) => {
            let timer: NodeJS.Timeout | undefined;
            // Log the send, and report the round trip on settle. Without the send time
            // a response log tells you when the answer arrived but not how long it took,
            // and the two sides' clocks cannot be assumed to agree.
            const sentAt = Date.now();
            this.logDebug(`Sending request: seq ${cmd.seq} '${cmd.method}'\n`);
            // Every exit goes through here, so the map entry and the timer are released exactly
            // once regardless of who wins -- response, timeout, or the socket closing.
            //
            // This is also the single place a request's outcome is logged. The response
            // handler used to log its own line, which meant every request produced two
            // entries saying the same thing -- and that line could not see a timeout or a
            // dropped socket, because neither goes through it.
            const settle = (ok: boolean, done: (arg?: any) => void, arg?: any) => {
                if (timer) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                this.pendingPromises.delete(cmd.seq);
                const outcome = ok ? "ok" : `error: ${arg?.message ?? arg}`;
                this.logDebug(`Settled request: seq ${cmd.seq} '${cmd.method}' ${outcome} after ${Date.now() - sentAt}ms\n`);
                done(arg);
            };

            this.pendingPromises.set(cmd.seq, {
                resolve: (value: any) => settle(true, resolve, value),
                reject: (reason: any) => settle(false, reject, reason),
            });

            if (useTimeout > 0) {
                timer = setTimeout(() => {
                    // Only a genuine timeout is reported as one. Errors returned by the proxy are
                    // surfaced with the proxy's own message by the response handler.
                    const msg = `Proxy command '${cmd.method}' (seq ${cmd.seq}) timed out after ${useTimeout}ms`;
                    this.logError(msg);
                    settle(false, reject, new Error(msg));
                }, useTimeout);
                timer.unref();
            }

            try {
                this.sendCommandBytes(0, Buffer.from(JSON.stringify(cmd), "utf-8"));
            } catch (e) {
                settle(false, reject, e);
            }
        });
    }

    /**
     * Fail every in-flight control command. Without this a dropped socket left its callers
     * waiting on promises that could never settle -- the response was never coming, and nothing
     * else touched the map.
     */
    private failPendingCommands(err: Error) {
        const pending = [...this.pendingPromises.values()];
        this.pendingPromises.clear();
        for (const { reject } of pending) {
            reject(err);
        }
    }

    public sendCommandBytes(stream_id: number, data: Buffer) {
        if (!this.socket) {
            this.logError("Proxy socket is not connected");
            return;
        }
        const header = Buffer.alloc(5);
        header.writeUInt8(stream_id, 0);
        header.writeUInt32LE(data.length, 1);
        this.socket.write(Buffer.concat([header, data]));
    }

    async stop(): Promise<void> {
        this.endingSession = true;
        this.stopHeartbeat();
        if (this.socket) {
            // Only send endSession if the socket is still connected — mirrors the non-proxy
            // pattern of checking exitCode before killing the local gdb-server process.
            // If the socket is already gone, the remote gdb-server has already exited.
            const cmd: ControlMessage = {
                seq: this.nextSeq++,
                method: "endSession",
            };
            try {
                await this.sendControlCommand(cmd, END_SESSION_TIMEOUT_MS);
            } catch (err) {
                // Not fatal: the socket teardown below is what actually matters, and the
                // proxy reaps the gdb-server on losing the connection as well as on request.
                this.logError(`Failed to end proxy session: ${err}`);
            }
            // Half-close our write side, then wait for the Rust proxy to close the
            // connection from its side. The Rust proxy kills the gdb-server process
            // asynchronously after sending the endSession response; if we immediately
            // tear down the forwarding streams, the sudden stream closures race with
            // (and can preempt) that kill. Waiting for the socket close event ensures
            // the Rust side has finished cleanup before we destroy local streams.
            // A 2-second fallback covers the case where Rust never closes the socket.
            if (this.socket) {
                const sock = this.socket;
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(() => {
                        sock.destroy();
                        resolve();
                    }, 2000);
                    sock.once("close", () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    sock.end();
                });
            }
        }
        this.socket = null;
        for (const [stream_id, stream] of this.clientStreams) {
            stream.close();
        }
        this.clientStreams.clear();
    }

    private connectToProxy(host: string, port: number): Promise<boolean> {
        return new Promise((resolve) => {
            this.logDebug(`Attempting to connect to proxy on ${host}:${port}...`);
            const socket = new net.Socket();
            // host is not always loopback -- WSL, Docker and SSH probe hosts make this a real
            // network link, where Nagle plus the peer's delayed ACK stalls small writes.
            socket.setNoDelay(true);
            socket.setKeepAlive(true, PROXY_KEEPALIVE_MS);
            socket.once("connect", () => {
                this.logInfo(`Successfully connected to proxy on ${host}:${port}`);
                this.socket = socket;
                resolve(true);
            });
            socket.once("error", (e) => {
                this.logError(`Error connecting to proxy on ${host}:${port} - ${e.message}`);
                socket.destroy();
                resolve(false);
            });
            socket.connect(port, host);
            socket.on("data", (data: Buffer) => {
                this.handleProxyData(data);
            });
            socket.on("close", () => {
                this.logDebug("Proxy connection closed");
                this.stopHeartbeat();
                this.socket = null;
                this.failPendingCommands(new Error("Proxy connection closed"));
            });
        });
    }

    private streamStrToPortInfo: Map<string, PortReservedInfo> = new Map();
    private streamIdToPortInfo: Map<number, PortReservedInfo> = new Map();
    /**
     * Streams the **Agent itself** produces, rather than ones that carry a gdb-server connection.
     *
     * RTT is the first: its channels have no server port and no socket on either side, so there is
     * nothing for a `RemoteServer` to manage -- the bytes go straight to whoever registered here.
     * Consulted before `clientStreams` for the same reason the Agent consults `rtt_streams` before
     * `streams`. PC sampling and a trace drain will want the same hook.
     */
    private rawStreams: Map<number, (data: Buffer) => void> = new Map();
    /**
     * Raw streams we have closed ourselves, so their last few frames are expected rather than a
     * fault.
     *
     * Closing one is a request to the Agent, and the Agent is several frames ahead of the answer:
     * whatever it had already written to the funnel is in flight and arrives after we have stopped
     * listening. Logging that as "data for unknown stream_id" was accurate and useless -- it fired
     * on every ordinary session teardown. Remembering the id turns a suspicious message into a
     * silent, explainable one. Never cleaned: ids are per session and a handful at most.
     */
    private closedRawStreams: Set<number> = new Set();
    // clientPorts is a map of a port id string to an actual port on the local machine. The proxy will map these
    // to the ports on the remote machine and handle the forwarding
    private clientPorts: TcpPortDefMap = {};
    allocatePorts(ports: TcpPortDefMap): Promise<TcpPortDefMap> {
        return new Promise<TcpPortDefMap>(async (resolve, reject) => {
            this.clientPorts = ports;
            const portList = Object.keys(ports);
            const portSet: PortSet = {
                start_port: DefaultPortBase.proxyRemote, // Only a hint; the proxy allocates on its own machine
                port_ids: portList,
            };
            const portspec: PortAllocatorSpec = {
                all_ports: [portSet],
            };
            const cmd: ControlMessage = {
                seq: this.nextSeq++,
                method: "allocatePorts",
                params: {
                    ports_spec: portspec,
                },
            };
            try {
                const ret = (await this.sendControlCommand(cmd)) as any;
                const ports = ret?.allocatePorts?.ports;
                for (const p of ports || []) {
                    const port = p as PortReserved;
                    const portRef = this.clientPorts[port.stream_id_str];
                    if (portRef) {
                        portRef.remotePort = port.port;
                    }
                    const portInfo = new PortReservedInfo(port.port, port.stream_id, port.stream_id_str, "starting");
                    this.streamStrToPortInfo.set(port.stream_id_str, portInfo);
                    this.streamIdToPortInfo.set(port.stream_id, portInfo);
                }
                resolve(this.clientPorts);
            } catch (err) {
                this.logError(`Failed to allocate ports: ${err}`);
                reject(err);
            }
        });
    }

    /**
     * Launch the gdb-server on the proxy.
     *
     * Deliberately takes no cwd. The server's working directory is always the
     * session directory, which the proxy established at `initialize` and which is
     * where `syncFiles` puts everything — so workspace-relative paths from
     * launch.json resolve on the far side without rewriting. Letting a caller
     * override it would break that, and the file sync along with it.
     *
     * A server with its own launch-directory requirement (ST-LINK_gdbserver has
     * historically needed to run from its install dir so its libraries resolve) is a
     * *different* concept and needs its own field — reusing this one would give the
     * same name two meanings depending on server type.
     *
     * Output regexes are not sent either: the adapter matches them against the
     * forwarded streams itself, in one place (see `server-session.ts`'s `matchRegex`).
     */
    async launchServer(executable: string, args: string[]): Promise<void> {
        // No application-level heartbeat; TCP keepalive (set on the socket in connectToProxy)
        // covers this instead, with empty segments that cost a long-running session nothing in
        // the log.
        //
        // Unlike the serial manager, this connection cannot be rebuilt: a debug session holds a
        // dozen streams whose ids would all have to be restored, and by the time the socket is
        // gone the far end has usually killed the gdb-server anyway. So keepalive is here to
        // *prevent* the loss -- keeping a NAT/tunnel mapping warm across a quiet session --
        // rather than to detect it. Detection buys only an earlier, cleaner failure, which is
        // also why a heartbeat would add little: knowing sooner does not make the session
        // recoverable, and pending commands already fail on close.
        //
        // Opt-in reconnect was considered and deferred, with the conditions it would have to
        // meet: docs-internal/Proxy-Connection-Loss.md.
        await this.syncFiles();
        const isLocal = typeof this.args.hostConfig === "object" && this.args.hostConfig?.type === "local";
        if (isLocal) {
            const rand = Math.random().toString(36).substring(2, 15);
            const fName = path.join(os.tmpdir(), `mcu-debug-${rand}`).replace(/\\/g, "/");
            fs.writeFileSync(fName, "");
            this.securityFile = fName;
        }

        const params = {
            server_path: executable,
            server_args: args,
            server_env: processEnvForConfig(this.session.args),
            server_cwd: isLocal ? this.args.cwd : null,
            security_file: isLocal ? this.securityFile : null,
        };
        const cmd: ControlMessage = {
            seq: this.nextSeq++,
            method: "startGdbServer",
            params: params,
        };
        return this.sendControlCommand(cmd);
    }

    private cleanupSecurityFile() {
        if (this.securityFile) {
            try {
                fs.unlinkSync(this.securityFile);
            } catch {
                // Ignore errors
            }
            this.securityFile = null;
        }
    }

    private msgBuffer: Buffer = Buffer.alloc(0);
    private proxyBufferBusy: boolean = false;
    private async handleProxyData(data: Buffer) {
        this.msgBuffer = Buffer.concat([this.msgBuffer, data]);
        if (this.proxyBufferBusy) {
            return;
        }
        this.proxyBufferBusy = true;
        while (this.msgBuffer.length >= 5) {
            const stream_id = this.msgBuffer.readUInt8(0);
            const length = this.msgBuffer.readUInt32LE(1);
            if (this.msgBuffer.length < 5 + length) {
                // Wait for the full message to arrive
                break;
            }
            const payload = this.msgBuffer.subarray(5, 5 + length);
            await this.msgPromise;
            this.handleProxyMessage(stream_id, payload);
            this.msgBuffer = this.msgBuffer.subarray(5 + length);
        }
        this.proxyBufferBusy = false;
    }

    private msgPromise = Promise.resolve();
    private handleProxyMessage(stream_id: number, payload: Buffer) {
        this.msgPromise = new Promise((resolve) => {
            this.handleProxyMessageInternal(stream_id, payload);
            resolve();
        });
    }

    private handleProxyMessageInternal(stream_id: number, payload: Buffer) {
        try {
            if (stream_id !== 0) {
                if (stream_id <= 2) {
                    this.serverSession.writeToConsole(payload);
                    return;
                }
                const raw = this.rawStreams.get(stream_id);
                let stream = this.clientStreams.get(stream_id);
                if (raw) {
                    raw(payload);
                } else if (stream) {
                    stream.dataFromServer(payload, stream_id);
                } else if (this.closedRawStreams.has(stream_id)) {
                    // In flight when we stopped listening. Expected, so not an error.
                    this.logDebug(`Dropped ${payload.length} late bytes for closed stream ${stream_id}`);
                } else {
                    this.logError(`Received data for unknown stream_id ${stream_id}`);
                }
                return;
            }
            const msg = JSON.parse(payload.toString("utf-8"));
            if (msg.event) {
                switch (msg.event) {
                    case "gdbServerLaunched":
                        this.handleGdbServerLaunched(msg.params.pid, msg.params.port);
                        this.cleanupSecurityFile();
                        break;
                    case "gdbServerExited":
                        this.handleGdbServerExited(msg.params.pid, msg.params.exit_code);
                        this.cleanupSecurityFile();
                        break;
                    case "streamReady":
                        this.handleStreamReady(msg.params.stream_id, msg.params.port);
                        break;
                    case "streamClosed":
                        this.handleStreamClosed(msg.params.stream_id);
                        this.cleanupSecurityFile();
                        break;
                    case "rttReady":
                        // The `startRtt` response only meant a search had begun -- how long it takes
                        // belongs to the firmware, which may not initialise RTT until well after the
                        // session starts. This is the moment data begins to flow.
                        this.emit("rttReady", msg.params);
                        break;
                    case "rttStats":
                        // Forwarded rather than logged here: only the RTT bridge knows which session
                        // console these belong to, and unlike the Agent's stderr these must reach the
                        // user without a debug flag being on -- measuring throughput is the feature.
                        this.emit("rttStats", msg.params);
                        break;
                    case "rttStopped":
                        this.emit("rttStopped", msg.params);
                        break;
                    default:
                        this.logError(`Received unknown proxy event: ${msg.event}`);
                }
                // This is an event message from the proxy, handle it accordingly
            } else if (msg.seq && this.pendingPromises.has(msg.seq)) {
                const { resolve, reject } = this.pendingPromises.get(msg.seq)!;
                this.pendingPromises.delete(msg.seq);
                // Outcome is logged once, by settle() in sendControlCommand -- it sees this
                // path plus timeouts and dropped sockets, which never reach here.
                if (msg.success) {
                    resolve(msg.data);
                } else {
                    reject(new Error(msg.message || "Unknown error from proxy"));
                }
            } else {
                this.logError(`Received response with unknown seq: ${msg.seq}`);
            }
        } catch (err) {
            this.logError(`Failed to parse proxy message: ${err}`);
        }
    }

    private handleGdbServerLaunched(pid: any, port: any) {
        this.emit("gdbServerLaunched", { pid, port });
    }

    private handleGdbServerExited(pid: any, exit_code: any) {
        // Let any streams drain before we emit the serverExited event, so that the streams can be closed gracefully
        setTimeout(() => {
            this.emit("serverExited", exit_code);
        }, 100);
    }

    private startHeartbeat() {
        if (this.heartbeatTimer) {
            return;
        }
        this.heartbeatTimer = setInterval(() => {
            const cmd: ControlMessage = {
                seq: this.nextSeq++,
                method: "heartbeat",
            };
            this.sendControlCommand(cmd).catch((err) => {
                this.logError(`Heartbeat failed: ${err}`);
            });
        }, 30_000);
    }

    private stopHeartbeat() {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
    }

    // Called once per stream, from "streamReady" -- the proxy's only readiness event. A
    // second call for the same stream would build a second RemoteServer, overwrite the
    // first in clientStreams and then bind a second listener to a local port already in
    // use; net.Server has no error handler here, so that EADDRINUSE would be thrown
    // rather than reported.
    private async handleStreamReady(stream_id: any, port: any) {
        const portReserved = this.streamIdToPortInfo.get(stream_id);
        if (!portReserved) {
            this.logError(`Received streamReady event for unknown stream_id ${stream_id}`);
            return;
        }
        const portDef = this.clientPorts[portReserved.stream_id_str];
        if (!portDef) {
            this.logError(`No local port mapping found for stream ${portReserved.stream_id_str}`);
            return;
        }
        const stream_name = portReserved.stream_id_str;
        try {
            portReserved.status = "ready";
            const remoteStream = new RemoteServer(this, portDef, portReserved);
            // Registered *before* awaiting the bind. `initialize()` now resolves only once the
            // listener is up, and binding emits "streamStarted" -- which unblocks the launch sequence
            // and can lead to startStream() looking this stream_id up. Registering first keeps that
            // lookup valid; it used to be in order only because initialize() returned early.
            this.clientStreams.set(stream_id, remoteStream);
            await remoteStream.initialize();
        } catch (err) {
            this.clientStreams.delete(stream_id);
            this.logError(`Failed to create remote stream for stream_id ${stream_id}, stream_name ${stream_name}: ${err}`);
        }
    }

    // Have a map by request id for stream duplication requests as these are dynamically created
    private pendingStreamStarts: Map<number, PortReservedInfo> = new Map();
    public async startStream(stream_id: number, method: "startStream" | "duplicateStream", streamObj: RemoteStream): Promise<number> {
        const isDuplicate = method === "duplicateStream";
        const remoteServer = this.clientStreams.get(stream_id);
        let portReserved = this.streamIdToPortInfo.get(stream_id);
        if (!portReserved || !remoteServer) {
            throw new Error(`Attempted to open/duplicate unknown stream_id ${stream_id}`);
        }
        const curSeq = this.nextSeq++;
        if (isDuplicate) {
            portReserved = new PortReservedInfo(portReserved.port, -1, portReserved.stream_id_str, "starting");
            this.pendingStreamStarts.set(curSeq, portReserved);
        }
        const stream_name = portReserved.stream_id_str;
        this.logDebug(`${isDuplicate ? "Duplicating" : "Starting"} stream ${stream_name} (stream_id ${stream_id})`);
        const startStreamCmd: ControlMessage = {
            seq: curSeq,
            method: method,
            params: {
                stream_id: stream_id,
            },
        };
        if (isDuplicate) {
            this.pendingStreamStarts.set(curSeq, portReserved);
        }
        try {
            const ret = await this.sendControlCommand(startStreamCmd);
            if (!ret || !ret.streamStatus || ret.streamStatus.status !== "Connected") {
                throw new Error(`Failed to start stream for stream_id ${stream_id}, stream_name ${stream_name}`);
            }
            if (isDuplicate) {
                this.pendingStreamStarts.delete(curSeq);
                portReserved.stream_id = ret.streamStatus.stream_id; // This is the new stream id for the duplicated stream
                this.streamIdToPortInfo.set(portReserved.stream_id, portReserved);
                this.clientStreams.set(portReserved.stream_id, remoteServer!);
                this.logDebug(`Duplicate stream_id ${stream_id} command succeeded for stream ${stream_name} (stream_id ${portReserved.stream_id})`);
            }
            streamObj.setStreamId(portReserved.stream_id);
            portReserved.status = "connected";
            return portReserved.stream_id;
        } catch (err) {
            if (isDuplicate) {
                this.pendingStreamStarts.delete(curSeq);
            }
            this.logError(`Failed to ${isDuplicate ? "duplicate" : "start"} stream for stream_id ${stream_id}, stream_name ${stream_name}: ${err}`);
            throw err;
        }
    }

    /**
     * The Agent told us a stream's connection to the gdb-server has gone.
     *
     * Only that one consumer is closed. It used to call `RemoteServer.close()`, which destroys every
     * socket on the listener and unbinds the local port -- so a duplicate going away (the live-watch
     * GDB stopping) tore down the primary GDB with it. The listener belongs to the original stream,
     * not to whichever id happens to be closing.
     */
    private handleStreamClosed(stream_id: any) {
        const server = this.clientStreams.get(stream_id);
        if (!server) {
            return;
        }
        this.logDebug(`Closing stream ${stream_id}`);
        this.clientStreams.delete(stream_id);
        if (stream_id === server.pInfo.stream_id) {
            // The original: its port reservation is the listener's, so the listener goes too --
            // and with it every duplicate on that listener. The Agent knows about *this* id
            // because it just told us; the duplicates are news to it, so they have to be
            // reported or their connections to the gdb-server leak.
            server.close(true);
        } else {
            // A duplicate: close just its consumer and leave the listener serving the others.
            server.closeStream(stream_id);
            this.streamIdToPortInfo.delete(stream_id);
        }
    }

    /** Receive the bytes of an Agent-produced stream. See `rawStreams`. */
    public registerRawStream(stream_id: number, onData: (data: Buffer) => void): void {
        this.rawStreams.set(stream_id, onData);
    }

    public unregisterRawStream(stream_id: number): void {
        this.rawStreams.delete(stream_id);
        this.closedRawStreams.add(stream_id);
    }

    /** Send bytes back on an Agent-produced stream -- RTT terminal input, for instance. */
    public sendRawStream(stream_id: number, data: Buffer): void {
        this.sendCommandBytes(stream_id, data);
    }

    /**
     * The stream id of this session's controller gdb connection.
     *
     * Needed by `startRtt`, which names it rather than an RTT stream: it is whose multiplexer the
     * Agent's RTT engine reads target memory through. Found by name, because that is what the Agent
     * classifies streams by.
     *
     * **It is `targetProcessor`'s port, not core 0's.** This used to look for `"gdbPort"`
     * unconditionally, with a comment asserting core 0 "is the only core RTT applies to" -- true for
     * a single-core target and wrong for every other one. On a 2-core PSoC6 with
     * `targetProcessor: 1`, GDB connects to `gdbPort1` and that is the stream the mux owns; `gdbPort`
     * is allocated, never connected, and therefore has no multiplexer. `startRtt` named it anyway and
     * the session failed with "stream 3 has no RSP multiplexer; Agent-side RTT needs
     * debugFlags.rspMux" -- a flag that could not have helped, because the mux was present on a
     * different stream.
     *
     * To be clear about *why* `targetProcessor`, because it is not an RTT question at all: RTT may
     * well be running on a core nobody is debugging, and that is fine -- every core reaches the
     * control block through the same memory interface, so any mux can read it. What is not
     * interchangeable is the stream: only the one GDB connected to has a socket, and only a socket
     * can have a multiplexer. `targetProcessor` names that stream, and that is the whole reason.
     */
    public controllerGdbStreamId(): number | undefined {
        const wanted = createPortName(this.args.targetProcessor ?? 0);
        for (const [stream_id, pInfo] of this.streamIdToPortInfo) {
            if (pInfo.stream_id_str === wanted) {
                return stream_id;
            }
        }
        return undefined;
    }

    /**
     * Ask the Agent to run RTT on the controller connection's multiplexer.
     *
     * Returns one stream id per up channel. Those are ordinary funnel streams, so their data
     * arrives through `registerRawStream` and needs no new transport.
     */
    public async startRtt(config: RttStartConfig): Promise<RttChannelStream[]> {
        const stream_id = this.controllerGdbStreamId();
        if (stream_id === undefined) {
            throw new Error("no controller gdb stream is registered with the proxy; cannot start Agent-side RTT");
        }
        const ret = await this.sendControlCommand({
            seq: this.nextSeq++,
            method: "startRtt",
            params: { stream_id, config },
        });
        const channels = (ret as any)?.startRtt?.channels;
        if (!Array.isArray(channels) || channels.length === 0) {
            throw new Error("the Agent started RTT but named no channel streams");
        }
        return channels as RttChannelStream[];
    }

    public async stopRtt(): Promise<void> {
        if (this.endingSession || !this.socket) {
            return; // Session teardown releases it anyway.
        }
        try {
            await this.sendControlCommand({ seq: this.nextSeq++, method: "stopRtt" });
        } catch (err) {
            this.logError(`Failed to stop Agent-side RTT: ${err}`);
        }
    }

    /**
     * Tell the Agent that a local consumer has gone, so it can release its connection to the
     * gdb-server.
     *
     * The Agent cannot see this for itself: the consumer's socket terminates here, and the funnel
     * carries no signal for it. Without this the Agent kept feeding a stream nobody would read, and a
     * duplicated gdb stream held a `-gdb-max-connections` slot for the rest of the session.
     *
     * Best effort by design. It is called while tearing something down, so a failure is logged and
     * dropped rather than propagated into a path that has nowhere to report it.
     */
    public async closeStream(stream_id: number): Promise<void> {
        if (this.endingSession || !this.socket) {
            return; // Session teardown releases everything anyway.
        }
        try {
            await this.sendControlCommand({ seq: this.nextSeq++, method: "closeStream", params: { stream_id } });
            this.logDebug(`Agent released stream ${stream_id}`);
            // Prune our own routing rather than waiting for the Agent's StreamClosed echo. The echo
            // normally does arrive -- shutting the connection down makes that stream's forwarder
            // report EOF -- but not if the Agent had nothing left to shut down, and the entry would
            // then linger. Only for a duplicate: the original's listener belongs to the session and
            // its teardown releases it.
            const server = this.clientStreams.get(stream_id);
            if (server && stream_id !== server.pInfo.stream_id) {
                this.clientStreams.delete(stream_id);
                this.streamIdToPortInfo.delete(stream_id);
            }
        } catch (err) {
            this.logError(`Failed to release stream ${stream_id} on the agent: ${err}`);
        }
    }
}

export class RemoteServer {
    private endingSession: boolean = false;
    private server: net.Server | null = null;
    /** Settles the promise `initialize()` returns, from the listener's `listening`/`error` events. */
    private settleListen: (e: Error | null) => void = () => undefined;
    private sockets: Array<RemoteStream> = [];
    private socketsByStreamId: Map<number, RemoteStream> = new Map();
    constructor(
        private proxyManager: ProxyClient,
        public portDef: TcpPortDef,
        public pInfo: PortReservedInfo,
    ) {}

    /**
     * Bind the local listener that a consumer (GDB, an SWO viewer, ...) connects to.
     *
     * Resolves once the port is actually bound, and rejects if it cannot be. It used to resolve as
     * soon as `listen()` returned, so a bind failure was unobservable to the caller -- and with no
     * `error` handler on the server, `EADDRINUSE` was *thrown* rather than reported, ending the debug
     * adapter instead of naming the local port that was in use.
     */
    public async initialize(): Promise<void> {
        // Created before the listener, settled by whichever of listening/error arrives, and awaited
        // at the end of this method -- so callers learn the outcome of the bind rather than only that
        // `listen()` was called.
        const bound = new Promise<void>((resolve, reject) => {
            this.settleListen = (e: Error | null) => {
                this.settleListen = () => undefined; // once only; a listener can error after binding
                if (e) {
                    reject(e);
                } else {
                    resolve();
                }
            };
        });
        const cleanupSocket = (socket: net.Socket) => {
            const gone = this.sockets.find((s) => s.socket === socket);
            this.sockets = this.sockets.filter((s) => s.socket !== socket);
            this.socketsByStreamId.forEach((s, stream_id) => {
                if (s.socket === socket) {
                    this.socketsByStreamId.delete(stream_id);
                }
            });
            // Tell the Agent, so it can release its own connection to the gdb-server. This is the
            // only place that can: the consumer's socket terminates here, and the Agent has no way to
            // observe it. Skipped for a consumer that never got a stream id, and during session
            // teardown, which releases everything anyway.
            //
            // Not reached when we closed the consumer ourselves -- closeStream() and close() both
            // remove it from `sockets` before destroying it, so `gone` is undefined and the Agent is
            // not told about a close it asked for.
            if (gone && gone.stream_id >= 0 && !this.endingSession) {
                void this.proxyManager.closeStream(gone.stream_id);
            }
        };
        this.server = net
            .createServer(async (socket) => {
                socket.setNoDelay(true); // multiplexed serial/RTT/probe traffic: small, interactive writes
                socket.on("close", () => {
                    cleanupSocket(socket);
                });
                socket.on("error", (e) => {
                    cleanupSocket(socket);
                    if (!this.endingSession) {
                        // Reported, never thrown. A throw from inside an event handler is an uncaught
                        // exception that reaches the process-level catchall, and an ECONNRESET from a
                        // GDB that was killed is ordinary -- it must not be able to end the adapter.
                        this.proxyManager.logError(`Error on client socket for ${this.pInfo.stream_id_str}: ${e.message}`);
                    }
                });

                const useStreamId = -1; // If this is the first connection, we can use the actual stream id, otherwise we have to wait for the proxy to assign a new stream id for this connection
                if (this.socketsByStreamId.get(useStreamId)) {
                    // Is it possible that two new clients are connecting at the same time before the proxy has a chance to assign stream ids?
                    // It is unlikely, but we should still handle it. To handle it fully, we would need to buffer data from the server for unique
                    // ids until the proxy assigns a stream id for the new connection. For now, we reject the second connection if it
                    // arrives before the first one is fully established. Data from the socket can be buffered by the RemoteStream object until
                    // the stream id is assigned, so we won't lose any data from the first connection.
                    this.proxyManager.logError(`Internal: received new connection for stream ${this.pInfo.stream_id_str}, but stream_id ${useStreamId} is already in use`);
                    socket.end();
                    return;
                }

                const stream: RemoteStream = new RemoteStream(this.proxyManager, this, useStreamId, socket);
                this.sockets.push(stream);
                this.socketsByStreamId.set(useStreamId, stream);
                let success = false;
                try {
                    if (this.sockets.length === 1 && this.pInfo.status === "connected") {
                        // A *re*connect: status only becomes "connected" once an earlier
                        // startStream succeeded, and sockets was emptied when that client went
                        // away. The proxy's connection to the gdb-server never closed, so reuse
                        // the stream id rather than spending a control round trip on it -- which
                        // also lets a strict gdb-server see the initial ACK path immediately.
                        stream.setStreamId(this.pInfo.stream_id);
                        success = true;
                    } else if (this.sockets.length > 1) {
                        success = await this.duplicateStream(stream);
                    } else {
                        success = await this.startStream(stream);
                    }
                } catch (err) {
                    this.proxyManager.logError(`Failed to start stream for stream_id ${this.pInfo.stream_id}, stream_name ${this.pInfo.stream_id_str}: ${err}`);
                }
                if (!success) {
                    socket.end();
                    return;
                }
            })
            .on("listening", () => {
                this.portDef.remotePort = this.pInfo.port;
                this.proxyManager.logDebug(`Local server for stream ${this.pInfo.stream_id_str} is listening on port ${this.portDef.localPort}, forwarding to remote port ${this.pInfo.port}`);
                this.proxyManager.emit("streamStarted", this.portDef);
                this.settleListen(null);
            })
            .on("error", (e: Error) => {
                // An unhandled 'error' event on an EventEmitter is rethrown by Node, so without this
                // a port already in use ended the adapter rather than being reported.
                this.proxyManager.logError(`Local listener for stream ${this.pInfo.stream_id_str} failed on port ${this.portDef.localPort}: ${e.message}`);
                this.server = null;
                this.settleListen(e);
            })
            // Loopback, explicitly. `listen(port)` with no host binds 0.0.0.0, which put the
            // gdb-server's RSP, tcl and telnet endpoints on every interface -- tcl and telnet
            // are full command channels, so that is remote control of the debug session to
            // anything that can route here. Nothing legitimate needs them off-box: gdb runs on
            // this machine by construction, and the far side is reached through the proxy's
            // control socket, never through this listener.
            .listen(this.portDef.localPort, "127.0.0.1");
        return bound;
    }

    private startStream(stream: RemoteStream, method: "startStream" | "duplicateStream" = "startStream"): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            this.proxyManager
                .startStream(this.pInfo.stream_id, method, stream)
                .then((stream_id) => {
                    if (this.pInfo.status !== "connected") {
                        throw new Error(`Stream ${this.pInfo.stream_id_str} is not connected after ${method} command`);
                    }
                    resolve(true);
                })
                .catch((err) => {
                    this.proxyManager.logError(`Failed to ${method} for stream_id ${this.pInfo.stream_id}, stream_name ${this.pInfo.stream_id_str}: ${err}`);
                    resolve(false);
                });
        });
    }

    private duplicateStream(stream: RemoteStream): Promise<boolean> {
        return this.startStream(stream, "duplicateStream");
    }

    public dataFromServer(data: Buffer, stream_id: number) {
        const stream = this.socketsByStreamId.get(stream_id) || this.socketsByStreamId.get(-1);
        if (stream) {
            stream.dataFromServer(data);
        } else {
            this.proxyManager.logError(`Received data from server for unknown stream_id ${stream_id}`);
        }
    }

    public resetStreamId(new_stream_id: number, stream: RemoteStream) {
        if (new_stream_id === stream.stream_id) {
            return;
        }
        if (this.socketsByStreamId.has(new_stream_id)) {
            this.proxyManager.logError(`Attempting to set stream_id to ${new_stream_id} for stream that already has stream_id ${this.socketsByStreamId.get(new_stream_id)?.stream_id}`);
            return;
        }
        this.socketsByStreamId.delete(stream.stream_id);
        stream.stream_id = new_stream_id;
        this.socketsByStreamId.set(new_stream_id, stream);
    }

    /**
     * Close one consumer's connection, leaving the listener and every other consumer alone.
     *
     * The counterpart to `close()`, which is session teardown. Keeping them separate is the whole
     * point: they were the same method, so closing any stream id closed all of them.
     */
    public closeStream(stream_id: number) {
        const stream = this.socketsByStreamId.get(stream_id);
        if (!stream) {
            this.proxyManager.logDebug(`closeStream: no consumer with stream_id ${stream_id}`);
            return;
        }
        this.socketsByStreamId.delete(stream_id);
        this.sockets = this.sockets.filter((s) => s !== stream);
        stream.close();
    }

    /**
     * Unbind the listener and drop every consumer on it. Session teardown, in other words.
     *
     * `notifyAgent` exists for the one caller that is *not* teardown: `handleStreamClosed` for the
     * original stream id. Anything else on this listener is a duplicate the Agent still believes is
     * live, holding its own connection to the gdb-server -- and a `-gdb-max-connections` slot with
     * it. Setting `endingSession` first is what silences `cleanupSocket`, so the report has to
     * happen before that, not from the socket's own `close` event.
     *
     * It stays off for real teardown, where the session releases everything anyway and a control
     * round trip per consumer on the way out buys nothing.
     */
    close(notifyAgent = false) {
        if (notifyAgent) {
            for (const s of this.sockets) {
                if (s.stream_id >= 0 && s.stream_id !== this.pInfo.stream_id) {
                    void this.proxyManager.closeStream(s.stream_id);
                }
            }
        }
        this.endingSession = true;
        if (this.server) {
            this.sockets.forEach((s) => s.socket.destroy());
            this.sockets = [];
            this.socketsByStreamId.clear();
            this.server?.close();
            this.server = null;
        }
    }
}

export class RemoteStream {
    private fromServerBuffer: Buffer = Buffer.alloc(0);
    private toServerBuffer: Buffer = Buffer.alloc(0);
    private streamLocalName: string;
    private streamRemoteName: string;

    constructor(
        private proxyManager: ProxyClient,
        private server: RemoteServer,
        public stream_id: number,
        public socket: net.Socket,
    ) {
        this.streamLocalName = `stream_name ${this.server.pInfo.stream_id_str} (stream_id ${this.stream_id}), local port ${this.server.portDef.localPort}`;
        this.streamRemoteName = `remote stream_id ${this.stream_id}, remote port ${this.server.portDef.remotePort}`;
        this.initialize();
    }

    initialize() {
        this.socket.on("data", (data: Buffer) => {
            this.dataFromClent(data);
        });
        if (this.stream_id >= 0) {
            this.initStreamId(this.stream_id);
        }
    }

    setStreamId(stream_id: number) {
        if (this.stream_id === stream_id) {
            return;
        }
        if (this.stream_id >= 0) {
            this.proxyManager.logError(`Attempting to set stream_id to ${stream_id} for stream that already has stream_id ${this.stream_id}`);
        }
        if (this.stream_id < 0) {
            this.server.resetStreamId(stream_id, this);
            this.proxyManager.logDebug(`Stream ${this.streamLocalName} is now connected to proxy as ${this.streamRemoteName}`);
        }
        this.initStreamId(stream_id);
    }

    private initStreamId(stream_id: number) {
        this.stream_id = stream_id;
        this.streamLocalName = `stream_name ${this.server.pInfo.stream_id_str} (stream_id ${this.stream_id}), local port ${this.server.portDef.localPort}`;
        this.streamRemoteName = `remote stream_id ${this.stream_id}, remote port ${this.server.portDef.remotePort}`;
        this.proxyManager.logDebug(`Stream ${this.streamLocalName} is now connected to proxy as ${this.streamRemoteName}`);
        if (this.toServerBuffer.length > 0) {
            this.dataFromClent(this.toServerBuffer);
            this.toServerBuffer = Buffer.alloc(0);
        }
        if (this.fromServerBuffer.length > 0) {
            // When does this happen? We buffer data from the server when the stream is not connected, but if the stream is not connected,
            // how do we get data from the server? Maybe the stream can be in a state where it is not fully connected but can still
            // receive data?
            this.dataFromServer(this.fromServerBuffer);
            this.fromServerBuffer = Buffer.alloc(0);
        }
    }

    dataFromServer(data: Buffer) {
        const toStr = data.toString();
        if (traceTraffic) {
            this.proxyManager.logDebug(`==> Received data from proxy for stream ${this.streamLocalName}: '${toStr}'`);
        }
        if (this.stream_id < 0) {
            // This should be rare, but if it happens, buffer data from the server until the
            // stream is connected. This should be rare or never happen because we only set stream_id
            // after the stream is connected, but we want to be safe and not lose any data from the server
            if (traceTraffic) {
                this.proxyManager.logDebug(`Buffering data from proxy for stream ${this.streamLocalName} because there are no clients connected or stream is not running, data: '${toStr}'`);
            }
            this.fromServerBuffer = Buffer.concat([this.fromServerBuffer, data]);
        } else {
            if (traceTraffic) {
                this.proxyManager.logDebug(`Forwarding data from proxy for stream ${this.streamLocalName} to ${this.streamRemoteName}`);
            }
            this.socket.write(data);
            this.fromServerBuffer = Buffer.alloc(0);
        }
    }

    /** Drop this consumer's socket. Its `close` event prunes it from the server's bookkeeping. */
    public close() {
        this.socket.destroy();
    }

    dataFromClent(data: Buffer) {
        if (this.stream_id < 0) {
            if (traceTraffic) {
                const toStr = data.toString();
                this.proxyManager.logDebug(`<== Buffering data to proxy for stream ${this.streamLocalName} because the stream is not connected, data: '${toStr}'`);
            }
            this.toServerBuffer = Buffer.concat([this.toServerBuffer, data]);
            return;
        }
        this.proxyManager.sendCommandBytes(this.stream_id, data);
    }
}
