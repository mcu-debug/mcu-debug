/*
 * Copyright (c) 2026 MCU-Debug Authors.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE-MIT file in the root directory of this source tree.
 */

/**
 * In this file we implement a new disassembly view that is more tightly integrated with the debug
 * helper's symbol information. The primary source of the disassembly is from objdumo which contains the
 * full disassembly with symbol information, and we will augment it with live information from the debug.
 * This especially concerns data intermixed with code, which is common in embedded firmware and can be
 * difficult to handle with a pure disassembly approach.
 *
 * The second issue is producing instructions backwards from the current PC. The DAP protocol's DisassembleRequest
 * requires backwards disassembly, and this not easyly done with a pure disassembly approach since we may not know
 * the instruction boundaries without disassembling from the start of the function or code section.
 *
 * There is one big drawback to this approach in that if you have dynamically generated code or self-modifying code,
 * the objdump disassembly may not match the actual code in memory. However, for typical embedded firmware this is
 * not a common case, and the benefits of having a more accurate and symbol-aware disassembly view outweigh this
 * drawback. Additionally, we can consider adding a "refresh" mechanism to update the disassembly view with live
 * information from the target if needed.
 *
 * In the future, we may want to consider implementing a hybrid approach where we use objdump for the initial disassembly
 * and then augment it with live information from the target, including dynamically disassembling code sections as needed.
 * This would allow us to handle cases where the code in memory differs from the objdump disassembly, while still
 * benefiting from the rich symbol information provided by objdump.
 *
 */

import { DebugProtocol } from "@vscode/debugprotocol";
import { GdbInstance } from "./gdb-mi/gdb-instance";
import { GDBDebugSession } from "./gdb-session";
import { SymbolInformation, SymbolTable, SymbolType, SymbolNode, MemoryRegion } from "./symbols";
import { TargetArchitecture, TargetInfo, TargetMemoryRegion, TargetMemoryRegions } from "./target-info";
import { formatAddress, formatAddress32, formatAddress64, parseAddress, parseAddressCleaned } from "../common/utils";
import { Stderr, Stdout } from "./gdb-mi/mi-types";
import { SortedArray } from "sorted-array-type";
import { start } from "node:repl";
import { DebugHelper } from "./helper";
import { InstrRange } from "./disassebly-gdb";
import { SerInstruction } from "@mcu-debug/shared/dasm-helper/SerInstruction";

let dasmFormatAddress = formatAddress32;

export interface InstrSize {
    minSize: number;
    maxSize: number;
    alignment: number;
}

interface ProtocolInstruction extends DebugProtocol.DisassembledInstruction {
    pvtAddress: bigint;
    pvtOpcodes?: string;
    pvtLength?: number;
    pvtIsData?: boolean;
}

export const InstructionSizes: Map<TargetArchitecture, InstrSize> = new Map([
    [TargetArchitecture.X86, { minSize: 1, maxSize: 15, alignment: 1 }],
    [TargetArchitecture.X64, { minSize: 1, maxSize: 15, alignment: 1 }],

    [TargetArchitecture.ARM, { minSize: 2, maxSize: 4, alignment: 2 }],
    [TargetArchitecture.ARM64, { minSize: 4, maxSize: 4, alignment: 4 }],

    [TargetArchitecture.RISCV, { minSize: 2, maxSize: 24, alignment: 2 }],
    [TargetArchitecture.RISCV64, { minSize: 4, maxSize: 24, alignment: 2 }],

    [TargetArchitecture.MIPS, { minSize: 4, maxSize: 4, alignment: 4 }],
    [TargetArchitecture.POWERPC, { minSize: 4, maxSize: 4, alignment: 4 }],
    [TargetArchitecture.V850, { minSize: 2, maxSize: 4, alignment: 2 }],
    [TargetArchitecture.XTENSA, { minSize: 1, maxSize: 16, alignment: 1 }], // variable length, average to 3
]);

// Implementation of disassembly adapter methods would go here
export class DisassemblyAdapterNew {
    private gdbInstance: GdbInstance;
    private debugHelper: DebugHelper;
    private instrInfo: InstrSize | undefined;

    // In the following two memory regions, neither is the actual memory of the device.
    public targetMemoryRegions: TargetMemoryRegions | undefined = undefined; // As defined by the target architecture
    public memoryRegions: MemoryRegion[] | undefined = undefined; // Actually retrieved from the executable

    debugDisassembly: boolean = false;
    constructor(private session: GDBDebugSession) {
        this.gdbInstance = session.gdbInstance;
        this.debugHelper = session.debugHelper;
    }

    // This should be called after the symbol table and the target info are initialized
    initialize() {
        const archType = TargetInfo.Instance!.getArchitectureType();
        this.instrInfo = InstructionSizes.get(archType);
        this.debugDisassembly = this.session.args.debugFlags?.debugDisassembly ?? false;
        this.targetMemoryRegions = TargetInfo.Instance!.getMemoryRegions();
        if (TargetInfo.Instance!.getPointerSize() === 8) {
            // 64-bit
            dasmFormatAddress = formatAddress64;
        } else {
            // 32-bit
            dasmFormatAddress = formatAddress32;
        }
        this.msg(`Disassembly adapter initialized for architecture ${TargetArchitecture[archType]}`);
    }

    private formatSym(symName: string, offset: number): string | undefined {
        if (!symName) {
            return undefined;
        }
        const nm = symName.length > 22 ? ".." + symName.substring(symName.length - 20) : symName;
        return `<${nm}+${offset}>`;
    }

    protected dMsg(msg: string): void {
        if (this.debugDisassembly) {
            this.session.handleMsg(Stdout, `[Disassembly] ${msg}\n`);
        }
    }
    protected msg(msg: string): void {
        this.session.handleMsg(Stdout, `[Disassembly] ${msg}\n`);
    }

    public async disassembleRequest(response: DebugProtocol.DisassembleResponse, args: DebugProtocol.DisassembleArguments): Promise<void> {
        if (false && this.session.isBusy()) {
            // Not sure this should be an error. But for now, we do this way, unttil we figure if gdb is okay with it
            this.session.handleErrResponse(response, "GDB/FW is busy, Cannot disassemble now");
            return;
        }
        try {
            await this.disassembleRequestInternal(response, args);
        } catch (err) {
            this.session.handleErrResponse(response, `Disassembly request failed: ${(err as Error).message}`);
        }
    }

    private async disassembleRequestInternal(response: DebugProtocol.DisassembleResponse, args: DebugProtocol.DisassembleArguments): Promise<void> {
        if (this.instrInfo === undefined) {
            throw new Error("Target architecture not supported for disassembly");
        }
        args.memoryReference = "0x" + parseAddressCleaned(args.memoryReference).toString(16); // ensure it's in hex format without 0x prefix, as expected by the debug helper

        const rsp = await this.debugHelper.disassemble(args);
        const funcTable = rsp.func_table;
        const fileTable = rsp.file_table;
        // We fake how VSCode displays disassembled instructions by combining opcode bytes and instruction text into a single string.
        // You have to give instructionBytes separately if you want VSCode to display them correctly.
        if (this.debugDisassembly) {
            this.session.handleMsg(Stderr, "Disassembling instructions from daHelper");
            this.session.handleMsg(Stderr, "File table: " + JSON.stringify(fileTable));
            this.session.handleMsg(Stderr, "Function table: " + JSON.stringify(funcTable));
        }
        let foundAnchor = false;
        const instrs = rsp.instructions.map((instr: SerInstruction, count: number) => {
            if (this.debugDisassembly) {
                this.session.handleMsg(Stderr, `${count + 1}: ` + JSON.stringify(instr));
                const currAddr = parseAddress("0x" + instr.a);
                if (currAddr === parseAddress(args.memoryReference) + BigInt(args.offset ?? 0)) {
                    foundAnchor = true;
                }
                if (count !== 0) {
                    const prev = rsp.instructions[count - 1];
                    if (prev.a && parseAddress("0x" + prev.a) > currAddr) {
                        this.session.handleMsg(Stderr, `Warning: instruction addresses out of order: prev=0x${prev.a}, curr=0x${instr.a}, different memory regions?`);
                    }
                }
            }
            const maxInstrBytes = 8 * 3 - 1;
            const formatInstrBytes = (b: string) => {
                if (!b) {
                    b = "";
                }
                // split bytes into pairs for readability
                b = b.match(/.{1,2}/g)?.join(" ") ?? "";
                return b.padEnd(maxInstrBytes);
            };
            const fName = funcTable[instr.f];
            const func = this.formatSym(fName, instr.o);
            const sl = typeof instr.sl === "number" && instr.sl >= 0 ? instr.sl : undefined;
            // If el and sl are separated by too many lines, we clamp el to be at most 8 lines after sl.
            const el = sl !== undefined && typeof instr.el === "number" && instr.el >= sl ? Math.min(instr.el, sl + 7) : undefined;
            const useInstr = formatInstrBytes(instr.b) + "  " + (instr.i ?? "");
            const pvtInstr: DebugProtocol.DisassembledInstruction = {
                // pvtAddress: parseAddress("0x" + instr.a),
                // pvtOpcodes: instr.b,
                // pvtIsData: instr.i.startsWith("."),
                address: dasmFormatAddress(parseAddress("0x" + instr.a)),
                instruction: useInstr,
                instructionBytes: func,
                // symbol: fName,
            };
            // Only output the fields that have info to cut down on bandwidth over the transport

            // If an instruction starts with a dot, it is something like ".word 0x12345678" which is actually data,
            // not an instruction, so we mark it as "invalid" for presentation hint to let the UI show it differently.
            // This is a heuristic, but it works for many common cases of data intermixed with code in embedded firmware.
            // The disassembler also uses a dumy instruction "<invalid instr>" for padding to satisfy the instructionCount
            if (!instr.i || instr.i.startsWith(".") || instr.i === "<invalid instr>") {
                pvtInstr.presentationHint = "invalid";
            }
            if (typeof instr.F === "number" && instr.F >= 0) {
                pvtInstr.location = { path: fileTable[instr.F] };
                if (sl !== undefined) {
                    pvtInstr.line = sl;
                    if (el !== undefined && el !== sl) {
                        pvtInstr.endLine = el;
                    }
                }
            }
            return pvtInstr;
        });

        if (this.debugDisassembly) {
            if (!foundAnchor && !args.instructionOffset) {
                // When there is an instructionOffset, it honestly might not part of the instructions returned
                this.session.handleMsg(Stderr, `Error: anchor instruction not found in disassembly window`);
            }
            if (instrs.length != args.instructionCount) {
                this.session.handleMsg(Stderr, `Error: expected ${args.instructionCount} instructions, but got ${instrs.length}`);
            }
            this.session.handleMsg(Stderr, `Dasm request: ${JSON.stringify(args)}`);
            let count = 1;
            for (const instr of instrs) {
                this.session.handleMsg(Stderr, `${count}: ` + JSON.stringify(instr));
                count++;
            }
        }

        response.body = {
            instructions: instrs,
        };
        this.session.sendResponse(response);
    }
}
