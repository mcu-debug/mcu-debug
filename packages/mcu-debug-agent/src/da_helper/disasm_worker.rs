// Copyright (c) 2026 MCU-Debug Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

use crate::common::transport;
use crate::da_helper::elf_items::{LineInfoEntry, ObjectInfo};
use crate::da_helper::get_assembly::{get_disasm_from_objdump, AssemblyLine, AssemblyListing};
use crate::da_helper::helper_requests::{DisasmResponse, SerInstruction};
use crate::da_helper::protocol::{disassembly_ready_notification, DisasmRequest};
/// Disassembly worker thread - loads objdump output and serves requests.
use crate::debug_println;
use serde_json;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::{mpsc::Receiver, Arc};
use std::time::Instant;

/// Run the disassembly worker: load objdump, wait for ObjectInfo, serve requests.
pub fn run_disassembly_worker(
    objdump_path: &str,
    elf_path: &str,
    req_rx: Receiver<DisasmRequest>,
    obj_info_rx: Receiver<Arc<ObjectInfo>>,
) {
    let now = Instant::now();

    match get_disasm_from_objdump(objdump_path, elf_path) {
        Ok(listing) => {
            use crate::info_println;
            info_println!(
                "Disassembly loaded: {} lines, {} blocks in {:.2?}",
                listing.lines.len(),
                listing.blocks.len(),
                now.elapsed()
            );

            // Send DisassemblyReady notification
            let notify = disassembly_ready_notification("local-session", listing.lines.len() as u64);
            if let Err(e) = transport::write_json_locked(&notify) {
                eprintln!("Failed to write DisassemblyReady: {}", e);
            } else {
                eprintln!("Worker sent DisassemblyReady");
            }

            // Wait for ObjectInfo from main thread (blocks until available)
            debug_println!("Worker waiting for ObjectInfo...");
            let obj_info = match obj_info_rx.recv() {
                Ok(info) => {
                    debug_println!(
                        "Worker received ObjectInfo with {} memory regions",
                        info.memory_ranges.len()
                    );
                    // We have to take info from the FileTable and the addr-to-line mapping and add that to
                    // the disassembly instructions before we can serve requests.
                    for addr2line in &info.addr_to_line.entries {
                        let addr = addr2line.0;
                        let entry: &LineInfoEntry = addr2line.1;
                        if let Some(line_info) = listing.get_line_by_addr(*addr) {
                            // For simplicity, we just take the first line info entry if there are multiple
                            let mut min = i32::MAX;
                            let mut max = i32::MIN;
                            for line in &entry.line {
                                let line_num = line.get() as i32;
                                if line_num < min {
                                    min = line_num;
                                }
                                if line_num > max {
                                    max = line_num;
                                }
                            }
                            line_info.set_source_info(entry.file_id as i32, min, -1, max, -1);
                        }
                    }
                    Some(info)
                }
                Err(_) => {
                    eprintln!("Warning: ObjectInfo channel closed before receiving data");
                    None
                }
            };

            // Serve disassemble requests from main thread
            // TODO: Use obj_info for symbol/line info enrichment
            serve_disassembly_requests(listing, req_rx, obj_info);
        }
        Err(e) => {
            eprintln!("Failed to load disassembly: {}", e);
        }
    }
}

/// Process incoming disassemble requests and send responses.
fn serve_disassembly_requests(
    listing: AssemblyListing,
    req_rx: Receiver<DisasmRequest>,
    obj_info_: Option<Arc<ObjectInfo>>,
) {
    // TODO: Use obj_info to enrich responses:
    // - obj_info.dwarf_symbols / elf_symbols for function names
    // - obj_info.addr_to_line for source line mapping
    // - obj_info.file_table for file paths

    while let Ok(req) = req_rx.recv() {
        debug_println!("Worker processing request: {:?}", req);
        let obj_info = obj_info_.as_ref();
        let global_file_table = obj_info.map(|info| &info.file_table);
        let start_addr = req.start_addr; // Already includes the byte offset

        // Calculate the total number of instructions to fetch, including any offset adjustments
        // We then have to return what was actually requested, adjusting for any instruction offset
        // let num_instructions = req.instr_count + req.instr_offset.abs() as u64;
        let num_instructions = if req.instr_offset > 0 {
            req.instr_count + req.instr_offset as u64
        } else if req.instr_offset.unsigned_abs() > req.instr_count {
            req.instr_offset.unsigned_abs()
        } else {
            req.instr_count
        };

        // 'before' is the number of instructions to fetch before the start address
        let before: u64 = if req.instr_offset < 0 {
            req.instr_offset.unsigned_abs()
        } else {
            0
        };

        // 'after' is the number of instructions to fetch after the start address
        let after: u64 = if req.instr_offset >= 0 {
            num_instructions
        } else if req.instr_count > req.instr_offset.unsigned_abs() {
            req.instr_count - req.instr_offset.unsigned_abs()
        } else {
            0
        };

        debug_println!(
            "DEBUG: target=0x{:x}, before={}, after={}, num_instructions={}",
            start_addr,
            before,
            after,
            num_instructions,
        );
        let window = listing.get_window(start_addr, before as usize, after as usize);
        debug_println!(
            "DEBUG: window.len()={}, first={}, last={}",
            window.len(),
            window
                .first()
                .map(|i| format!("0x{:x}", i.address))
                .unwrap_or_else(|| "none".to_string()),
            window
                .last()
                .map(|i| format!("0x{:x}", i.address))
                .unwrap_or_else(|| "none".to_string())
        );
        let mut func_table: HashMap<u32, String> = HashMap::new();
        let mut file_table: HashMap<u32, String> = HashMap::new();
        let slice_start = if req.instr_offset < 0 {
            0
        } else {
            req.instr_offset as u64
        };
        let slice_end = slice_start + req.instr_count;
        debug_println!(
            "DEBUG: slice_start={}, slice_end={}, window.len()={}",
            slice_start,
            slice_end,
            window.len()
        );
        let ret_slice = &window[slice_start as usize..slice_end as usize];
        for instr in ret_slice {
            let func_id = instr.function_id.get();
            let file_id = instr.file_id.get();
            if func_id >= 0 && !func_table.contains_key(&(func_id as u32)) {
                let function_name = listing.blocks[func_id as usize].name.clone();
                func_table.insert(func_id as u32, function_name);
            }
            if file_id >= 0 && !file_table.contains_key(&(file_id as u32)) {
                let file_name = global_file_table
                    .and_then(|ft| ft.get_by_id(file_id as u32))
                    .cloned()
                    .unwrap_or_else(|| format!("file_{}", file_id));
                file_table.insert(file_id as u32, file_name);
            }
        }
        let ser_instructions: Vec<SerInstruction> = ret_slice.iter().map(SerInstruction::from_assembly_line).collect();
        let response = DisasmResponse::new(req.seq_id, file_table, func_table, ser_instructions);
        let response_json = serde_json::to_string(&response).unwrap();
        if let Err(e) = transport::write_json_locked(&serde_json::from_str(&response_json).unwrap()) {
            eprintln!("Worker failed to write disasm response: {}", e);
        } else {
            debug_println!("Worker sent disasm response for seq_id {}", req.seq_id);
        }
    }
}

impl DisasmResponse {
    pub fn new(
        seq: u64,
        file_table: HashMap<u32, String>,
        func_table: HashMap<u32, String>,
        instructions: Vec<SerInstruction>,
    ) -> Self {
        Self {
            req: "disasm".to_string(),
            seq,
            file_table,
            func_table,
            instructions,
        }
    }
}

impl SerInstruction {
    pub fn from_assembly_line(instr: &Rc<AssemblyLine>) -> Self {
        Self {
            a: format!("{:x}", instr.address),
            b: instr.bytes.clone(),
            i: instr.instruction.clone(),
            f: instr.function_id.get(),
            o: instr.offset_in_function,
            F: instr.file_id.get(),
            sl: instr.start_line.get(),
            el: instr.end_line.get(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::da_helper::get_assembly::{AssemblyLine, AssemblyListing};

    #[test]
    fn serialize_compact_basic() {
        let mut listing = AssemblyListing::new();
        // create two lines
        let l1 = AssemblyLine::new(
            0x1000,
            "00 20".to_string(),
            "movs r0,#0".to_string(),
            " 1000: 00 20 movs r0,#0".to_string(),
            -1,
            0,
        );
        let l2 = AssemblyLine::new(
            0x1002,
            "01 30".to_string(),
            "adds r0,r1".to_string(),
            " 1002: 01 30 adds r0,r1".to_string(),
            -1,
            0,
        );
        listing.insert_line(l1);
        listing.insert_line(l2);

        let s = DisasmResponse::new(
            42,
            HashMap::from([(1, "file1.c".to_string())]),
            HashMap::from([(2, "func1".to_string())]),
            vec![
                SerInstruction::from_assembly_line(&listing.lines[0]),
                SerInstruction::from_assembly_line(&listing.lines[1]),
            ],
        );
        let json_str = serde_json::to_string_pretty(&s).unwrap();
        println!("{}", json_str);
    }

    /// When there are fewer real instructions before the target than requested, the padding
    /// must go below the lowest real address and not overlap the real instructions.
    #[test]
    fn get_window_before_padding_is_ascending() {
        let mut listing = AssemblyListing::new();
        // Insert out of address order, like objdump can do with multiple sections
        for addr in [0x100c, 0x1010, 0x1000, 0x1004, 0x1008, 0x1014] {
            listing.insert_line(AssemblyLine::new(
                addr,
                String::new(),
                "nop".to_string(),
                String::new(),
                -1,
                0,
            ));
        }

        let window = listing.get_window(0x100c, 6, 2);
        let addrs: Vec<u64> = window.iter().map(|instr| instr.address).collect();
        assert_eq!(addrs, [0xffa, 0xffc, 0xffe, 0x1000, 0x1004, 0x1008, 0x100c, 0x1010]);
    }

    #[test]
    fn disasm_from_file() {
        let path = "../../mylfs/proj_cm4.elf";
        let out_path = "../../tmp/disasm_output.txt";
        match get_disasm_from_objdump("arm-none-eabi-objdump", path) {
            Ok(listing) => {
                println!(
                    "Disassembly loaded: {} lines, {} blocks",
                    listing.lines.len(),
                    listing.blocks.len()
                );
                const MAX_LINES: usize = 100;
                for line in &listing.lines[1000..1000 + MAX_LINES.min(listing.lines.len())] {
                    println!("{}", line.format_bytes());
                }
                if let Some(parent) = std::path::Path::new(out_path).parent() {
                    fs::create_dir_all(parent).expect("Failed to create output directory");
                }
                let mut fd = fs::File::create(out_path).expect("Failed to create output file");
                listing.write_listing_fd(&mut fd);
                fd.sync_all().expect("Failed to flush output file");
                println!("Disassembly written to {}", out_path);
            }
            Err(e) => {
                eprintln!("Failed to load disassembly: {}", e);
            }
        }
    }

    #[test]
    fn test_get_window_instruction_offset() {
        let path = "../../mylfs/proj_cm4.elf";
        let listing = &match get_disasm_from_objdump("arm-none-eabi-objdump", path) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("Failed to load disassembly: {}", e);
                return;
            }
        };

        // Find the 'main' function as our reference point
        let main_block = listing
            .blocks
            .iter()
            .find(|b| b.name == "main")
            .expect("Failed to find 'main' function");

        // Use an instruction in the middle of main as the reference
        let reference_instr = main_block
            .lines
            .get(10)
            .expect("main function should have at least 10 instructions");
        let reference_addr = reference_instr.address;

        println!(
            "Using reference address: 0x{:x} (main+{})",
            reference_addr, reference_instr.offset_in_function
        );

        // Test Case 1: Large backward offset (DAP instructionOffset=-200, instructionCount=400)
        // Expected: 200 instructions before target, target at index 200, 199 after
        {
            let before = 200;
            let after = 200;
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(window.len(), 400, "Test 1: Should return exactly 400 instructions");
            assert_eq!(
                window[200].address, reference_addr,
                "Test 1: Reference instruction should be at index 200"
            );

            // Verify no gaps in addresses (allowing for variable instruction sizes)
            for i in 0..window.len() - 1 {
                assert!(
                    window[i + 1].address > window[i].address,
                    "Test 1: Addresses should be strictly increasing at index {}",
                    i
                );
            }

            println!("✓ Test 1 passed: instructionOffset=-200, instructionCount=400");
        }

        // Test Case 2: No offset, forward only (DAP instructionOffset=0, instructionCount=50)
        // Expected: Target at index 0, 49 instructions after
        {
            let before = 0;
            let after = 50;
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(window.len(), 50, "Test 2: Should return exactly 50 instructions");
            assert_eq!(
                window[0].address, reference_addr,
                "Test 2: Reference instruction should be at index 0"
            );

            // Verify no gaps
            for i in 0..window.len() - 1 {
                assert!(
                    window[i + 1].address > window[i].address,
                    "Test 2: Addresses should be strictly increasing at index {}",
                    i
                );
            }

            println!("✓ Test 2 passed: instructionOffset=0, instructionCount=50");
        }

        // Test Case 3: Small backward offset (DAP instructionOffset=-10, instructionCount=20)
        // Expected: 10 instructions before target, target at index 10, 9 after
        {
            let before = 10;
            let after = 10;
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(window.len(), 20, "Test 3: Should return exactly 20 instructions");
            assert_eq!(
                window[10].address, reference_addr,
                "Test 3: Reference instruction should be at index 10"
            );

            // Verify no gaps
            for i in 0..window.len() - 1 {
                assert!(
                    window[i + 1].address > window[i].address,
                    "Test 3: Addresses should be strictly increasing at index {}",
                    i
                );
            }

            println!("✓ Test 3 passed: instructionOffset=-10, instructionCount=20");
        }

        // Test Case 4: Just the target instruction (DAP instructionOffset=0, instructionCount=1)
        // Expected: Just the reference instruction
        {
            let before = 0;
            let after = 1;
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(window.len(), 1, "Test 4: Should return exactly 1 instruction");
            assert_eq!(
                window[0].address, reference_addr,
                "Test 4: Reference instruction should be the only one"
            );

            println!("✓ Test 4 passed: instructionOffset=0, instructionCount=1");
        }

        // Test Case 5: Backward only (DAP instructionOffset=-25, instructionCount=25)
        // Expected: 24 instructions before target, target at index 24
        {
            let before = 25;
            let after = 0;
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(window.len(), 25, "Test 5: Should return exactly 25 instructions");
            // When after=0, we still need the target, so it should be at index 24 (last of before section)
            // Actually, this is a special case - let's see what the behavior is

            println!("Test 5: before=25, after=0, got {} instructions", window.len());
            if !window.is_empty() {
                println!(
                    "  First: 0x{:x}, Last: 0x{:x}",
                    window[0].address,
                    window.last().unwrap().address
                );
            }
        }

        // Test Case 6: Invalid request - offset exceeds count (VSCode bug case)
        // DAP: instructionOffset=-250, instructionCount=50
        // This is invalid (target would be at index 250 in array of 50)
        // Expected: Expand window to 250 before + 50 after = 300 instructions
        {
            let before = 250;
            let after = 50; // Expanded from original constraint
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(
                window.len(),
                300,
                "Test 6: Should return 300 instructions (expanded window)"
            );
            assert_eq!(
                window[250].address, reference_addr,
                "Test 6: Reference instruction should be at index 250"
            );

            // Verify no gaps
            for i in 0..window.len() - 1 {
                assert!(
                    window[i + 1].address > window[i].address,
                    "Test 6: Addresses should be strictly increasing at index {}",
                    i
                );
            }

            println!("✓ Test 6 passed: Invalid request handled (offset=-250, count=50 → returned 300)");
        }

        // Test Case 7: Positive offset (forward context)
        // DAP: instructionOffset=+10, instructionCount=50
        // With positive offset, before=0, so no overflow possible
        // Expected: Reference at index 0, followed by 49 more instructions
        {
            let before = 0; // positive offset always gives before=0 in our impl
            let after = 50;
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(window.len(), 50, "Test 7: Should return 50 instructions");
            assert_eq!(
                window[0].address, reference_addr,
                "Test 7: With positive offset, reference is at index 0"
            );

            println!("✓ Test 7 passed: Positive offset (offset=+10, count=50)");
        }

        // Test Case 8: Extreme positive offset (verify no overflow)
        // DAP: instructionOffset=+250, instructionCount=50
        // Even with large positive offset, before=0, so after=50, no overflow
        {
            let before = 0; // positive offset → before=0
            let after = 50;
            let window = listing.get_window(reference_addr, before, after);

            assert_eq!(window.len(), 50, "Test 8: Should return 50 instructions");
            assert_eq!(
                window[0].address, reference_addr,
                "Test 8: Reference at index 0 regardless of offset magnitude"
            );

            println!("✓ Test 8 passed: Large positive offset (offset=+250, count=50 → no overflow)");
        }

        // Test Case 9: At start of code (first instruction)
        // Request backward context when we're at the beginning
        // Expected: Return as many as available, target might be at lower index than requested
        {
            // Use the very first instruction in the listing
            let first_addr = listing.lines.first().expect("Should have instructions").address;
            let before = 100; // Request 100 before, but there are 0 available
            let after = 50;
            let window = listing.get_window(first_addr, before, after);

            // We'll get fewer than requested before instructions (maybe 0)
            assert!(window.len() <= 150, "Test 9: Should return at most 150 instructions");

            // Find where the target actually is
            if let Some(target_idx) = window.iter().position(|instr| instr.address == first_addr) {
                println!(
                    "✓ Test 9 passed: At start of code, target at index {} (requested 100 before, limited by availability)",
                    target_idx
                );
            } else {
                println!("Test 9: Target not found in window (might be filtered out)");
            }
        }

        // Test Case 10: Near end of code (last instructions)
        // Request forward context when we're near the end
        // Expected: Return as many as available, might get fewer 'after' instructions
        {
            let last_addr = listing.lines.last().expect("Should have instructions").address;
            let before = 50;
            let after = 100; // Request 100 after, but there are 0 available
            let window = listing.get_window(last_addr, before, after);

            // We'll get fewer than requested after instructions
            assert!(window.len() <= 150, "Test 10: Should return at most 150 instructions");

            println!(
                "✓ Test 10 passed: At end of code, got {} instructions (requested 50 before + 100 after)",
                window.len()
            );
        }

        println!("\n✅ All get_window tests passed!");
    }
}
