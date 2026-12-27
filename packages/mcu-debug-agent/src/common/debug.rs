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

/// Global debug flag settings
use std::sync::OnceLock;

static DEBUG_ENABLED: OnceLock<bool> = OnceLock::new();
static DEBUG_DISASM_ENABLED: OnceLock<bool> = OnceLock::new();
static FILE_LOG: OnceLock<Option<std::fs::File>> = OnceLock::new();

/// Initialize the debug flag. Must be called once at startup.
pub fn set_debug(enabled: bool) {
    DEBUG_ENABLED.set(enabled).ok();
}

/// Initialize the disassembly debug flag. Must be called once at startup.
pub fn set_debug_disasm(enabled: bool, elf_path: &str) {
    DEBUG_DISASM_ENABLED.set(enabled).ok();
    if enabled {
        let tmp_dir = std::env::temp_dir().join("mcu-debug");
        let elf_base_name = std::path::Path::new(elf_path)
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        let out_path = tmp_dir.join(elf_base_name.to_string() + ".disasm.log");
        std::fs::create_dir_all(&tmp_dir).ok();
        FILE_LOG.set(Some(std::fs::File::create(out_path).ok().unwrap())).ok();
        if !FILE_LOG.get().is_some() {
            eprintln!("Failed to create disassembly log file");
            DEBUG_DISASM_ENABLED.set(false).ok();
        }
    }
}

/// Check if debug mode is enabled
pub fn is_debug() -> bool {
    *DEBUG_ENABLED.get().unwrap_or(&false)
}

/// Check if disassembly debug mode is enabled
pub fn is_debug_disasm() -> bool {
    *DEBUG_DISASM_ENABLED.get().unwrap_or(&false)
}

/// Print debug message if debug mode is enabled
#[macro_export]
macro_rules! debug_println {
    ($($arg:tt)*) => {
        if $crate::common::debug::is_debug() {
            eprintln!($($arg)*);
        }
    };
}

/// Print debug message always (for important diagnostics)
#[macro_export]
macro_rules! info_println {
    ($($arg:tt)*) => {
        eprintln!($($arg)*);
    };
}

#[macro_export]
macro_rules! debug_disasm_println {
    ($($arg:tt)*) => {
        if $crate::common::debug::is_debug_disasm() && $crate::common::debug::FILE_LOG.get().is_some() {
            writeln!($crate::common::debug::FILE_LOG.get().unwrap().as_ref().unwrap(), $($arg)*).ok();
            $crate::common::debug::FILE_LOG.get().unwrap().as_ref().unwrap().flush().ok();
        }
    };
}
