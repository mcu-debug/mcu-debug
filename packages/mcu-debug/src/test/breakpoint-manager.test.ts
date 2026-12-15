// Copyright (c) 2026 MCU-Debug Authors.
// SPDX-License-Identifier: Apache-2.0
//
// BreakpointManager pause-and-resume behaviour: empty requests must not interrupt a running
// target, concurrent requests must serialize instead of overlapping `-exec-interrupt`/`-exec-continue`,
// and suppression depth must always balance.

import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { DebugProtocol } from "@vscode/debugprotocol";

import { BreakpointManager } from "../adapter/breakpoints";
import type { GdbInstance } from "../adapter/gdb-mi/gdb-instance";
import type { GDBDebugSession } from "../adapter/gdb-session";

class FakeGdbInstance extends EventEmitter {
    public running: boolean;
    public commands: string[] = [];
    public failInterrupt = false;
    private nextBpId = 1;

    constructor(running: boolean) {
        super();
        this.running = running;
    }

    public IsRunning(): boolean {
        return this.running;
    }

    public async sendCommand(cmd: string): Promise<any> {
        this.commands.push(cmd);
        if (cmd === "-exec-interrupt") {
            if (this.failInterrupt) {
                throw new Error("interrupt failed");
            }
            // Simulate GDB asynchronously emitting *stopped after -exec-interrupt.
            setImmediate(() => {
                this.running = false;
                this.emit("stopped");
            });
            return { resultRecord: { result: {} } };
        }
        if (cmd === "-exec-continue") {
            this.running = true;
            return { resultRecord: { result: {} } };
        }
        if (cmd.startsWith("-break-insert ")) {
            const id = this.nextBpId++;
            return {
                resultRecord: {
                    result: {
                        bkpt: {
                            number: String(id),
                            line: "42",
                            address: "0x10002000",
                            addr: "0x10002000",
                            file: "main.c",
                            fullname: "/tmp/main.c",
                        },
                    },
                },
            };
        }
        if (cmd.startsWith("-break-watch ")) {
            const id = this.nextBpId++;
            return {
                resultRecord: {
                    result: {
                        wpt: { number: String(id) },
                    },
                },
            };
        }
        return { resultRecord: { result: {} } };
    }
}

class FakeGdbSession {
    public args = { hardwareBreakpoints: { require: false } };
    public suppressDepth = 0;
    public maxSuppressDepth = 0;
    public messages: string[] = [];

    public pushSuppressStoppedEvents(): void {
        this.suppressDepth++;
        if (this.suppressDepth > this.maxSuppressDepth) {
            this.maxSuppressDepth = this.suppressDepth;
        }
    }

    public popSuppressStoppedEvents(): void {
        this.suppressDepth--;
    }

    public handleMsg(_type: string, msg: string): void {
        this.messages.push(msg);
    }
}

function makeManager(running: boolean) {
    const gdb = new FakeGdbInstance(running);
    const session = new FakeGdbSession();
    const mgr = new BreakpointManager(gdb as unknown as GdbInstance, session as unknown as GDBDebugSession);
    return { gdb, session, mgr };
}

test("no-op breakpoint requests while running do not interrupt or continue the target", async () => {
    const { gdb, session, mgr } = makeManager(true);

    const srcResp = {} as DebugProtocol.SetBreakpointsResponse;
    await mgr.setBreakPointsRequest(srcResp, { source: { path: "/tmp/main.c" }, breakpoints: [] });
    assert.deepEqual(srcResp.body, { breakpoints: [] });

    const fnResp = {} as DebugProtocol.SetFunctionBreakpointsResponse;
    await mgr.setFunctionBreakPointsRequest(fnResp, { breakpoints: [] });
    assert.deepEqual(fnResp.body, { breakpoints: [] });

    const dataResp = {} as DebugProtocol.SetDataBreakpointsResponse;
    await mgr.setDataBreakPointsRequest(dataResp, { breakpoints: [] });
    assert.deepEqual(dataResp.body, { breakpoints: [] });

    const instrResp = {} as DebugProtocol.SetInstructionBreakpointsResponse;
    await mgr.setInstructionBreakPointsRequest(instrResp, { breakpoints: [] });
    assert.deepEqual(instrResp.body, { breakpoints: [] });

    assert.deepEqual(gdb.commands, []);
    assert.equal(session.maxSuppressDepth, 0);
    assert.equal(gdb.running, true);
});

test("setting a breakpoint while running pauses, inserts, resumes, and restores suppression", async () => {
    const { gdb, session, mgr } = makeManager(true);

    const resp = {} as DebugProtocol.SetFunctionBreakpointsResponse;
    await mgr.setFunctionBreakPointsRequest(resp, { breakpoints: [{ name: "main" }] });

    assert.equal(resp.body.breakpoints.length, 1);
    assert.equal(resp.body.breakpoints[0].verified, true);
    assert.deepEqual(gdb.commands, ["-exec-interrupt", '-break-insert --function "main"', "-exec-continue"]);
    assert.equal(session.maxSuppressDepth, 1);
    assert.equal(session.suppressDepth, 0);
    assert.equal(gdb.running, true);
});

test("concurrent add followed by clear serializes and deletes the newly added breakpoint", async () => {
    const { gdb, session, mgr } = makeManager(true);

    const addResp = {} as DebugProtocol.SetFunctionBreakpointsResponse;
    const clearResp = {} as DebugProtocol.SetFunctionBreakpointsResponse;

    await Promise.all([mgr.setFunctionBreakPointsRequest(addResp, { breakpoints: [{ name: "main" }] }), mgr.setFunctionBreakPointsRequest(clearResp, { breakpoints: [] })]);

    assert.deepEqual(gdb.commands, ["-exec-interrupt", '-break-insert --function "main"', "-exec-continue", "-exec-interrupt", "-break-delete 1", "-exec-continue"]);
    assert.equal(session.maxSuppressDepth, 1);
    assert.equal(session.suppressDepth, 0);
    assert.equal(gdb.running, true);
});

test("failed -exec-interrupt cleans up stopped listener and suppression depth", async () => {
    const { gdb, session, mgr } = makeManager(true);
    gdb.failInterrupt = true;

    const resp = {} as DebugProtocol.SetFunctionBreakpointsResponse;
    await assert.rejects(() => mgr.setFunctionBreakPointsRequest(resp, { breakpoints: [{ name: "main" }] }), /interrupt failed/);

    assert.equal(gdb.listenerCount("stopped"), 0);
    assert.equal(session.suppressDepth, 0);
    assert.deepEqual(gdb.commands, ["-exec-interrupt"]);
});
