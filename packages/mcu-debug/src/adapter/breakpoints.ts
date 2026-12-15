import { DebugProtocol } from "@vscode/debugprotocol";
import { GdbInstance } from "./gdb-mi/gdb-instance";
import { canonicalizePath } from "./servers/common";
import { GDBDebugSession } from "./gdb-session";
import { Stderr } from "./gdb-mi/mi-types";
import { parseAddress, parseAddressCleaned } from "../common/utils";

//
// TODO: Strategy for managing breakppints
//
// Source Breakpoints:
// For each source file, maintain a list of breakpoints set in that file. But first, we need a canonical
// way to identify source files. The source file path provided in the SetBreakpointsRequest may
// not match the path used by GDB (e.g., relative vs absolute paths, different drive letters on Windows, etc).
// We need to resolve the source file path to a canonical form (e.g., absolute path) before storing/retrieving
// breakpoints for that file.
//
// We remove any existing breakpoints in the file before setting new ones, as per the DAP spec. We then return
// the actual breakpoints set (which may differ from the requested ones, e.g., if a requested line has no
// executable code). We must set the verified flag for each breakppoint accordingly. The number one cause
// of failures for breakpoints is that there are no more breakpoints available in the target (e.g., limited
// hardware resources). We need to handle this gracefully and inform the user appropriately.
//
//  We also have to allow for forced HW breakpoints (e.g., for flash breakpoints on MCUs that also have code in RAM).
//
// Note: These breakpoints are have additional attributes such as condition, hit count, log message, etc. This may be trie
// for all kinds of breakpoints. But we can only do what GDB supports.
//
// Function Breakpoints:
// Similar to source breakpoints, but keyed by function name. We need to ensure that function names are

export class SourceBreakpoints {
    sourceFile: string;
    breakpoints: Map<number, DebugProtocol.SourceBreakpoint>;

    constructor(sourceFile: string) {
        this.sourceFile = sourceFile;
        this.breakpoints = new Map<number, DebugProtocol.SourceBreakpoint>();
    }
}

export class InstrBreakpoints {
    breakpoints: Map<number, DebugProtocol.InstructionBreakpoint>;

    constructor() {
        this.breakpoints = new Map<number, DebugProtocol.InstructionBreakpoint>();
    }
}

export class FunctionBreakpoints {
    breakpoints: Map<number, DebugProtocol.FunctionBreakpoint>;

    constructor() {
        this.breakpoints = new Map<number, DebugProtocol.FunctionBreakpoint>();
    }
}

export class DataBreakpoint {
    breakpoints: Map<number, DebugProtocol.DataBreakpoint>;
    constructor() {
        this.breakpoints = new Map<number, DebugProtocol.DataBreakpoint>();
    }
}
export class BreakpointManager {
    functionBreakpoints: FunctionBreakpoints;
    instrBreakpoints: InstrBreakpoints;
    fileBreakpoints: Map<string, SourceBreakpoints>;
    dataBreakpoints: DataBreakpoint;
    private pendingOp: Promise<void> = Promise.resolve();

    constructor(
        private gdbInstance: GdbInstance,
        private gdbSession: GDBDebugSession,
    ) {
        this.functionBreakpoints = new FunctionBreakpoints();
        this.fileBreakpoints = new Map<string, SourceBreakpoints>();
        this.dataBreakpoints = new DataBreakpoint();
        this.instrBreakpoints = new InstrBreakpoints();
    }

    /**
     * Executes an operation, stopping the target first if it's running.
     * Automatically resumes execution after the operation completes.
     *
     * Calls are serialized so concurrent DAP breakpoint requests cannot send overlapping
     * `-exec-interrupt` / `-exec-continue` pairs or race on `stopped` events. Checking
     * `hasWork()` inside the queue avoids interrupting the target for no-op requests
     * while still seeing breakpoints added by an earlier queued request.
     */
    private executeWhileStopped(hasWork: () => boolean, operation: () => Promise<void>): Promise<void> {
        const run = async (): Promise<void> => {
            if (!hasWork()) {
                return;
            }
            const wasRunning = this.gdbInstance.IsRunning();
            if (!wasRunning) {
                await operation();
                return;
            }
            this.gdbSession.pushSuppressStoppedEvents();
            let onStopped: (() => void) | undefined;
            try {
                const stoppedPromise = new Promise<void>((resolve, reject) => {
                    onStopped = async () => {
                        onStopped = undefined;
                        try {
                            await operation();
                            resolve();
                        } catch (err) {
                            reject(err);
                        }
                    };
                    this.gdbInstance.once("stopped", onStopped);
                });

                try {
                    await this.gdbInstance.sendCommand("-exec-interrupt");
                } catch (err) {
                    if (onStopped) {
                        this.gdbInstance.off("stopped", onStopped);
                        onStopped = undefined;
                    }
                    void stoppedPromise.catch(() => {});
                    throw err;
                }
                await stoppedPromise;
            } finally {
                try {
                    if (!this.gdbInstance.IsRunning()) {
                        await this.gdbInstance.sendCommand("-exec-continue");
                    }
                } finally {
                    this.gdbSession.popSuppressStoppedEvents();
                }
            }
        };

        const resultPromise = this.pendingOp.then(run, run);
        this.pendingOp = resultPromise.then(
            () => undefined,
            () => undefined,
        );
        return resultPromise;
    }

    /**
     *
     * @param hitCondition If it is >X, then we set a permanent bkpt with the hit count. Otherwise, we set a
     * temporary breakpoint so if it hits once, the breakpoint is then cleared
     * @returns one or more gdb breakpoint arguments wth no leading or trailing spaces
     */
    protected parseHitContion(hitCondition: string): string {
        let bkptArgs = "";
        const numRegex = /\d+/;
        hitCondition = hitCondition.trim();
        if (hitCondition) {
            // const match: RegExpExecArray | null = numRegex.exec(hitCondition.slice(1));
            if (hitCondition[0] === ">") {
                bkptArgs = "-i " + numRegex.exec(hitCondition.slice(1))?.[0];
            } else {
                const match: RegExpExecArray | null = numRegex.exec(hitCondition);
                if (match && match.length !== hitCondition.length) {
                    this.gdbSession.handleMsg(
                        Stderr,
                        "Unsupported break count expression: '" + hitCondition + "'. " + "Only supports 'X' for breaking once after X times or '>X' for ignoring the first X breaks",
                    );
                } else if (match && parseInt(match[0]) !== 0) {
                    bkptArgs = "-t -i " + parseInt(match[0]);
                }
            }
        }
        return bkptArgs;
    }

    public async setBreakPointsRequest(response: DebugProtocol.SetBreakpointsResponse, args: DebugProtocol.SetBreakpointsArguments, request?: DebugProtocol.Request): Promise<void> {
        const sourceFile = canonicalizePath(args.source.path!);
        response.body = { breakpoints: [] };
        await this.executeWhileStopped(
            () => (this.fileBreakpoints.get(sourceFile)?.breakpoints.size ?? 0) > 0 || (args.breakpoints?.length ?? 0) > 0,
            async () => {
                let fileBps = this.fileBreakpoints.get(sourceFile);
                if (fileBps) {
                    const toDelete: number[] = [];
                    for (const [id, bp] of fileBps.breakpoints) {
                        toDelete.push(id);
                    }
                    await this.deleteBreakpoints(toDelete);
                    fileBps.breakpoints.clear();
                } else {
                    fileBps = new SourceBreakpoints(sourceFile);
                }
                const promises: Promise<any>[] = [];
                for (const bp of args.breakpoints || []) {
                    // Prepopulate with unverified breakpoints
                    let isHwBp = false;
                    let args = `--source "${sourceFile}" --line ${bp.line}`;
                    if (bp.condition) {
                        args += ` -c "${escapeGdbString(bp.condition)}"`;
                    }
                    if (bp.hitCondition) {
                        args += ` ${this.parseHitContion(bp.hitCondition)}`;
                    }
                    if (this.gdbSession.args.hardwareBreakpoints?.require) {
                        isHwBp = true;
                        args += " -h";
                    }
                    const cmd = bp.logMessage ? "dprintf-insert" : "break-insert";
                    if (bp.logMessage) {
                        if (isHwBp) {
                            this.gdbSession.handleMsg(
                                Stderr,
                                `Warning: GDB does not support hardware dprintf breakpoints. Ignoring hardware breakpoint request for breakpoint at ${sourceFile}:${bp.line}\n`,
                            );
                        } else {
                            args += " " + bp.logMessage;
                        }
                    }
                    const p = this.gdbInstance.sendCommand(`-${cmd} ${args}`);
                    promises.push(p);
                }
                const bps: DebugProtocol.Breakpoint[] = [];
                let counter = 0;
                for (const p of promises) {
                    try {
                        const miOutput = await p;
                        const bp = args.breakpoints![counter];
                        const bpInfo = miOutput.resultRecord.result["bkpt"];
                        const actualLine = parseInt(bpInfo["line"]);
                        const bpId = parseInt(bpInfo["number"]);
                        const dbgBp: DebugProtocol.Breakpoint = {
                            id: bpId,
                            verified: true,
                            source: args.source,
                            line: actualLine,
                            instructionReference: bpInfo["address"],
                        };
                        bps.push(dbgBp);
                        bp.line = actualLine;
                        fileBps!.breakpoints.set(bpId, bp);
                    } catch (err: Error | any) {
                        const line = args.breakpoints ? args.breakpoints[counter].line : 0;
                        this.gdbSession.handleMsg(Stderr, `Error setting breakpoint ${sourceFile}:${line} ${err}`);
                        bps.push({
                            verified: false,
                            message: err.toString(),
                        } as DebugProtocol.Breakpoint);
                    }
                    counter++;
                }
                this.fileBreakpoints.set(sourceFile, fileBps);
                response.body = {
                    breakpoints: bps,
                };
            },
        );
    }

    public async setInstructionBreakPointsRequest(response: DebugProtocol.SetInstructionBreakpointsResponse, args: DebugProtocol.SetInstructionBreakpointsArguments): Promise<void> {
        response.body = { breakpoints: [] };
        await this.executeWhileStopped(
            () => this.instrBreakpoints.breakpoints.size > 0 || (args.breakpoints?.length ?? 0) > 0,
            async () => {
                const toDelete: number[] = [];
                for (const [id, bp] of this.instrBreakpoints.breakpoints) {
                    toDelete.push(id);
                }
                await this.deleteBreakpoints(toDelete);
                this.instrBreakpoints.breakpoints.clear();

                const promises: Promise<any>[] = [];
                for (const bp of args.breakpoints || []) {
                    const addr = parseAddressCleaned(bp.instructionReference) + BigInt(bp.offset ?? 0);
                    // Prepopulate with unverified breakpoints
                    let bkptArgs = "";
                    if (bp.condition) {
                        bkptArgs += `-c "${escapeGdbString(bp.condition)}" `;
                    }
                    if (bp.hitCondition) {
                        bkptArgs += `${this.parseHitContion(bp.hitCondition)} `;
                    }
                    if (this.gdbSession.args.hardwareBreakpoints?.require) {
                        bkptArgs += "-h ";
                    }
                    bkptArgs += `*0x${addr.toString(16)}`;
                    const p = this.gdbInstance.sendCommand(`-break-insert ${bkptArgs}`);
                    promises.push(p);
                }
                const bps: DebugProtocol.Breakpoint[] = [];
                let counter = 0;
                for (const p of promises) {
                    try {
                        const miOutput = await p;
                        const bp = args.breakpoints ? args.breakpoints[counter] : null;
                        const bpInfo = miOutput.resultRecord.result["bkpt"];
                        const bpId = parseInt(bpInfo["number"]);
                        const dbgBp: DebugProtocol.Breakpoint = {
                            id: bpId,
                            verified: true,
                            instructionReference: bpInfo["addr"] ?? bp?.instructionReference ?? undefined,
                        };
                        bps.push(dbgBp);
                        if (bp) {
                            this.instrBreakpoints.breakpoints.set(bpId, bp);
                        }
                    } catch (err: Error | any) {
                        const addr = args.breakpoints ? args.breakpoints[counter].instructionReference : "<unknown>";
                        this.gdbSession.handleMsg(Stderr, `Error setting instruction breakpoint ${addr}: ${err}`);
                        bps.push({
                            verified: false,
                            message: err.toString(),
                        } as DebugProtocol.Breakpoint);
                    }
                    counter++;
                }
                response.body = { breakpoints: bps };
            },
        );
    }

    public async setFunctionBreakPointsRequest(
        response: DebugProtocol.SetFunctionBreakpointsResponse,
        args: DebugProtocol.SetFunctionBreakpointsArguments,
        request?: DebugProtocol.Request,
    ): Promise<void> {
        response.body = { breakpoints: [] };
        await this.executeWhileStopped(
            () => this.functionBreakpoints.breakpoints.size > 0 || (args.breakpoints?.length ?? 0) > 0,
            async () => {
                const toDelete: number[] = [];
                for (const [id, bp] of this.functionBreakpoints.breakpoints) {
                    toDelete.push(id);
                }
                await this.deleteBreakpoints(toDelete);
                this.functionBreakpoints.breakpoints.clear();

                const promises: Promise<any>[] = [];
                for (const bp of args.breakpoints || []) {
                    // Prepopulate with unverified breakpoints
                    let bkptArgs = `--function "${bp.name}"`;
                    if (bp.condition) {
                        bkptArgs += ` -c "${escapeGdbString(bp.condition)}"`;
                    }
                    if (bp.hitCondition) {
                        bkptArgs += ` ${this.parseHitContion(bp.hitCondition)}`;
                    }
                    if (this.gdbSession.args.hardwareBreakpoints?.require) {
                        bkptArgs += " -h";
                    }
                    const p = this.gdbInstance.sendCommand(`-break-insert ${bkptArgs}`);
                    promises.push(p);
                }
                const bps: DebugProtocol.Breakpoint[] = [];
                let counter = 0;
                for (const p of promises) {
                    try {
                        const miOutput = await p;
                        const bp = args.breakpoints ? args.breakpoints[counter] : null;
                        const bpInfo = miOutput.resultRecord.result["bkpt"];
                        const actualLine = parseInt(bpInfo["line"]);
                        const bpId = parseInt(bpInfo["number"]);
                        const dbgBp: DebugProtocol.Breakpoint = {
                            id: bpId,
                            verified: true,
                            source: {
                                name: bpInfo["file"] || bpInfo["fullname"],
                                path: bpInfo["fullname"] || bpInfo["file"],
                            } as DebugProtocol.Source,
                            line: actualLine,
                            instructionReference: bpInfo["addr"],
                        };
                        bps.push(dbgBp);
                        if (bp) {
                            this.functionBreakpoints.breakpoints.set(bpId, bp);
                        }
                    } catch (err: Error | any) {
                        const name = args.breakpoints ? args.breakpoints[counter].name : "<unknown>";
                        this.gdbSession.handleMsg(Stderr, `Error setting function breakpoint ${name}: ${err}`);
                        bps.push({
                            verified: false,
                            message: err.toString(),
                        } as DebugProtocol.Breakpoint);
                    }
                    counter++;
                }
                response.body = { breakpoints: bps };
            },
        );
    }

    async setDataBreakPointsRequest(response: DebugProtocol.SetDataBreakpointsResponse, args: DebugProtocol.SetDataBreakpointsArguments): Promise<void> {
        response.body = { breakpoints: [] };
        await this.executeWhileStopped(
            () => this.dataBreakpoints.breakpoints.size > 0 || (args.breakpoints?.length ?? 0) > 0,
            async () => {
                const toDelete: number[] = [];
                for (const [id, bp] of this.dataBreakpoints.breakpoints) {
                    toDelete.push(id);
                }
                await this.deleteBreakpoints(toDelete);
                this.dataBreakpoints.breakpoints.clear();

                const promises: Promise<any>[] = [];
                for (const bp of args.breakpoints || []) {
                    const aType = bp.accessType === "read" ? "-r" : bp.accessType === "readWrite" ? "-a" : "";
                    let bkptArgs = ` ${aType}`;
                    /**
                * These options have to set separately as GDB MI does not parse them correctly
                if (bp.condition) {
                    bkptArgs += ` -c "${escapeGdbString(bp.condition)}"`;
                }
                */
                    const p = this.gdbInstance.sendCommand(`-break-watch ${bkptArgs} "${bp.dataId}"`);
                    promises.push(p);
                }
                const bps: DebugProtocol.Breakpoint[] = [];
                let counter = 0;
                for (const p of promises) {
                    try {
                        const miOutput = await p;
                        const bp = args.breakpoints ? args.breakpoints[counter] : null;
                        const result = miOutput.resultRecord.result;
                        let bpId = -1;
                        for (const key of Object.keys(result)) {
                            if (key.endsWith("wpt")) {
                                const bpInfo = result[key];
                                bpId = parseInt(bpInfo["number"]);
                                break;
                            }
                        }
                        if (bpId === -1) {
                            throw new Error(`Could not find breakpoint information returned from GDB ${miOutput}`);
                        }
                        const dbgBp: DebugProtocol.Breakpoint = {
                            id: bpId,
                            verified: true,
                        };
                        bps.push(dbgBp);
                        if (bp) {
                            this.dataBreakpoints.breakpoints.set(bpId, bp);
                        }
                    } catch (err: Error | any) {
                        const dataId = args.breakpoints ? args.breakpoints[counter].dataId : "<unknown>";
                        this.gdbSession.handleMsg(Stderr, `Error setting data breakpoint for ${dataId}: ${err}`);
                        bps.push({
                            verified: false,
                            message: err.toString(),
                        } as DebugProtocol.Breakpoint);
                    }
                    counter++;
                }
                response.body = {
                    breakpoints: bps,
                };
            },
        );
    }

    public async deleteBreakpoints(list: number[]): Promise<void> {
        try {
            if (list.length === 0) {
                return;
            }
            await this.gdbInstance.sendCommand(`-break-delete ${list.join(" ")}`);
        } catch (err: Error | any) {
            throw new Error(`Error deleting old breakpoints, so new ones can be set: ${err}`);
        }
    }
    public async deleteAllBreakpoints(): Promise<void> {
        try {
            await this.gdbInstance.sendCommand("-break-delete");
        } catch (err: Error | any) {
            throw new Error(`Error deleting old breakpoints, so new ones can be set: ${err}`);
        }
    }
}

export function escapeGdbString(str: string): string {
    return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}
