import { DebugProtocol } from "@vscode/debugprotocol";
import { SeqDebugSession } from "./seq-debug-session";
import { ErrorDestination, InitializedEvent, Logger, logger, OutputEvent, Variable, TerminatedEvent } from "@vscode/debugadapter";
import {
    ConfigurationArguments,
    RTTCommonDecoderOpts,
    CustomStoppedEvent,
    CustomFrameSelectedEvent,
    GenericCustomEvent,
    SymbolFile,
    defSymbolFile,
    canonicalizePath,
    SWOConfigureEvent,
    PostInitializedEvent,
    RTTServerHelper,
    rttBuiltinServes,
} from "./servers/common";
import os from "os";
import fs from "fs";
import path from "path";
import hasbin from "hasbin";
import { GdbInstance } from "./gdb-mi/gdb-instance";
import { Console, GdbEventNames, GdbMiFrameIF, GdbMiOutput, GdbMiRecord, GdbMiThreadIF, Stderr, Stdout } from "./gdb-mi/mi-types";
import { GdbOutputMsgContainer, GdbOutputStoreage, VariableManager } from "./variables";
import { SymbolTable } from "./symbols";
import { GDBServerSession } from "./server-session";
import { GdbMiThreadInfoList, MiCommands, parseStoppedThreadInfo } from "./gdb-mi/mi-commands";
import { SessionMode, AGENT_DEBUG_FLAGS } from "./servers/common";
import { formatAddress, parseAddrVal } from "../common/utils";
import { BreakpointManager } from "./breakpoints";
import { LiveWatchMonitor } from "./live-watch-monitor";
import { MemoryRequests } from "./memory";
import { gitCommitHash, pkgJsonVersion } from "../commit-hash";
import { adapterIdentityLine } from "./session-identity";
import { ScopeMask, VariableScope, getVariableClass } from "./var-scopes";
import { RegisterClientResponse, SetExpressionLiveResponse, SetVariableLiveResponse, UnregisterClientResponse, LiveWatchClientReadyResponse, WriteMemoryArgumentsMcuDebug } from "./custom-requests";
import { TargetInfo } from "./target-info";
import { RttBufferManager, RttTcpServer } from "./rtt-builtin";
import { RttProxyBridge } from "./rtt-proxy-bridge";
import { TcpPortScanner, formatThrown } from "@mcu-debug/shared";
import { DisassemblyAdapter } from "./disassebly-gdb";
import { DebugHelper, withTimeout } from "./helper";
import { DisassemblyAdapterNew } from "./disassembly-new";
import { SWODecoderConfig } from "../common/swo/common";

export const RustDebugHelperEnabled = true;

let SessionCounter = 0;

function COMMAND_MAP(c: string): string {
    if (!c) {
        return c;
    }
    c = c.trim();
    if (["continue", "c", "cont"].find((s) => s === c)) {
        // For some reason doing a continue in one of the commands from launch.json does not work with gdb when in MI mode
        // Maybe it is version dependent
        return "exec-continue --all";
    }
    return c.startsWith("-") ? c : `-interpreter-exec console "${c.replace(/"/g, '\\"')}"`;
}

// How long the launch sequence waits for the live-watch GDB to attach before giving up on it and
// carrying on. Generous, because a large executable takes real time to load symbols; finite, because
// live watch is an optional feature and must never be able to stall a debug session.
const LIVE_WATCH_ATTACH_TIMEOUT_MS = 5_000;

export class GDBDebugSession extends SeqDebugSession {
    public args = {} as ConfigurationArguments;
    public gdbInstance: GdbInstance;
    public serverSession: GDBServerSession;
    public gdbMiCommands: MiCommands;
    public lastThreadsInfo: GdbMiThreadInfoList;
    public liveWatchMonitor: LiveWatchMonitor;
    public rttManager: RttBufferManager;
    public rttTcpServer: RttTcpServer;
    /** Set only when the Agent's RTT engine is the one running. See `chooseRttEngine`. */
    public rttProxyBridge: RttProxyBridge | null = null;
    /**
     * Sessions this adapter *process* has served.
     *
     * Static because that is the thing being counted: an adapter started per session never sees
     * two, so a count above one means this process was reused -- which is what `"debugServer"`
     * does and what no version string can reveal.
     */
    private static sessionsServed = 0;
    public memoryRequests: MemoryRequests;
    public suppressStoppedEvents: boolean = true;
    private transientSuppressStoppedCount: number = 0;

    public pushSuppressStoppedEvents(): void {
        this.transientSuppressStoppedCount++;
    }

    public popSuppressStoppedEvents(): void {
        if (this.transientSuppressStoppedCount > 0) {
            this.transientSuppressStoppedCount--;
        }
    }

    private isStoppedEventSuppressed(): boolean {
        return this.suppressStoppedEvents || this.transientSuppressStoppedCount > 0;
    }
    public continuing: boolean = false;
    configurationDone: boolean = false;
    public fileMap: Map<string, number> = new Map();
    private swoLaunchPromise = Promise.resolve();
    private swoLaunched = false;
    private disassemblyAdapter: DisassemblyAdapter | undefined = undefined;
    private disassemblyAdapterNew: DisassemblyAdapterNew;
    public debugHelper: DebugHelper;
    private restarting = false;

    protected varManager: VariableManager;
    protected bkptManager: BreakpointManager;
    public symbolTable: SymbolTable;
    public allPorts: Set<number> = new Set();
    private gdbTraces = new GdbOutputMsgContainer();

    constructor() {
        super();
        this.restarting = false;
        SessionCounter++;
        this.gdbInstance = new GdbInstance();
        this.gdbInstance.currentCommandTimeout = 0; // Disable timeouts by default until after launch/attach
        this.serverSession = new GDBServerSession(this);
        this.gdbMiCommands = new MiCommands(this.gdbInstance);
        this.varManager = new VariableManager(this.gdbInstance, this);
        this.bkptManager = new BreakpointManager(this.gdbInstance!, this);
        this.symbolTable = new SymbolTable(this);
        this.liveWatchMonitor = new LiveWatchMonitor(this);
        this.memoryRequests = new MemoryRequests(this, this.gdbInstance);
        this.lastThreadsInfo = this.createEmptyThreadInfo();
        this.getFileId(VariableManager.GlobalFileName); // Make sure global file ID is always 1
        this.rttTcpServer = new RttTcpServer(this);
        this.rttManager = new RttBufferManager(this.liveWatchMonitor);
        this.debugHelper = new DebugHelper(this);
        // this.disassemblyAdapter = new DisassemblyAdapter(this);
        this.disassemblyAdapterNew = new DisassemblyAdapterNew(this);
    }

    private createEmptyThreadInfo(): GdbMiThreadInfoList {
        return new GdbMiThreadInfoList({
            hasTerminator: true,
            outOfBandRecords: [],
        });
    }

    protected tcpPortAllocatedListener = this.tcpPortsAllocated.bind(this);
    private tcpPortsAllocated(ports: number[]) {
        for (const p of ports) {
            this.allPorts.add(p);
        }
        this.sendEvent(new GenericCustomEvent("ports-allocated", ports));
    }

    public isRunning(): boolean {
        if (!this.gdbInstance) {
            return false;
        }
        return this.gdbInstance.IsRunning();
    }
    public isBusy(): boolean {
        return this.continuing || this.isRunning();
    }

    public handleErrResponse(response: DebugProtocol.Response, msg: string, message?: DebugProtocol.Message, noLog?: boolean, showUser: boolean = true): void {
        if (!msg.startsWith("mcu-debug")) {
            msg = "mcu-debug: " + msg;
        }
        if (!noLog) {
            this.handleMsg(GdbEventNames.Stderr, msg + "\n");
        }
        // showUser=false avoids a popup notification for every failure (e.g. high-frequency memory reads from other extensions)
        this.sendErrorResponse(response, message ?? 1, msg, undefined, showUser ? ErrorDestination.User : ErrorDestination.Telemetry);
    }
    public handleResponseMsg(response: DebugProtocol.Response, msg: string): void {
        if (msg && this.args.debugFlags.anyFlags) {
            if (!msg.startsWith("mcu-debug")) {
                msg = "mcu-debug: " + msg;
            }
            this.handleMsg(GdbEventNames.Stderr, msg);
        }
        this.sendResponse(response);
    }
    public busyError(response: DebugProtocol.Response, reqOrArgs: any, noLog: boolean) {
        response.message = "notStopped";
        this.handleErrResponse(response, "Target is running. Request rejected: " + JSON.stringify(reqOrArgs), { id: 2, format: response.message }, noLog);
    }
    protected initializeRequest(response: DebugProtocol.InitializeResponse, args: DebugProtocol.InitializeRequestArguments): void {
        response.body = response.body || {};
        response.body.supportsConfigurationDoneRequest = true;

        response.body.supportsHitConditionalBreakpoints = true;
        response.body.supportsConditionalBreakpoints = true;
        response.body.supportsLogPoints = true;
        response.body.supportsFunctionBreakpoints = true;
        response.body.supportsEvaluateForHovers = true;
        response.body.supportsSetVariable = true;
        response.body.supportsSetExpression = true;

        // We no longer support a 'Restart' request. However, VSCode will implement a replacement by terminating the
        // current session and starting a new one from scratch. But, we still have to support the launch.json
        // properties related to Restart but for Reset. This way, we don't break functionality.
        response.body.supportsRestartRequest = false;
        response.body.supportSuspendDebuggee = true;
        response.body.supportTerminateDebuggee = true;

        response.body.supportsGotoTargetsRequest = true;
        response.body.supportsValueFormattingOptions = true;
        // response.body.supportTerminateDebuggee = true;
        response.body.supportsDataBreakpoints = true;
        response.body.supportsDisassembleRequest = true;
        // response.body.supportsSteppingGranularity = true;
        response.body.supportsInstructionBreakpoints = true;
        response.body.supportsReadMemoryRequest = true;
        response.body.supportsWriteMemoryRequest = true;

        // Not a standard DAP capability. Signals to other extensions (memory/SVD/RTOS viewers, etc.)
        // that this adapter has the registerClient/*Live custom-request family for live polling
        // while running. Consumers need a DebugAdapterTracker to see this; checking
        // `session.type === "mcu-debug"` is simpler and just as reliable for now.
        (response.body as any).supportsLiveUpdates = true;

        this.sendResponse(response);
    }

    private async waitForCompletion(nTimes: number, completionCheck: () => boolean, delayMs: number = 10): Promise<void> {
        for (let i = 0; i < nTimes; i++) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            if (completionCheck()) {
                return;
            }
        }
    }

    private endSession: boolean = false;
    protected async finishSession(response: DebugProtocol.DisconnectResponse | DebugProtocol.TerminateResponse, args: DebugProtocol.DisconnectArguments): Promise<void> {
        const done = () => {
            // Delay just a bit to allow any pending events/messages to be sent
            setTimeout(() => {
                this.sendResponse(response);
                if (!this.restarting) {
                    this.sendTerminatedEvent();
                }
            }, 20);
        };
        if (this.endSession) {
            done();
            return;
        }
        try {
            if (this.args.debugFlags.anyFlags) {
                this.handleMsg(Stdout, `Client (vscode?) requested end of debug session: ${JSON.stringify(args)}\n`);
            }
            TcpPortScanner.PortAllocated.removeListener("allocated", this.tcpPortAllocatedListener);
            setTimeout(() => {
                TcpPortScanner.unlockPortsIfFree(Array.from(this.allPorts));
            }, 100);

            this.endSession = true;
            this.emit("sessionEnding");
            const doTerminate = !!args.terminateDebuggee;
            const doDetach = !doTerminate && !args.suspendDebuggee;
            this.debugHelper.dispose();
            this.rttManager.dispose();
            void this.rttProxyBridge?.dispose();
            this.suppressStoppedEvents = true;
            if (this.liveWatchMonitor.enabled()) {
                await this.liveWatchMonitor.stop();
                await new Promise((resolve) => setTimeout(resolve, 50)); // Just to ensure all pending events from the live watch monitor are processed before we stop the GDB instance
            }
            if (this.gdbInstance) {
                if (this.isRunning()) {
                    try {
                        // We need to pause to delete braokpoints and detach cleanly and to issue other commands.
                        // gdb doesnt accept many commnds unless target is halted
                        await this.gdbInstance.sendCommand("-exec-interrupt", 100);
                        await this.waitForCompletion(5, () => !this.isRunning(), 5); // Yield to node to get all events out
                        if (this.isRunning()) {
                            this.handleMsg(Stderr, "Target is still running during disconnect despite issuing an 'interrupt' command, continuing trying to end session...\n");
                        }
                    } catch (e) {
                        // Ignore errors
                    }
                }

                try {
                    await this.bkptManager.deleteAllBreakpoints(); // Delete all breakpoints silently
                } catch (e) {
                    // Ignore failure to delete breakpoints
                }
                if (this.args.overridePreEndSessionCommands) {
                    for (const cmd of this.args.overridePreEndSessionCommands) {
                        try {
                            await this.gdbInstance.sendCommand(COMMAND_MAP(cmd));
                        } catch (e) {
                            this.handleMsg(Stderr, "GDB commands overridePreEndSessionCommands failed " + (e ? e.toString() : "Unknown error") + "\n");
                        }
                    }
                    await new Promise((resolve) => setTimeout(resolve, 50));
                }

                if (doDetach && false) {
                    // If we do a continue, we cannot do a detach as gdb forbids that. It is the
                    // gdb-servers responsibility to continue running the target after a detach.
                    // But, if we do a continue, we cannot do a detach as gdb forbids that. It is the
                    // gdb-servers responsibility to continue running the target after a detach.
                    try {
                        await this.gdbInstance.sendCommand("-exec-continue", 200);
                        await this.waitForCompletion(5, () => this.isRunning(), 5);
                        if (!this.isRunning()) {
                            this.handleMsg(Stderr, "Target is not running despite issuing a 'continue' command...\n");
                        }
                    } catch (e: any) {
                        this.handleMsg(Stderr, "Error continuing target before exit: " + (e ? e.toString() : "Unknown error") + "\n");
                    }
                }

                try {
                    // Give GDB a chance to detach nicely, but don't wait forever
                    if (doDetach) {
                        await this.gdbInstance.sendCommand("-target-detach", 250);
                    }
                    // ask gdb to disconnect from the server (drops RSP connection). This can
                    // cause the target to exit unless the user asked for a persistent connection
                    await this.gdbInstance.sendCommand("-target-disconnect", 250);
                } catch (e) {
                    // Ignore errors
                }

                // This stops the GDB process aggressively if needed
                await this.gdbInstance.stop();
                // @ts-ignore
                this.gdbInstance = null;
            }

            if (this.serverSession) {
                await new Promise((resolve) => setTimeout(resolve, 100)); // Small delay to allow any pending server operations to complete
                await this.serverSession.stopServer();
                // @ts-ignore
                this.serverSession = null;
            }
        } catch (e) {
            this.handleMsg(Stderr, "Error ending session: " + (e ? e.toString() : "Unknown error") + "\n");
        }
        done();
    }
    protected async disconnectRequest(response: DebugProtocol.DisconnectResponse, args: DebugProtocol.DisconnectArguments): Promise<void> {
        // We have a problem here. It is not clear in the case of managed life-cycles what the children are supposed to do.
        // If we try to wait for children to exit cleanly and then exit ourselves, we are having issues (when not in server mode
        // which is always the case for production).
        //
        // If we wait for a timeout or event and the child exits in the meantime, VSCode is killing the parent while we are still
        // not yet done terminating ourselves. So, let the children terminate and in the meantime, at the same time we terminate ourselves
        // What really happens is that when/if we terminate first, the server (if any) is killed and the children will automatically die
        // but not gracefully.
        //
        // We have a catchall exit handler defined in server.ts but hopefully, we can get rid of that
        //
        // Maybe longer term, what might be better is that we enter server mode ourselves. For another day
        if (this.args.chainedConfigurations?.enabled) {
            // this.serverConsoleLog("Begin disconnectRequest children");
            this.sendEvent(new GenericCustomEvent("session-terminating", args));
        }
        await this.finishSession(response, args);
    }
    protected launchRequest(response: DebugProtocol.LaunchResponse, args: ConfigurationArguments, request?: DebugProtocol.Request): void {
        args.pvtSessionMode = SessionMode.Launch;
        this.launchAttachInit(args);
        this.launchAttachRequest(response, args.noDebug ?? false);
    }
    protected attachRequest(response: DebugProtocol.AttachResponse, args: ConfigurationArguments, request?: DebugProtocol.Request): void {
        args.pvtSessionMode = SessionMode.Attach;
        this.launchAttachInit(args);
        this.launchAttachRequest(response, false);
    }
    protected async terminateRequest(response: DebugProtocol.TerminateResponse, args: DebugProtocol.TerminateArguments, request?: DebugProtocol.Request): Promise<void> {
        const newArgs: DebugProtocol.DisconnectArguments = {
            terminateDebuggee: true,
        };
        await this.finishSession(response, newArgs);
    }
    protected async restartRequest(response: DebugProtocol.RestartResponse, args: DebugProtocol.RestartArguments, request?: DebugProtocol.Request): Promise<void> {
        // This is never called by external clients. It is however called by our CLI session driver when the user requests a restart from the CLI.
        // We don't do it for the VSCode session because VSCode itself will just terminate the current session and start a new one, so there is
        // no need for us to do anything special here. But for the CLI, we want to reuse the same session and just restart it internally. So, we
        // need to clean up everything and get ready for a new launch/attach sequence. VSCode builtin may also run a preLaunchTask so the semantics
        // are not clear
        this.restarting = true;
        await this.finishSession(response, { terminateDebuggee: true });
    }

    protected async setBreakPointsRequest(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments, request?: DebugProtocol.Request): Promise<void> {
        try {
            response.body = { breakpoints: [] };
            await this.bkptManager.setBreakPointsRequest(response, args, request);
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `SetBreakPoints request failed: ${e}`);
        }
    }
    protected async setFunctionBreakPointsRequest(
        response: DebugProtocol.SetFunctionBreakpointsResponse,
        args: DebugProtocol.SetFunctionBreakpointsArguments,
        request?: DebugProtocol.Request,
    ): Promise<void> {
        try {
            response.body = { breakpoints: [] };
            await this.bkptManager.setFunctionBreakPointsRequest(response, args, request);
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `SetFunctionBreakPoints request failed: ${e}`);
        }
    }
    protected setExceptionBreakPointsRequest(response: DebugProtocol.SetExceptionBreakpointsResponse, args: DebugProtocol.SetExceptionBreakpointsArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected configurationDoneRequest(response: DebugProtocol.ConfigurationDoneResponse, args: DebugProtocol.ConfigurationDoneArguments, request?: DebugProtocol.Request): void {
        this.configurationDone = true;
        this.emit("configurationDone");
        this.sendResponse(response);
    }
    protected async continueRequest(response: DebugProtocol.ContinueResponse, args: DebugProtocol.ContinueArguments, request?: DebugProtocol.Request): Promise<void> {
        if (this.isBusy()) {
            this.busyError(response, request || args, false);
            return;
        }
        await this.clearForContinue();
        this.continuing = true;
        this.gdbMiCommands!.sendContinue(undefined)
            .then(() => {
                response.body = { allThreadsContinued: true };
                this.sendResponse(response);
            })
            .catch((e) => {
                this.continuing = false;
                this.handleErrResponse(response, `Continue request failed: ${e}`);
            });
    }
    protected nextRequest(response: DebugProtocol.NextResponse, args: DebugProtocol.NextArguments, request?: DebugProtocol.Request): void {
        this.continuing = true;
        this.gdbMiCommands!.sendNext()
            .then(() => {
                this.sendResponse(response);
            })
            .catch((e) => {
                this.continuing = false;
                this.handleErrResponse(response, `Next request failed: ${e}`);
            });
    }
    protected stepInRequest(response: DebugProtocol.StepInResponse, args: DebugProtocol.StepInArguments, request?: DebugProtocol.Request): void {
        this.continuing = true;
        this.gdbMiCommands!.sendStepIn()
            .then(() => {
                this.sendResponse(response);
            })
            .catch((e) => {
                this.continuing = false;
                this.handleErrResponse(response, `StepIn request failed: ${e}`);
            });
    }
    protected stepOutRequest(response: DebugProtocol.StepOutResponse, args: DebugProtocol.StepOutArguments, request?: DebugProtocol.Request): void {
        this.continuing = true;
        this.gdbMiCommands!.sendStepOut()
            .then(() => {
                this.sendResponse(response);
            })
            .catch((e) => {
                this.continuing = false;
                this.handleErrResponse(response, `StepOut request failed: ${e}`);
            });
    }
    protected stepBackRequest(response: DebugProtocol.StepBackResponse, args: DebugProtocol.StepBackArguments, request?: DebugProtocol.Request): void {}
    protected reverseContinueRequest(response: DebugProtocol.ReverseContinueResponse, args: DebugProtocol.ReverseContinueArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected restartFrameRequest(response: DebugProtocol.RestartFrameResponse, args: DebugProtocol.RestartFrameArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected gotoRequest(response: DebugProtocol.GotoResponse, args: DebugProtocol.GotoArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected pauseRequest(response: DebugProtocol.PauseResponse, args: DebugProtocol.PauseArguments, request?: DebugProtocol.Request): void {
        this.gdbMiCommands!.sendHalt(undefined)
            .then(() => {
                this.sendResponse(response);
            })
            .catch((e) => {
                // If the halt failed, we are probably still running, or maybe GDB is just confused.
                // It is safer to assume we are still running. But we should report the error.
                this.handleErrResponse(response, `Pause request failed: ${e}`);
            });
    }
    protected sourceRequest(response: DebugProtocol.SourceResponse, args: DebugProtocol.SourceArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected async threadsRequest(response: DebugProtocol.ThreadsResponse, request?: DebugProtocol.Request): Promise<void> {
        response.body = { threads: [] };
        try {
            if (this.isBusy()) {
                // Never answer with an empty list: VS Code replaces its thread model with whatever we
                // return, and its Pause button targets a thread -- with no threads, Pause silently
                // does nothing and the pause request never reaches us. Report the last known threads.
                const known = this.lastThreadsInfo?.getSortedThreadList() || [];
                for (const t of known) {
                    response.body.threads.push({ id: t.id, name: t.name || t.target_id || `Thread ${t.id}` });
                }
                if (response.body.threads.length === 0) {
                    response.body.threads.push({ id: this.lastThreadsInfo?.currentThreadId || 1, name: "main" });
                }
                this.sendResponse(response);
                return;
            }
            this.lastThreadsInfo = await this.gdbMiCommands.sendThreadInfoAll();
            const threads = this.lastThreadsInfo?.getSortedThreadList() || [];
            for (const t of threads) {
                response.body.threads.push({ id: t.id, name: t.name || t.target_id || `Thread ${t.id}` });
            }
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `Failed to get threads: ${e}`);
        }
    }

    protected terminateThreadsRequest(response: DebugProtocol.TerminateThreadsResponse, args: DebugProtocol.TerminateThreadsArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected async stackTraceRequest(response: DebugProtocol.StackTraceResponse, args: DebugProtocol.StackTraceArguments, request?: DebugProtocol.Request): Promise<void> {
        response.body = { stackFrames: [], totalFrames: 0 };
        if (this.isBusy()) {
            this.handleResponseMsg(response, "mcu-debug: StackTrace request received while target is running. Returning empty stack trace.\n");
            return;
        }
        const addFrame = (frame: GdbMiFrameIF, threadId: number): void => {
            const handle = this.varManager.addFrameInfo(threadId, frame.level, VariableScope.Local);
            const stackFrame = newFrame(frame, handle);
            response.body.stackFrames.push(stackFrame);
        };

        function newFrame(frame: GdbMiFrameIF, handle: number): DebugProtocol.StackFrame {
            const stackFrame: DebugProtocol.StackFrame = {
                id: handle,
                name: frame.func || "<unknown>",
                line: frame.line || 0,
                column: 0,
                instructionPointerReference: frame.addr || undefined,
                source: {
                    name: frame.file || "<unknown>",
                    path: frame.fullname || undefined,
                },
            };
            return stackFrame;
        }

        if (!this.lastThreadsInfo || this.lastThreadsInfo?.fake) {
            for (const thread of this.lastThreadsInfo?.threadMap?.values() || []) {
                for (const frame of thread.frames) {
                    addFrame(frame, thread.id);
                }
                response.body.totalFrames = thread.frames.length;
                break;
            }
            this.sendResponse(response);
            return;
        }
        try {
            const threadId = args.threadId;
            const startFrame = args.startFrame || 0;
            const levels = args.levels || 40;
            const thread = this.lastThreadsInfo?.threadMap.get(threadId);
            if (!thread) {
                this.handleResponseMsg(response, `Thread with id ${threadId} not found.`);
                return;
            }
            await this.gdbMiCommands.sendStackListFrames(thread, startFrame, startFrame + levels);
            for (const frame of thread.frames || []) {
                addFrame(frame, threadId);
            }
            response.body.totalFrames = thread.frames ? thread.frames.length : 0;
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `Failed to get stack frames: ${e}`);
        }
    }

    protected fileMapReverse: Map<number, string> = new Map();
    protected getFileId(filePath: string): number {
        const path = canonicalizePath(filePath);
        const existing = this.fileMap.get(path);
        if (existing === undefined) {
            const ix = this.fileMap.size;
            this.fileMap.set(path, ix);
            this.fileMapReverse.set(ix, path);
            return ix;
        }
        return existing;
    }
    public getFileById(fileId: number): string {
        return this.fileMapReverse.get(fileId) ?? "";
    }

    protected scopesRequest(response: DebugProtocol.ScopesResponse, args: DebugProtocol.ScopesArguments, request?: DebugProtocol.Request): void {
        const scopes: DebugProtocol.Scope[] = [];
        if (this.isBusy() || this.lastThreadsInfo?.fake) {
            this.sendResponse(response);
            return;
        }
        try {
            const add = (t: number, f: number, s: VariableScope): number => {
                const ret = this.varManager.addFrameInfo(t, f, s);
                this.varManager.addScopeHandle(ret, t, f, s);
                return ret;
            };
            const [threadId, frameId, scope] = this.varManager.getFrameInfo(args.frameId);
            const thread = this.lastThreadsInfo?.threadMap.get(threadId);
            if (!thread) {
                this.handleResponseMsg(response, `Thread with id ${threadId} not found.`);
                return;
            }
            const frame = thread?.frames.length > frameId ? thread.frames[frameId] : undefined;
            if (!frame) {
                this.handleErrResponse(response, `Frame with id ${frameId} not found in thread ${threadId}.`);
                return;
            }
            let fileId = 0,
                fullFileId = 0;
            if (frame.file) {
                fileId = this.getFileId(frame.file);
            }
            if (frame.fullname) {
                fullFileId = this.getFileId(frame.fullname);
            }
            const useFname = frame.file || frame.fullname ? `-> ${frame.file || frame.fullname}` : "";
            const statics = `Static${useFname}`;
            scopes.push({ name: "Local", variablesReference: add(threadId, frameId, VariableScope.Local), expensive: false });
            scopes.push({ name: statics, variablesReference: add(fileId, fullFileId, VariableScope.Static), expensive: false });
            scopes.push({ name: "Global", variablesReference: add(0, 0, VariableScope.Global), expensive: true });
            scopes.push({ name: "Registers", variablesReference: add(threadId, frameId, VariableScope.Registers), expensive: false });
        } catch (e) {
            this.handleErrResponse(response, `Failed to get scopes: ${e}`);
            return;
        }

        response.body = { scopes: scopes };
        this.sendResponse(response);
    }

    protected async variablesRequest(response: DebugProtocol.VariablesResponse, args: DebugProtocol.VariablesArguments, request?: DebugProtocol.Request): Promise<void> {
        response.body = { variables: [] };
        if ((args.variablesReference & ScopeMask) === VariableScope.ConsoleMsg) {
            const children = this.gdbTraces.getChildren(args.variablesReference);
            if (children) {
                response.body.variables = children;
            }
            this.sendResponse(response);
            return;
        }
        if (this.isBusy()) {
            this.busyError(response, request || args, false);
            return;
        }
        try {
            response.body.variables = await this.varManager.getVariables(args);
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `Failed to get variables: ${e}`);
            return;
        }
    }
    protected async setVariableRequest(response: DebugProtocol.SetVariableResponse, args: DebugProtocol.SetVariableArguments, request?: DebugProtocol.Request): Promise<void> {
        if (this.isBusy()) {
            this.busyError(response, request || args, false);
            return;
        }
        try {
            response.body = await this.varManager.setVariable(args);
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `SetVariable request failed: ${e}`);
        }
    }
    protected async setExpressionRequest(response: DebugProtocol.SetExpressionResponse, args: DebugProtocol.SetExpressionArguments, request?: DebugProtocol.Request): Promise<void> {
        if (this.isBusy()) {
            this.busyError(response, request || args, false);
            return;
        }
        try {
            response.body = await this.varManager.setExpression(args);
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `SetExpression request failed: ${e}`);
        }
    }
    protected async evaluateRequest(response: DebugProtocol.EvaluateResponse, args: DebugProtocol.EvaluateArguments, request?: DebugProtocol.Request): Promise<void> {
        if (this.isBusy() && args.context !== "repl") {
            // Supress logging to console for busy error in this context, hover causes too much noise (used by client extensions)
            this.busyError(response, request || args, true); // noLog set to true
            return;
        }
        response.body = {
            result: "",
            variablesReference: 0,
        };
        try {
            if (args.context === "repl") {
                return await this.evalRepl(args.expression, response);
            } else {
                await this.varManager.evaluateExpression(response, args);
                this.sendResponse(response);
            }
        } catch (e) {
            // Non-repl evaluates (hover, watch, RTOS/other extensions probing symbols) fail routinely and shouldn't toast
            this.handleErrResponse(response, `Evaluate request failed for '${args.expression}': ${e}`, undefined, undefined, args.context === "repl");
        }
    }
    private async evalRepl(expr: string, response: DebugProtocol.EvaluateResponse): Promise<void> {
        expr = expr.trim().replace(/"/g, '\\"');
        // These commands have special handling in the REPL. For some reason, they don't work well or at all
        const mappings: { [key: string]: string } = {
            continue: "-exec-continue",
            c: "-exec-continue",
            cont: "-exec-continue",
            /*
            step: "-exec-step",
            s: "-exec-step",
            next: "-exec-next",
            n: "-exec-next",
            finish: "-exec-finish",
            f: "-exec-finish",
            break: "-break-insert",
            b: "-break-insert",
            run: "-exec-run",
            r: "-exec-run",
            */
        };
        const isLiveCmd = expr.startsWith("+");
        if (isLiveCmd) {
            expr = expr.slice(1).trim();
        }
        const splits = expr.split(/\s+/);
        const cmd = mappings[splits[0]];
        if (cmd) {
            expr = cmd + " " + splits.slice(1).join(" ");
        }
        const isMi = expr.startsWith("-");
        if (!expr.startsWith("-")) {
            expr = `-interpreter-exec console "${expr}"`;
        }
        // this.handleMsg(Stdout, `${expr}\n`);
        const gdbInstance = isLiveCmd ? this.liveWatchMonitor.gdbInstance : this.gdbInstance;
        await gdbInstance!
            .sendCommand(expr)
            .then((out) => {
                if (isMi) {
                    this.handleMsg(Stdout, `^done\n`);
                }
                this.sendResponse(response);
            })
            .catch((e) => {
                this.handleErrResponse(response, `Evaluate request '${expr}' failed: ${e}`);
            });
    }

    protected stepInTargetsRequest(response: DebugProtocol.StepInTargetsResponse, args: DebugProtocol.StepInTargetsArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected gotoTargetsRequest(response: DebugProtocol.GotoTargetsResponse, args: DebugProtocol.GotoTargetsArguments, request?: DebugProtocol.Request): void {
        response.body = { targets: [] };
        if (args.source?.path && fs.existsSync(args.source.path)) {
            this.continuing = true;
            this.gdbMiCommands
                .sendGotoFileLine(args.source.path, args.line)
                .then(() => {
                    this.sendResponse(response);
                })
                .catch((e) => {
                    this.handleErrResponse(response, `GotoTargets request failed: ${e}`);
                });
        } else {
            this.handleErrResponse(response, `GotoTargets request failed: invalid source path. ${args.source?.path}`);
        }
    }
    protected completionsRequest(response: DebugProtocol.CompletionsResponse, args: DebugProtocol.CompletionsArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected exceptionInfoRequest(response: DebugProtocol.ExceptionInfoResponse, args: DebugProtocol.ExceptionInfoArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected loadedSourcesRequest(response: DebugProtocol.LoadedSourcesResponse, args: DebugProtocol.LoadedSourcesArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected dataBreakpointInfoRequest(response: DebugProtocol.DataBreakpointInfoResponse, args: DebugProtocol.DataBreakpointInfoArguments, request?: DebugProtocol.Request): void {
        try {
            response.body = {
                dataId: null,
                description: "Invalid data breakpoint location",
                accessTypes: undefined,
                canPersist: false,
            };

            const ref = args.variablesReference;
            if (ref === undefined || ref <= 0) {
                response.body.description = "No reference for data breakpoint.";
                this.sendResponse(response);
                return;
            }
            const scope = getVariableClass(ref);
            if (scope === VariableScope.Registers) {
                response.body.description = "Data breakpoints are not supported on registers.";
                this.sendResponse(response);
                return;
            }
            if (scope === VariableScope.Local) {
                response.body.canPersist = false;
            } else {
                // What about watch variables? Could the persist? Depends on what it is. Let GDB/user decide.
                response.body.canPersist = true;
            }

            const varName = this.varManager.getVariableFullName(ref, args.name);
            if (!varName) {
                this.sendResponse(response);
                return;
            }

            response.body.dataId = varName; // Used to identify the data breakpoint in setDataBreakpointsRequest
            response.body.description = varName; // What is displayed in the Breakpoints window
            response.body.accessTypes = ["read", "write", "readWrite"];
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `DataBreakpointInfo request failed: ${e}`);
        }
    }
    protected async setDataBreakpointsRequest(response: DebugProtocol.SetDataBreakpointsResponse, args: DebugProtocol.SetDataBreakpointsArguments, request?: DebugProtocol.Request): Promise<void> {
        try {
            response.body = { breakpoints: [] };
            await this.bkptManager.setDataBreakPointsRequest(response, args);
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `SetDataBreakpoints request failed: ${e}`);
        }
    }

    // Memory requests -- the standard DAP ones, used as-is by any client (VS Code's memory view, the
    // peripheral viewer, other extensions):
    // - The live GDB serves them whenever it exists, stopped or running. While running it is the only
    //   way to read at all; at a stop it is idle, which keeps these reads out of the burst of requests
    //   VS Code sends at every stop.
    // - Without it, the main GDB serves them, at a stop only.
    // - Reads need no permission. A *write* while the target runs changes firmware behaviour mid-flight,
    //   so it is refused unless the client opts in with `allowWhileRunning: true` -- a hex editor that
    //   used to get "busy" must not start writing into a running chip. Other adapters ignore the
    //   unknown field, so a client can always send it.
    // `readMemoryLive` / `writeMemoryLive` are kept as aliases for clients written against them.
    protected async readMemoryRequest(response: DebugProtocol.ReadMemoryResponse, args: DebugProtocol.ReadMemoryArguments, request?: DebugProtocol.Request): Promise<void> {
        if (this.liveWatchMonitor.enabled()) {
            response.body = { address: args.memoryReference, unreadableBytes: 0, data: "" };
            return await this.liveWatchMonitor.readMemoryRequest(response, args);
        }
        if (this.isBusy()) {
            this.busyError(response, request || args, false);
            return;
        }
        await this.memoryRequests.readMemoryRequest(response, args);
    }

    protected async writeMemoryRequest(response: DebugProtocol.WriteMemoryResponse, args: WriteMemoryArgumentsMcuDebug, request?: DebugProtocol.Request): Promise<void> {
        const running = this.isBusy();
        if (running && !args.allowWhileRunning) {
            this.handleErrResponse(response, "The target is running. To write to memory while it runs, set allowWhileRunning: true in the writeMemory arguments.");
            return;
        }
        if (this.liveWatchMonitor.enabled()) {
            response.body = { bytesWritten: 0 };
            return await this.liveWatchMonitor.writeMemoryRequest(response, args);
        }
        if (running) {
            // Opted in, but only the live GDB can write while the target runs.
            this.busyError(response, request || args, false);
            return;
        }
        await this.memoryRequests.writeMemoryRequest(response, args);
    }

    protected async customRequest(command: string, response: DebugProtocol.Response, args: any, request?: DebugProtocol.Request) {
        const retFunc = () => {
            this.handleErrResponse(response, `Debugger is busy. Cannot process custom request '${command}' now.`);
        };

        if (this.serverSession.serverController.customRequest(command, response, args)) {
            return retFunc();
        }

        switch (command) {
            case "readMemoryLive":
                // Alias, kept for clients written against it: the standard request now does the same.
                return this.readMemoryRequest(response, args, request);
            case "writeMemoryLive":
                // Alias: always allowed while running, as it always was.
                return this.writeMemoryRequest(response, { ...args, allowWhileRunning: true }, request);
            case "registerClient": {
                const rsp: RegisterClientResponse = {
                    ...response,
                    body: {
                        clientId: "",
                        sessionId: "",
                    },
                };
                this.liveWatchMonitor.registerClientRequest(rsp, args);
                break;
            }
            case "unregisterClient": {
                const rsp: UnregisterClientResponse = {
                    ...response,
                    body: {},
                };
                return await this.liveWatchMonitor.unregisterClientRequest(rsp, args);
            }
            case "liveWatchClientReady": {
                const rsp: LiveWatchClientReadyResponse = {
                    ...response,
                    body: {},
                };
                return await this.liveWatchMonitor.liveWatchClientReadyRequest(rsp, args);
            }
            case "evaluateLive":
                if (this.liveWatchMonitor.enabled()) {
                    const rsp: DebugProtocol.EvaluateResponse = {
                        ...response,
                        body: {
                            result: "",
                            variablesReference: 0,
                        },
                    };
                    return await this.liveWatchMonitor.evaluateRequestLive(rsp, args); // always returns
                } else {
                    this.sendResponse(response);
                }
                break;
            case "deleteLiveGdbVariables":
                return await this.liveWatchMonitor.deleteLiveGdbVariables(response, args);
            case "variablesLive":
                if (this.liveWatchMonitor.enabled()) {
                    const rsp: DebugProtocol.VariablesResponse = {
                        ...response,
                        body: {
                            variables: [],
                        },
                    };
                    return await this.liveWatchMonitor.variablesRequestLive(rsp, args);
                } else {
                    this.sendResponse(response);
                }
                break;
            case "setVariableLive":
                if (this.liveWatchMonitor.enabled()) {
                    const rsp: SetVariableLiveResponse = {
                        ...response,
                        body: {
                            value: "",
                            variablesReference: 0,
                        },
                    };
                    return await this.liveWatchMonitor.setVariableRequest(rsp, args);
                } else {
                    this.sendResponse(response);
                }
                break;
            case "setExpressionLive":
                if (this.liveWatchMonitor.enabled()) {
                    const rsp: SetExpressionLiveResponse = {
                        ...response,
                        body: {
                            value: "",
                            variablesReference: 0,
                        },
                    };
                    return await this.liveWatchMonitor.setExpressionRequest(rsp, args);
                } else {
                    this.sendResponse(response);
                }
                break;
            case "load-function-symbols":
                const ret = this.symbolTable.getFunctionSymbols();
                const tmpFile = path.join(os.tmpdir(), `mcu-debug-syms-${Date.now()}.json`);
                const jsonContent = JSON.stringify({ functionSymbols: ret }, (key, value) => {
                    return typeof value === "bigint" ? value.toString() : value;
                });
                fs.writeFileSync(tmpFile, jsonContent);
                response.body = { file: tmpFile };
                this.sendResponse(response);
                break;
            case "get-arguments":
                response.body = this.args;
                this.sendResponse(response);
                break;
            case "set-var-format":
                this.args.variableUseNaturalFormat = args && args.hex ? false : true;
                // this.setGdbOutputRadix();
                this.sendResponse(response);
                break;
            case "disassemble":
                // this.disassember.customDisassembleRequest(response, args);
                break;
            case "execute-command": {
                const cmd = COMMAND_MAP(args?.command as string);
                if (cmd) {
                    this.gdbInstance.sendCommand(cmd).then(
                        (output) => {
                            response.body = { miOutput: output };
                            this.sendResponse(response);
                        },
                        (error) => {
                            response.body = error;
                            this.handleErrResponse(response, `Execute command failed: ${error}`);
                        },
                    );
                }
                break;
            }
            case "reset-device":
                this.doResetDevice(response, args);
                break;
            case "custom-stop-debugging":
                //this.serverConsoleLog(`Got request ${command}`);
                await this.finishSession(response, args);
                break;
            case "notified-children-to-terminate": // We never get this request
                //this.serverConsoleLog(`Got request ${command}`);
                this.emit("children-terminating");
                this.sendResponse(response);
                break;
            case "rtt-poll": {
                if (this.serverSession.serverController.rttPoll) {
                    this.serverSession.serverController.rttPoll();
                }
                this.sendResponse(response);
                break;
            }
            case "swo-connected": {
                this.swoLaunched = true;
                this.sendResponse(response);
                break;
            }
            case "output-message": {
                const msg = args?.message;
                const type = args?.type || "console";
                if (msg) {
                    this.handleMsg(type, msg);
                }
                this.sendResponse(response);
                break;
            }
            default:
                response.body = { error: "Invalid command." };
                this.sendResponse(response);
                break;
        }
    }

    protected async doResetDevice(response: DebugProtocol.RestartResponse, args: DebugProtocol.RestartArguments): Promise<void> {
        try {
            this.suppressStoppedEvents = true;
            const mode = SessionMode.Reset;
            this.args.pvtSessionMode = mode;
            const commands = [];
            commands.push(...(this.args.preResetCommands?.map(COMMAND_MAP) || []));
            commands.push(...(this.args.overrideResetCommands ? this.args.overrideResetCommands.map(COMMAND_MAP) : this.serverSession.serverController.resetCommands() || []));
            commands.push(...(this.args.postResetCommands?.map(COMMAND_MAP) || []));

            await this.sendCommandsWithWait(commands);
            if (this.args.chainedConfigurations && this.args.chainedConfigurations.enabled) {
                setTimeout(() => {
                    // Maybe this delay should be handled in the front-end
                    // this.serverConsoleLog(`Begin ${mode} children`);
                    this.sendEvent(new GenericCustomEvent(`session-${mode}`, args));
                }, 250);
            }
            await this.runSessionModeCommands();
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `Reset device failed: ${e}`);
        }
        return Promise.resolve();
    }

    protected async disassembleRequest(response: DebugProtocol.DisassembleResponse, args: DebugProtocol.DisassembleArguments, request?: DebugProtocol.Request): Promise<void> {
        if (RustDebugHelperEnabled) {
            return this.disassemblyAdapterNew.disassembleRequest(response, args);
        } else {
            return this.disassemblyAdapter?.disassembleRequest(response, args);
        }
    }
    protected cancelRequest(response: DebugProtocol.CancelResponse, args: DebugProtocol.CancelArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected breakpointLocationsRequest(response: DebugProtocol.BreakpointLocationsResponse, args: DebugProtocol.BreakpointLocationsArguments, request?: DebugProtocol.Request): void {
        this.sendResponse(response);
    }
    protected async setInstructionBreakpointsRequest(
        response: DebugProtocol.SetInstructionBreakpointsResponse,
        args: DebugProtocol.SetInstructionBreakpointsArguments,
        request?: DebugProtocol.Request,
    ): Promise<void> {
        try {
            response.body = { breakpoints: [] };
            await this.bkptManager.setInstructionBreakPointsRequest(response, args);
            this.sendResponse(response);
        } catch (e) {
            this.handleErrResponse(response, `SetBreakPoints request failed: ${e}`);
        }
    }

    protected timeStart = Date.now();
    protected timeLast = this.timeStart;
    protected wrapTimeStamp(str: string): string {
        if (this.args.debugFlags.timestamps) {
            return this.wrapTimeStampRaw(str);
        } else {
            return str;
        }
    }
    private wrapTimeStampRaw(str: string) {
        const now = Date.now();
        const elapsed = now - this.timeStart;
        const delta = now - this.timeLast;
        this.timeLast = now;
        const elapsedStr = elapsed.toString().padStart(10, "0") + "+" + delta.toString().padStart(5, "0");
        return elapsedStr + ": " + str;
    }
    protected suppressRadixMsgs: boolean = false;
    public handleMsg(type: GdbEventNames, msg: string) {
        if (this.suppressRadixMsgs && type === GdbEventNames.Console && /radix/.test(msg)) {
            // Filter out unnecessary radix change messages
            return;
        }
        msg = this.wrapTimeStamp(msg);
        if (msg.endsWith("\n") === false) {
            msg += "\n";
        }
        if (this.args.debugFlags.vscodeRequests) {
            logger.setup(Logger.LogLevel.Stop, false, false);
            this.sendEvent(new OutputEvent(msg, type));
            logger.setup(Logger.LogLevel.Verbose, false, false);
        } else {
            this.sendEvent(new OutputEvent(msg, type));
        }
    }

    public handleGdbResult(line: string, output: GdbMiOutput): void {
        let oob = false;
        let res = false;
        if (line.length > 100 && this.args.debugFlags.gdbTracesParsed) {
            if (output.outOfBandRecords && output.outOfBandRecords.length > 1 && output.outOfBandRecords[0]) {
                oob = true;
            }
            if (output.resultRecord && output.resultRecord.result && Object.keys(output.resultRecord.result).length > 0) {
                res = true;
            }
        }
        if (!oob && !res) {
            // No need to create a complex object for the output
            this.handleMsg(Console, "-> " + line);
            return;
        }

        if (line.length > 200) {
            line = line.substring(0, 200) + " ... (truncated)\n";
        }
        line = this.wrapTimeStamp(line);
        const obj: GdbOutputStoreage = {};
        if (oob) {
            obj.oob = output.outOfBandRecords;
        }
        if (res) {
            obj.result = output.resultRecord?.result;
        }

        const ref = this.gdbTraces.addObject(obj);

        const ev = new OutputEvent(line, Console);
        (ev.body as DebugProtocol.OutputEvent["body"]).variablesReference = ref;

        if (this.args.debugFlags.vscodeRequests) {
            logger.setup(Logger.LogLevel.Stop, false, false);
            this.sendEvent(ev);
            logger.setup(Logger.LogLevel.Verbose, false, false);
        } else {
            this.sendEvent(ev);
        }
    }

    setupLogging() {
        if (this.args.debugFlags.vscodeRequests) {
            logger.setup(Logger.LogLevel.Verbose, false, false);
            logger.init((ev: OutputEvent) => {
                // This callback is called with every msg. We don't want to create a recursive
                // callback to output a single message. Turn off logging, print and then turn it
                // back on.
                logger.setup(Logger.LogLevel.Stop, false, false);
                const msg = this.wrapTimeStamp(ev.body.output);
                this.sendEvent(new OutputEvent(msg, ev.body.category));
                logger.setup(Logger.LogLevel.Verbose, false, false);
            });
        }
    }

    private getGdbPath(): string {
        const prefix = this.args.toolchainPrefix || "arm-none-eabi";
        let gdbExePath = os.platform() !== "win32" ? `${prefix}-gdb` : `${prefix}-gdb.exe`;
        if (this.args.toolchainPath) {
            // Everything was normalized be frontend to toolchainPath if provided. Join it with the gdb executable name.
            gdbExePath = path.normalize(path.join(this.args.toolchainPath, gdbExePath));
        }
        const gdbMissingMsg = `GDB executable "${gdbExePath}" was not found.\n` + 'Please configure "mcu-debug.gdbPath" or "mcu-debug.armToolchainPath"  correctly.';

        if (this.args.gdbPath) {
            // This trumps everything else and uses the explicitly provided gdbPath.
            gdbExePath = this.args.gdbPath;
        } else if (path.isAbsolute(gdbExePath)) {
            if (fs.existsSync(gdbExePath) === false) {
                throw new Error(gdbMissingMsg);
            }
        } else if (!hasbin.sync(gdbExePath.replace(/\.exe$/i, ""))) {
            throw new Error(gdbMissingMsg);
        }
        this.args.gdbPath = gdbExePath; // This now becomes the official gdb-path
        return gdbExePath;
    }

    private formatRadixGdbCommand(forced: string | null = null): string[] {
        // radix setting affects future interpretations of values, so format it unambiguously with hex values
        const radix = forced || (this.args.variableUseNaturalFormat ? "0xa" : "0x10");
        // If we set just the output radix, it will affect setting values. Always leave input radix in decimal
        // Also, don't understand why setting the output-radix modifies the input radix as well
        const cmds = [`interpreter-exec console "set output-radix ${radix}"`, 'interpreter-exec console "set input-radix 0xa"'];
        return cmds;
    }

    private getGdbStartCommands(): string[] {
        return [
            "-gdb-set mi-async on",
            'interpreter-exec console "set print demangle on"',
            'interpreter-exec console "set print asm-demangle on"',
            "enable-pretty-printing",
            `interpreter-exec console "source ${this.args.extensionPath}/support/gdbsupport.init"`,
            `interpreter-exec console "source ${this.args.extensionPath}/support/gdb-swo.init"`,
            ...this.formatRadixGdbCommand(),
        ];
    }

    // Commands the second (live watch) GDB connection needs at startup: the same init commands as
    // the main connection, plus whatever pre-connect commands were computed for this launch/attach.
    public getLiveWatchStartCommands(): string[] {
        return [...this.getGdbStartCommands(), ...this.gdbPreConnectInitCommands];
    }

    private normalizeArguments(args: ConfigurationArguments): ConfigurationArguments {
        args.graphConfig = args.graphConfig || [];

        args.debugFlags = args.debugFlags || {};
        args.debugFlags.gdbTraces = args.debugFlags.gdbTraces || args.debugFlags.gdbTracesParsed;
        // Agent-side flags excluded: they change what the proxy does, not what we print.
        args.debugFlags.anyFlags = Object.entries(args.debugFlags).some(([name, v]) => v === true && !(AGENT_DEBUG_FLAGS as readonly string[]).includes(name));

        if (args.executable && !path.isAbsolute(args.executable)) {
            args.executable = path.normalize(path.join(args.cwd, args.executable));
            if (os.platform() === "win32") {
                args.executable = args.executable.replace(/\\/gi, "/");
            }
        }

        if (args.svdFile && !path.isAbsolute(args.svdFile)) {
            args.svdFile = path.normalize(path.join(args.cwd, args.svdFile));
        }

        if (args.swoConfig && args.swoConfig.decoders) {
            args.swoConfig.decoders = args.swoConfig.decoders.map((dec): SWODecoderConfig => {
                const decAny = dec as any;
                if (dec.type === "advanced" && decAny.decoder && !path.isAbsolute(decAny.decoder)) {
                    decAny.decoder = path.normalize(path.join(args.cwd, decAny.decoder));
                }
                return dec;
            });
        }

        if (args.rttConfig && args.rttConfig.decoders) {
            args.rttConfig.decoders = args.rttConfig.decoders.map((dec: any) => {
                if (dec.type === "advanced" && dec.decoder && !path.isAbsolute(dec.decoder)) {
                    dec.decoder = path.normalize(path.join(args.cwd, dec.decoder));
                }
                return dec as RTTCommonDecoderOpts;
            });
        }
        if (args.chainedConfigurations && args.chainedConfigurations.enabled && args.chainedConfigurations.launches) {
            for (const config of args.chainedConfigurations.launches) {
                let folder = config.folder || args.cwd || process.cwd();
                if (!path.isAbsolute(folder)) {
                    folder = path.join(args.cwd || process.cwd(), folder);
                }
                folder = path.normalize(folder).replace(/\\/g, "/");
                while (folder.length > 1 && folder.endsWith("/") && !folder.endsWith(":/")) {
                    folder = folder.substring(0, folder.length - 1);
                }
                config.folder = folder;
            }
        }

        return args;
    }

    private launchAttachInit(args: ConfigurationArguments) {
        this.args = this.normalizeArguments(args);
        this.seedAvoidPorts();
        this.setupLogging();
        // We need go create the server session here now that args are normalized. In the ctor,
        // args are not available just had to keep the ts-compiler happy
        this.serverSession = new GDBServerSession(this);
        this.serverSession.serverController.on("event", this.serverControllerEvent.bind(this));
        this.rttTcpServer.on("event", this.serverControllerEvent.bind(this));
    }

    /**
     * A port reservation is a live socket, so it cannot be held for the whole session -- the
     * gdb-server has to bind it. The frontend closes that gap: it collects the ports of every
     * live session (including the other cores of a multi-core group, whose ports the first core
     * reserves up front) and hands them to us as `pvtAvoidPorts`. Those ports stay off-limits
     * until the whole session group is gone.
     *
     * When debugging this extension we run in server mode, serving multiple debug sessions from
     * one process, so clear whatever a previous session left behind and trust only the frontend.
     */
    private seedAvoidPorts() {
        TcpPortScanner.AvoidPorts.clear();
        for (const p of this.args.pvtAvoidPorts || []) {
            TcpPortScanner.AvoidPorts.add(p);
        }
    }

    /** Memoised so the fallback is reported once; see `rttEngineChoice`. */
    private rttChoiceCache: "builtin-rust" | "builtin-typescript" | null | undefined;

    /**
     * Which built-in RTT engine this session uses, or `null` when no built-in engine runs.
     *
     * **This does not decide anything.** `resolveRttEngine` already did, in the config resolver,
     * where everything the choice depends on lives. This reads the result and checks the one thing
     * the resolver asserted rather than observed -- that a session which is not `servertype:
     * "external"` really does have a Probe Agent.
     *
     * Kept as an assertion rather than a fallback on purpose. Silently substituting here would make
     * this a second decider, and two deciders drifting is what once attached a second GDB connection
     * to probe-rs, which permits one and refused it.
     *
     * Asked at two points in the launch sequence -- deciding whether a live GDB is needed at all,
     * and later starting whichever engine won -- so it is memoised from the first call, which
     * happens after the proxy client exists.
     */
    private rttEngineChoice(): "builtin-rust" | "builtin-typescript" | null {
        if (this.rttChoiceCache === undefined) {
            const cfg = this.args.rttConfig;
            if (cfg?.pvtEngineNote) {
                this.handleMsg(Stderr, `WARNING: built-in RTT is using the debug adapter's engine -- ${cfg.pvtEngineNote}\n`);
            }
            if (!rttBuiltinServes(cfg)) {
                this.rttChoiceCache = null;
            } else if (cfg.engine === "builtin-typescript") {
                this.rttChoiceCache = "builtin-typescript";
            } else if (!this.serverSession?.proxy) {
                // The resolver ruled out the known no-Agent case, so reaching here means a session
                // that should have had one does not. Reported rather than worked around: it is the
                // kind of thing we want to hear about.
                this.handleMsg(Stderr, "ERROR: built-in RTT needs the Probe Agent and this session has none. RTT is disabled. Please report this.\n");
                cfg.enabled = false;
                this.rttChoiceCache = null;
            } else {
                this.rttChoiceCache = "builtin-rust";
            }
        }
        return this.rttChoiceCache;
    }

    /** True when something in this session needs the second, live-watch GDB connection. */
    private needsLiveGdb(): boolean {
        // The Agent's RTT engine reads target memory over the multiplexed gdb connection and has no
        // use for a live GDB. Only the adapter's own engine does.
        return !!this.args.liveWatch?.enabled || this.rttEngineChoice() === "builtin-typescript";
    }

    private postInitComplete(): Promise<void> {
        return new Promise(async (resolve) => {
            const choice = this.rttEngineChoice();
            // Read *after* `rttEngineChoice()`, which clears `enabled` when an explicit engine could
            // not be honoured. Reading it first would start an engine the session has just refused.
            const rttConfig = rttBuiltinServes(this.args.rttConfig) ? this.args.rttConfig : null;

            // The Agent's engine reads target memory over the multiplexed RSP connection, so it has
            // no need of the live GDB the debug adapter's engine polls through. This is still the
            // right *moment* to start -- symbols are loaded, so the control block address is known,
            // and the target is about to run -- but the dependency is gone, so it does not wait.
            if (choice === "builtin-rust" && rttConfig) {
                const proxy = this.serverSession!.proxy!;
                this.rttProxyBridge = new RttProxyBridge(this, proxy);
                try {
                    await this.rttProxyBridge.start(this.rttTcpServer, rttConfig);
                } catch (e) {
                    // Not fatal, and not silently downgraded either: whatever went wrong here would
                    // very likely go wrong for the other engine too, and starting both is the one
                    // thing that must never happen -- each keeps its own read pointer and they would
                    // corrupt the channel between them.
                    this.rttProxyBridge = null;
                    this.handleMsg(Stderr, `ERROR: Failed to start Agent-side RTT: ${formatThrown(e)}\n`);
                }
            }

            const doBuiltinRtt = !!rttConfig && choice === "builtin-typescript";
            const doStart = this.needsLiveGdb();
            if (doStart) {
                this.liveWatchMonitor
                    .requestLiveCapability()
                    .then(async () => {
                        if (doBuiltinRtt) {
                            try {
                                await this.rttManager.start(this.rttTcpServer);
                            } catch (e) {
                                this.handleMsg(Stderr, `ERROR: Failed to start built-in RTT support: ${formatThrown(e)}\n`);
                            }
                        }
                    })
                    .catch((e) => {
                        // Deliberately not reported. By the time this runs the launch path has already
                        // awaited the same (idempotent) call, and a failure was reported once by the
                        // monitor itself. This catch exists to keep the rejection handled.
                        if (this.args.debugFlags.anyFlags) {
                            this.handleMsg(Stdout, `Live GDB unavailable (already reported): ${formatThrown(e)}\n`);
                        }
                    });
            }
            // The disassmbly adapter relies on target info for various things like source mappings,
            // so we need to wait for it to be initialized before we can use the disassembly adapter.
            // It should have been started by the time we get here, but just in case, we wait for it
            // to be initialized before initializing the disassembly adapter. Disassmbly is very low
            // priority, so it doesn't matter if it is delayed a bit.
            try {
                await TargetInfo.Instance?.initialize();
                this.disassemblyAdapter?.initialize();
                this.disassemblyAdapterNew?.initialize();
            } catch (e) {
                this.handleMsg(Stderr, `ERROR: Failed to initialize target info and disassembly adapter: ${formatThrown(e)}\n`);
            }
            resolve();
        });
    }

    private async launchAttachRequest(response: DebugProtocol.LaunchResponse, noDebug: boolean): Promise<void> {
        let sentResponse = false;
        const finishWithError = (message: string) => {
            if (!sentResponse) {
                sentResponse = true;
                this.handleErrResponse(response, message);
            }
        };
        try {
            // this.on("configurationDone", async () => {
            //     await this.postInitlizedEvent();
            // });
            // First line of the session, and deliberately so: it names the processes this session is
            // actually made of, which is the question every "my change did not take effect" hunt
            // starts from. See `session-identity.ts` for the three that cost an evening.
            GDBDebugSession.sessionsServed++;
            this.handleMsg(
                Stdout,
                adapterIdentityLine({
                    version: pkgJsonVersion,
                    build: gitCommitHash,
                    pid: process.pid,
                    uptimeSec: process.uptime(),
                    sessionCount: GDBDebugSession.sessionsServed,
                }) + " Usage info: https://mcu-debug.github.io/mcu-debug/",
            );
            if (this.args.debugFlags.anyFlags) {
                this.handleMsg(Stdout, "Debug Flags Enabled. launch.json after processing by VSCode and MCU-Debug:\n");
                const jsonStr = JSON.stringify(this.args, null, 2);
                this.handleMsg(Stdout, jsonStr + "\n");
            }

            const showTimes = this.args.debugFlags.timestamps || this.args.debugFlags.gdbTraces;
            const reportTime = (stage: string) => {
                if (showTimes) {
                    this.handleMsg(Stdout, `Debug Time: ${stage} - ${Date.now() - this.timeStart} ms\n`);
                }
            };
            this.getSymbolAndLoadCommands();
            // Go ahead and start loading symbols in parallel to gdb and gdb server startup
            const loadSymbolsPromise = this.loadSymbols();
            const startServerPromise = this.startServer();
            // startServerPromise may reject while we're still awaiting startGdb() below (e.g. gdb-server exits
            // quickly). Attach a no-op handler immediately so Node.js doesn't fire unhandledRejection during that
            // window. The actual error is still caught by the try/catch around `await startServerPromise` below.
            void startServerPromise.catch(() => {});

            // Question? Should we supress all running/stopped events until we are fully started? VSCode can
            // easily get confused if we send stopped/running events too early
            // this.handleRunning(); // Assume we are running at the beginning, so VSCode doesn't send any requests too early
            try {
                await this.startGdb();
            } catch (e) {
                const msg = "\nMake sure that the GDB executable is installed correctly and can be run from command line.\n";
                return finishWithError(`Failed to start GDB: ${formatThrown(e)}${msg}`);
            }
            reportTime("GDB Ready");
            const gdbPreConnectPromise = this.sendCommandsWithWait(this.gdbPreConnectInitCommands);
            try {
                await startServerPromise;
            } catch (e) {
                const msg = "\nMake sure that the GDB server is configured correctly. See 'MCU Debug -> gdb-server' tab for details.\n";
                return finishWithError(`Failed to start debug server(${this.args.servertype ?? "unknown"}): ${formatThrown(e)}${msg}`);
            }
            reportTime("GDB Server Ready");
            await gdbPreConnectPromise;

            // if SWO launch was requested by the server controller, we wait for it to connect before starting actual debug
            await this.swoLaunchPromise;

            // This is the last of the place where ports are allocated
            this.sendEvent(new GenericCustomEvent("post-start-server", this.args)); // if SWO launch was requested by the server controller, we wait for it to connect before starting actual debug

            // Let gdb connect to the server
            await this.sendCommandsWithWait(this.getConnectCommands()); // Can throw
            this.sendEvent(new GenericCustomEvent("post-connect-server", this.args)); // if SWO launch was requested by the server controller, we wait for it to connect before starting actual debug
            // Once connected, we can initialize arch details, this is as early as possible to ensure that any architecture-specific settings are correctly applied
            const tInfo = new TargetInfo(this.gdbInstance, this);
            await tInfo.initialize();

            // Attach the live-watch GDB here, and nowhere else. This is the earliest point at which
            // both hazards of a second GDB connection are absent, and the only one where we can
            // prove it rather than hope:
            //
            //  * The target is halted, because *we* just halted it. The last target-touching
            //    command in getConnectCommandsPre() is our own `-target-select`, which cannot
            //    succeed unless the core is halted -- GDB reads registers on connect, and registers
            //    are unreadable while the core runs. Everything after it in that set is symbol
            //    loading, which never touches the target, and a user cannot pre-empt us with a
            //    connect of their own because the port number is allocated at random.
            //    preLaunch/preAttach commands run *before* the connect, so they cannot have
            //    resumed anything either.
            //  * No breakpoints exist yet, so the wipe that OpenOCD performs on every new GDB
            //    connection discards nothing. Attaching later would not be safe on this count:
            //    postLaunch/postAttach commands legitimately run past a bootloader using a
            //    temporary breakpoint, and our connect would wipe whatever is still installed.
            //    Later still -- after InitializedEvent -- it would wipe the user's own breakpoints.
            //
            // Flashing and `monitor reset halt` happen after this, with the live GDB attached, and
            // that is fine: OpenOCD forwards only GDB_HALT and HALTED to a connection's event
            // handler, and GDB_HALT is filtered by that connection's own frontend_state, so a
            // secondary that has never resumed is sent nothing at all.
            //
            // Awaited on purpose: this used to start inside postInitComplete() without being waited
            // for, which left it racing VS Code's breakpoints. requestLiveCapability() is
            // idempotent -- it guards on startInvoked and returns at once once connected -- so the
            // call still in postInitComplete() costs nothing and continues to serve clients that
            // register lazily.
            if (this.needsLiveGdb()) {
                // Bounded, and quiet about a failure. A live watch that cannot attach has already
                // said so itself, in terms that name the cause -- reporting it again here is how one
                // root cause turns into three messages. The bound is the backstop for a promise that
                // never settles at all, which on this path is a session that never starts; that case
                // is the only one worth a line, because nothing else can report it.
                const attached = await Promise.race([
                    this.liveWatchMonitor
                        .requestLiveCapability()
                        .then(() => "attached" as const)
                        .catch(() => "failed" as const),
                    new Promise<"timeout">((resolve) => {
                        const t = setTimeout(() => resolve("timeout"), LIVE_WATCH_ATTACH_TIMEOUT_MS);
                        t.unref?.();
                    }),
                ]);
                if (attached === "timeout") {
                    this.handleMsg(Stderr, `WARNING: live watch did not attach within ${LIVE_WATCH_ATTACH_TIMEOUT_MS}ms; continuing without it. Please report this.\n`);
                }
            }

            // Get the disassembly adapter initialized, wait for it to finish asynchronously
            await this.sendCommandsWithWait(this.getConnectCommandsPost()); // Can throw

            // Zero the RTT search id **before** anything starts looking for it, and awaited, because
            // `postInitComplete()` below is deliberately not. It starts the Agent's RTT engine, which
            // finds a control block within a millisecond -- and on a launch the id it finds is the
            // *previous* run's, because the block lives in `.data` and SRAM survives a reset. The
            // server-RTT path clears inside `rttCommands()`, which is issued far later from
            // `runSessionModeCommands()`; that is late enough for the server and much too late for us.
            //
            // **This placement depends on the core still being halted here**, which is what makes the
            // clear safe: zeroing the block after startup has copied `.data` over it destroys a valid
            // one that the firmware never rewrites, and RTT is dead for the session. `launchCommands()`
            // ends halted on both servers that implement this -- OpenOCD with `monitor reset halt`,
            // J-Link with `monitor reset`, which resets *and halts* per SEGGER's GDB Server
            // documentation. ST-LINK, probe-rs and pyOCD are unverified on this point -- if one of
            // them leaves the core running here, the clear lands after `.data` has been copied and
            // destroys a block the firmware will never rewrite.
            const clearRtt = RTTServerHelper.clearSearchCommands(this.args);
            if (clearRtt.length > 0) {
                try {
                    await this.sendCommandsWithWait(clearRtt);
                } catch (e) {
                    // Not fatal: a stale block costs a burst of `Invalid` errors and possibly some
                    // garbage at the top of the terminal, which is worse than this warning and much
                    // better than failing the session over it.
                    this.handleMsg(Stderr, `WARNING: could not clear the RTT search id; RTT may report errors at startup. ${formatThrown(e)}\n`);
                }
            }

            const postInitPromise = this.postInitComplete();

            this.serverSession.serverController.debuggerLaunchStarted(this);

            // Post connect, target info should be available

            reportTime("GDB Init Commands Sent");
            // Let client know we are done with the launch/attach request and ready.
            if (!sentResponse) {
                sentResponse = true;
            } else {
                this.handleMsg(Stderr, "mcu-debug: Internal Error? launch/attach response already sent.\n");
            }
            this.sendResponse(response);

            // At this point, the program image should have been loaded, gdb and the server are connected
            // and we are ready to go. However, the program may be running depending on the session mode and settings
            // So, we now inform VSCode that the debugger has started. It will in turn set breakpoints, etc.
            this.sendEvent(new InitializedEvent()); // This is when we tell that the debugger has really started

            // After the above, VSCode will set various kinds of breakpoints, watchpoints, etc. When all those things
            // happen, it will finally send a configDone request and now everything should be stable
            this.sendEvent(new GenericCustomEvent("post-start-gdb", this.args));

            // Serial ports are not opened from here any more. Clients open them before they launch the
            // adapter, so the ports attach before the target runs and no output is lost.

            // Wait for configurationDone before running postStartServer()/runSessionModeCommands().
            // After InitializedEvent, the client sends its initial set*Breakpoints requests and then
            // configurationDone. Running postStartSessionCommands (e.g. `stepi`) concurrently with
            // those requests races BreakpointManager.executeWhileStopped() while the target is briefly
            // running, turning a single step into an interrupt + continue.
            if (!this.configurationDone && !this.endSession) {
                await new Promise<void>((resolve) => {
                    const onDone = () => {
                        this.off("configurationDone", onDone);
                        this.off("sessionEnding", onDone);
                        resolve();
                    };
                    this.once("configurationDone", onDone);
                    this.once("sessionEnding", onDone);
                });
            }
            if (this.endSession) {
                return;
            }

            await this.postStartServer();

            // Following can be deferred to configurationDone
            await loadSymbolsPromise;
            if (this.debugHelperPromise) {
                try {
                    await this.debugHelperPromise;
                } catch (e) {
                    this.handleMsg(Stderr, `WARNING: Debug helper initialization failed. Please report this issue. Debugging may still work ${e}\n`);
                }
            }
            this.gdbInstance.currentCommandTimeout = GdbInstance.DefaultCommandTimeout;
            reportTime("Ready for full debugging");
            await postInitPromise;
            this.sendEvent(new PostInitializedEvent(this.args));
        } catch (e) {
            return finishWithError(`Launch/Attach request failed: ${formatThrown(e)}`);
        }
    }

    private debugHelperPromise: Promise<void> | null = null;
    private async loadSymbols(): Promise<void> {
        try {
            const execs: SymbolFile[] = this.args.symbolFiles || [defSymbolFile(this.args.executable)];
            this.debugHelperPromise = this.debugHelper.initialize(execs);
            if (RustDebugHelperEnabled) {
                this.symbolTable.initialize(execs);
            } else {
                await this.symbolTable.loadSymbols();
            }
            const rttConfig = this.args.rttConfig;
            if (rttConfig?.enabled) {
                const symName = this.symbolTable.rttSymbolName;
                if (!rttConfig.address) {
                    rttConfig.address = "auto";
                }
                if (rttConfig.address === "auto") {
                    try {
                        let rttAddress: string | undefined = undefined;
                        if (RustDebugHelperEnabled) {
                            await withTimeout(5000, this.debugHelper.rttSymbolReady);
                            rttAddress = this.debugHelper.rttSymbolAddress ?? undefined;
                            if (!rttAddress) {
                                throw new Error("RTT symbol address not found by debug helper in entire symbol table. Make sure _SEGGER_RTT symbol is present (not optimized out)");
                            }
                        } else {
                            const rttSym = this.symbolTable.getGlobalOrStaticVarByName(symName);
                            if (!rttSym) {
                                rttConfig.enabled = false;
                                throw new Error(`Could not find symbol '${symName}' in executable. ` + "Make sure you compile/link with debug ON or you can specify your own RTT address\n");
                            } else {
                                rttAddress = formatAddress(rttSym!.address);
                            }
                        }

                        rttConfig.address = rttAddress;
                        const searchStr = rttConfig.searchId || "SEGGER RTT";
                        rttConfig.searchSize = Math.max(rttConfig.searchSize || 0, searchStr.length);
                        rttConfig.searchId = searchStr;
                        rttConfig.clearSearch = rttConfig.clearSearch === undefined ? true : rttConfig.clearSearch;
                    } catch (e) {
                        this.handleMsg(Stderr, `WARNING: Debug helper getRTTAddress failed. RTT address auto-detection may not work. Please report this issue. ${e}\n`);
                    }
                }
            }
        } catch (e) {
            this.handleMsg(Stderr, `WARNING: Loading symbols failed. Please report this issue. Debugging may still work ${e}\n`);
        }
    }

    private async startGdb(): Promise<void> {
        const gdbPath = this.getGdbPath();
        const gdbArgs = ["-q", "--interpreter=mi3", ...(this.args.debuggerArgs || [])];
        this.gdbInstance.debugFlags = this.args.debugFlags ?? this.gdbInstance.debugFlags ?? {};
        this.handleMsg(GdbEventNames.Stdout, `mcu-debug: Starting GDB: ${gdbPath} ${gdbArgs.join(" ")}\n`);
        this.subscribeToGdbEvents();
        await this.gdbInstance.start(gdbPath, gdbArgs, this.args.cwd, this.getGdbStartCommands());
    }

    private async startServer(): Promise<void> {
        try {
            const mode = this.args.pvtSessionMode;
            this.serverSession.on("server-exited", (code, signal) => {
                const msg = `GDB Server exited unexpectedly with code ${code} signal ${signal}`;
                this.handleMsg(Stderr, msg + "\n");
                this.sendTerminatedEvent();
            });
            await this.serverSession.startServer(); // Can throw
        } catch (e) {
            throw e;
        }
    }

    private async postStartServer(): Promise<void> {
        if (this.isRunning()) {
            // We should not be running here, unless the user did something in the post-launch/attach commands
            this.suppressStoppedEvents = false;
            this.handleMsg(Stderr, "mcu-debug: Target is running after initial connection commands. Skipping session mode commands.\n");
            return;
        }
        await this.runSessionModeCommands();
    }

    private symPostConnectInitCommands: string[] = [];
    private gdbPreConnectInitCommands: string[] = [];
    private getSymbolAndLoadCommands(): void {
        const loadFiles = this.args.loadFiles;
        let isLoaded = false;
        if (this.args.symbolFiles) {
            // If you just used 'add-symbol-file' debugging works but RTOS detection fails
            // for most debuggers.
            for (const symF of this.args.symbolFiles) {
                const offset = symF.offset !== undefined ? `-o ${formatAddress(parseAddrVal(symF.offset))}"` : "";
                let otherArgs = symF.textaddress !== undefined ? ` ${formatAddress(parseAddrVal(symF.textaddress))}"` : "";
                for (const section of symF.sections) {
                    otherArgs += ` -s ${section.name} ${formatAddress(parseAddrVal(section.address))}`;
                }
                const cmd = `add-symbol-file \\"${symF.file}\\" ${offset} ${otherArgs}`.trimEnd();
                this.symPostConnectInitCommands.push(`interpreter-exec console "${cmd}"`);
            }
            if (this.symPostConnectInitCommands.length === 0) {
                this.handleMsg(Stderr, 'mcu-debug: GDB may not start since there were no files with symbols in "symbolFiles?\n');
            }
            this.gdbPreConnectInitCommands.push(...this.symPostConnectInitCommands);
            this.symPostConnectInitCommands = [];
        } else if (!loadFiles && this.args.executable) {
            this.gdbPreConnectInitCommands.push(`file-exec-and-symbols "${this.args.executable}"`);
            isLoaded = true;
        }
        if (!isLoaded && !loadFiles && this.args.executable) {
            this.args.loadFiles = [this.args.executable];
        }
    }

    public getServerConnectCommands() {
        // server init commands simply makes a tcp connection. It should not halt
        // the program. After the connection is established, we should load all the
        // symbols -- especially before a halt
        const cmds: string[] = [
            // 'interpreter-exec console "set debug remote 1"',
            ...(this.serverSession.serverController.connectCommands() || []),
            ...this.symPostConnectInitCommands,
        ];
        return cmds;
    }

    protected getConnectCommands(): string[] {
        const commands: string[] = [];
        commands.push(...(this.args.preConnectCommands?.map(COMMAND_MAP) ?? []));

        commands.push(...this.getServerConnectCommands());

        if (this.args.pvtSessionMode === SessionMode.Attach) {
            commands.push(...(this.args.preAttachCommands?.map(COMMAND_MAP) ?? []));
        } else {
            commands.push(...(this.args.preLaunchCommands?.map(COMMAND_MAP) ?? []));
        }

        return commands;
    }

    protected getConnectCommandsPost(): string[] {
        const commands: string[] = [];
        if (this.args.pvtSessionMode === SessionMode.Attach) {
            const attachCommands = this.args.overrideAttachCommands != null ? this.args.overrideAttachCommands.map(COMMAND_MAP) : this.serverSession.serverController.attachCommands();
            commands.push(...attachCommands);
            commands.push(...(this.args.postAttachCommands?.map(COMMAND_MAP) ?? []));
        } else {
            const launchCommands = this.args.overrideLaunchCommands != null ? this.args.overrideLaunchCommands.map(COMMAND_MAP) : this.serverSession.serverController.launchCommands();
            commands.push(...launchCommands);
            commands.push(...(this.args.postLaunchCommands?.map(COMMAND_MAP) ?? []));
        }
        return commands;
    }

    /**
     * Continue the target once it is safe to do so.
     *
     * The `configurationDone === false` guard is defensive: `launchOrAttachRequest` already awaits
     * `configurationDone` before calling `postStartServer()` / `runSessionModeCommands()`, and
     * `doResetDevice()` only runs after initialization has completed.
     */
    protected async sendContinueWhenPossible(): Promise<void> {
        return new Promise<void>(async (resolve, reject) => {
            const tryContinue = async () => {
                try {
                    this.continuing = true;
                    await this.gdbMiCommands.sendContinue(undefined);
                } catch (e) {
                    this.handleMsg(Stderr, `mcu-debug: Failed to send continue command: ${formatThrown(e)}\n`);
                }
            };
            if (this.configurationDone === false) {
                this.once("configurationDone", async () => {
                    resolve();
                    if (!this.isRunning()) {
                        await tryContinue();
                    }
                });
            } else if (this.isRunning()) {
                resolve();
            } else {
                resolve();
                await tryContinue();
            }
        });
    }

    /**
     * Finalize session startup or reset once the target is halted and ready to run.
     *
     * Preconditions:
     * - `configurationDone` has already been received (`launchOrAttachRequest` waits for it after
     *   sending `InitializedEvent` and before calling `postStartServer()`; `doResetDevice()` runs
     *   only on an already-initialized session).
     * - Because `SeqDebugSession` serializes client requests until each responds, all initial
     *   `set*Breakpoints` requests have already completed while the target was stopped — avoiding
     *   extra interrupt/continue round-trips.
     *
     * Runs SWO/RTT setup, sets the temporary `runToEntryPoint` breakpoint (when configured),
     * executes `postStartSessionCommands` / `postResetSessionCommands` (waiting for target state
     * to settle if any were provided), and then either continues or flushes registers and reports
     * the stopped state to the client.
     */
    protected async runSessionModeCommands(): Promise<void> {
        let commands: string[] = [];
        let needsContinue = false;
        const isReset = this.args.pvtSessionMode === SessionMode.Reset;
        const isLaunch = this.args.pvtSessionMode === SessionMode.Launch;
        let needsDelay = false;
        let stateChanged = 0;

        try {
            const swoRttCommands = this.serverSession.serverController.swoAndRTTCommands();
            await this.sendCommandsWithWait(swoRttCommands);
            this.serverSession.serverController.debuggerLaunchCompleted();
        } catch (e) {
            const msg = `SWO/RTT Initialization failed: ${formatThrown(e)}`;
            this.handleMsg(Stderr, msg);
            this.sendEvent(new GenericCustomEvent("popup", { type: "error", message: msg }));
        }

        // Unified Logic
        if (isLaunch || isReset) {
            if (this.args.noDebug) {
                // No Debug -> Always Continue
                needsContinue = true;
            } else if (this.args.runToEntryPoint) {
                // Run to Entry Point -> Set Breakpoint. breakAfterReset is ignored in this case, we always want to run to
                // the entry point and stop there, even if breakAfterReset is false. This mimics cortex-debug's behavior
                commands = [`-break-insert -t ${this.args.runToEntryPoint}`];
                const cmds = isReset ? (this.args.postResetSessionCommands?.map(COMMAND_MAP) ?? []) : (this.args.postStartSessionCommands?.map(COMMAND_MAP) ?? []);
                commands.push(...cmds);
                needsContinue = true;
                needsDelay = cmds.length > 0;
            } else {
                // Standard Debug
                // If breakAfterReset is true -> Stay Stopped (needsContinue = false)
                // If breakAfterReset is false -> Continue
                const cmds = isReset ? (this.args.postResetSessionCommands?.map(COMMAND_MAP) ?? []) : (this.args.postStartSessionCommands?.map(COMMAND_MAP) ?? []);
                commands.push(...cmds);
                needsContinue = !this.args.breakAfterReset;
                needsDelay = cmds.length > 0;
            }
        } else if (this.args.pvtSessionMode === SessionMode.Attach) {
            // ATTACH LOGIC
            if (this.args.noDebug) {
                needsContinue = true;
            } else {
                // Standard Attach -> We usually expect to be halted to allow setting breakpoints etc.
                // TODO: If we implement "Non-Intrusive Attach", this would be true (continue)
                // AND we would verify we didn't send a halt command.
                needsContinue = false;
            }
        }

        const onRunning = () => {
            if (this.args.debugFlags.anyFlags) {
                this.handleMsg(Stderr, `mcu-debug: State changed to running after during post Start/Reset session commands\n`);
            }
            stateChanged++;
        };
        const onStopped = () => {
            if (this.args.debugFlags.anyFlags) {
                this.handleMsg(Stderr, `mcu-debug: State changed to stopped after during post Start/Reset session commands\n`);
            }
            stateChanged--;
        };
        if (needsDelay) {
            // If there are commands in postStart/ResetSessionCommands, they can change the state of
            // the debugger and some things like step/stepi may need a longer wait to complete.
            this.gdbInstance.on("running", onRunning);
            this.gdbInstance.on("stopped", onStopped);
        }

        try {
            try {
                await this.sendCommandsWithWait(commands);
            } catch (e) {
                this.handleMsg(Stderr, `mcu-debug: Warning: Failed to run post start session commands (e.g. runToEntryPoint): ${formatThrown(e)}\n`);
            }

            if (needsDelay) {
                await new Promise((resolve) => setTimeout(resolve, 200)); // Small delay to allow GDB & gdb-server to process commands
                if (stateChanged !== 0 || this.isRunning()) {
                    if (this.args.debugFlags.anyFlags) {
                        this.handleMsg(Stderr, `mcu-debug: Waiting additional time for Start/Reset session commands to complete\n`);
                    }
                    let delay = 0;
                    // Wait until stateChanged becomes 0 and target settles or we reach the maximum delay
                    while (delay < 1000 && (stateChanged !== 0 || this.isRunning())) {
                        await new Promise((resolve) => setTimeout(resolve, 100));
                        delay += 100;
                    }
                }
            }
        } finally {
            if (needsDelay) {
                this.gdbInstance.off("running", onRunning);
                this.gdbInstance.off("stopped", onStopped);
            }
            this.suppressStoppedEvents = false;
        }
        if (needsContinue) {
            this.sendContinueWhenPossible().catch((e) => {
                this.handleMsg(Stderr, `mcu-debug: Failed to continue after session mode commands: ${formatThrown(e)}\n`);
            });
            return;
        }
        try {
            await this.gdbMiCommands.sendFlushRegs();
        } catch (e) {
            this.handleMsg(Stderr, `mcu-debug: Warning: Failed to flush registers before sending stopped event: ${formatThrown(e)}\n`);
        }
        if (!this.isRunning()) {
            // VSCode still thinks we are running although, we should be stopped at entry point
            // The GdbMiInstance has the true status and if it is not running, we send a stopped event
            // Also, users custom commands may have messed with the session state, so we ensure we
            // notify VSCode of the stopped state here.
            this.stopEvent(undefined, "Reset");
        } else {
            // Send the following to ensure VSCode knows we are running. Now everyone shuld be in sync
            // The gdbInstance has the true status.
            this.handleRunningInternal();
        }
    }

    protected sendCommandsWithWait(cmds: string[]): Promise<void> {
        return new Promise<void>(async (resolve, reject) => {
            for (const cmd of cmds) {
                try {
                    await this.gdbInstance!.sendCommand(cmd);
                } catch (e) {
                    reject(new Error(`Failed to send start command to GDB: ${cmd}\nError: ${formatThrown(e)}`));
                    return;
                }
            }
            resolve();
        });
    }

    protected subscribeToGdbEvents() {
        this.gdbInstance.on("quit", this.quitEvent.bind(this));
        this.gdbInstance.on("exited-normally", this.quitEvent.bind(this));
        this.gdbInstance.on("stopped", this.stopEvent.bind(this));
        this.gdbInstance.on("breakpoint-deleted", this.handleBreakpointDeleted.bind(this));
        this.gdbInstance.on("msg", this.handleMsg.bind(this));
        this.gdbInstance.on("gdb-result", this.handleGdbResult.bind(this));
        this.gdbInstance.on("breakpoint", this.handleBreakpoint.bind(this));
        this.gdbInstance.on("watchpoint", this.handleWatchpoint.bind(this, "hit"));
        this.gdbInstance.on("watchpoint-scope", this.handleWatchpoint.bind(this, "scope"));
        this.gdbInstance.on("step-end", this.handleBreak.bind(this));
        this.gdbInstance.on("step-out-end", this.handleBreak.bind(this));
        this.gdbInstance.on("signal-stop", this.handlePause.bind(this));
        this.gdbInstance.on("running", this.handleRunning.bind(this));
        this.gdbInstance.on("continue-failed", this.handleContinueFailed.bind(this));
        this.gdbInstance.on("thread-created", this.handleThreadCreated.bind(this));
        this.gdbInstance.on("thread-exited", this.handleThreadExited.bind(this));
        this.gdbInstance.on("thread-selected", this.handleThreadSelected.bind(this));
        this.gdbInstance.on("thread-group-exited", this.handleThreadGroupExited.bind(this));
    }

    quitEvent() {
        if (!this.restarting) {
            this.sendTerminatedEvent();
        }
    }

    private sentTerminatedEvent: boolean = false;
    sendTerminatedEvent() {
        if (!this.sentTerminatedEvent) {
            this.handleMsg(Stderr, "mcu-debug: Debug session ended.\n");
            this.sendEvent(new TerminatedEvent());
            this.sentTerminatedEvent = true;
        }
    }

    // Unlike in cortex-debug, we get the thread info here before sending the stop event
    // Sometimes we get interrupted by other requests, so we store the latest thread info
    // and use that when needed. This works for All-Stop mode only for now.
    private lastStoppedThreadId: number = 1;

    async stopEvent(record: GdbMiRecord | undefined, reason?: string) {
        this.lastStoppedThreadId = record ? parseInt((record.result as any)["thread-id"] ?? "1") : 1;
        this.lastThreadsInfo = parseStoppedThreadInfo(record);
        if (this.isStoppedEventSuppressed()) {
            return;
        }
        let doNotify = !this.args.noDebug;
        switch (reason) {
            case "entry":
                doNotify = false;
                break;
            case "exited":
            case "exited-normally":
                this.quitEvent();
                return;
            default:
        }
        this.notifyStopped(reason ?? "breakpoint", doNotify, true);
    }

    private notifyStopped(reason: string, doVSCode: boolean, doCustom: boolean) {
        const threadId = this.lastStoppedThreadId;
        if (doVSCode) {
            const ev: DebugProtocol.StoppedEvent = {
                type: "event",
                seq: 0,
                event: "stopped",
                body: {
                    reason: reason || "breakpoint",
                    threadId: threadId,
                    allThreadsStopped: true,
                },
            };
            if (this.args.debugFlags.gdbTraces) {
                this.handleMsg(Stderr, "gdb-mi.status = stopped sent to VSCode\n");
            }
            this.sendEvent(ev);
        }
        if (doCustom) {
            this.sendEvent(new CustomStoppedEvent(reason ?? "breakpoint", threadId));
        }
    }

    handleBreakpointDeleted() {
        // throw new Error("Not yet implemented");
    }
    handleBreakpoint() {
        // throw new Error("Not yet implemented");
    }
    handleWatchpoint(type: string) {
        // throw new Error("Not yet implemented");
    }
    handleBreak() {
        // throw new Error("Not yet implemented");
    }
    handlePause() {
        // Nothing special to do here. Handled by general stop event
    }

    handleRunning() {
        // This is called from outside when we send a continue command
        this.continuing = false;
        this.handleRunningInternal();
    }

    handleRunningInternal() {
        const threadId = this.lastThreadsInfo?.currentThreadId || 1;
        const ev: DebugProtocol.ContinuedEvent = {
            type: "event",
            seq: 0,
            event: "continued",
            body: {
                threadId: threadId,
                allThreadsContinued: true,
            },
        };
        if (this.args.debugFlags.gdbTraces) {
            this.handleMsg(Stderr, "gdb-mi.status = running sent to VSCode\n");
        }
        this.sendEvent(ev);
        ev.event = "custom-continued";
        this.sendEvent(ev);
    }

    private async clearForContinue() {
        await this.varManager.clearForContinue();
        // this.lastThreadsInfo = null;
    }

    handleContinueFailed() {
        throw new Error("Not yet implemented");
    }

    createThreadEvent(id: string, reason: "started" | "exited" | "selected"): DebugProtocol.ThreadEvent {
        const ev: DebugProtocol.ThreadEvent = {
            type: "event",
            seq: 0,
            event: "thread",
            body: {
                reason: reason,
                threadId: parseInt(id, 10),
            },
        };
        return ev;
    }
    handleThreadCreated(record: GdbMiRecord) {
        if (record && record.result && (record.result as any).id !== undefined) {
            const id = (record.result as any).id;
            if (id) {
                this.sendEvent(this.createThreadEvent(id, "started"));
            }
        }
    }
    handleThreadExited(record: GdbMiRecord) {
        if (record && record.result && (record.result as any).id !== undefined) {
            const id = (record.result as any).id;
            if (id) {
                this.sendEvent(this.createThreadEvent(id, "exited"));
            }
        }
    }
    handleThreadSelected(record: GdbMiRecord) {
        if (record && record.result && (record.result as any).id !== undefined) {
            const id = (record.result as any).id;
            if (id) {
                this.sendEvent(this.createThreadEvent(id, "selected"));
            }
            this.notifyFrameSelected(record);
        }
    }

    // gdb sends `=thread-selected,id="1",frame={level="1",func=...,file=...,line=...}` when a console
    // command (`up`, `down`, `frame N`, `thread N`) changes the selected frame. Only trusted while
    // stopped: thread events have been seen with ids that are not valid until the target stops.
    private notifyFrameSelected(record: GdbMiRecord) {
        if (this.isBusy()) {
            return;
        }
        const result = record.result as any;
        const threadId = parseInt(result?.id);
        const level = parseInt(result?.frame?.level);
        if (!Number.isInteger(threadId) || !Number.isInteger(level) || level < 0) {
            return;
        }
        const frameId = this.varManager.addFrameInfo(threadId, level, VariableScope.Local);
        const line = parseInt(result.frame.line);
        this.sendEvent(
            new CustomFrameSelectedEvent({
                threadId,
                level,
                frameId,
                func: result.frame.func,
                file: result.frame.file,
                line: Number.isInteger(line) ? line : undefined,
            }),
        );
    }
    handleThreadGroupExited() {
        // throw new Error("Not yet implemented");
    }

    private serverControllerEvent(event: DebugProtocol.Event) {
        if (event instanceof SWOConfigureEvent) {
            const { type, port } = (event as any).body;
            if (type === "socket") {
                this.swoLaunchPromise = new Promise<void>((resolve, reject) => {
                    const tm = 1000;
                    const timeout = setTimeout(() => {
                        if (!this.swoLaunched) {
                            const msg = `Timeout waiting for SWV TCP port ${port}: ${tm} ms. It may connect later, continue debugging...\n`;
                            this.handleMsg(Stderr, msg);
                        }
                        resolve();
                    }, tm);
                });
            }
        }

        this.sendEvent(event);
    }
}
