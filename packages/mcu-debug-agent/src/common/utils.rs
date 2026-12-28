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

use std::env;
use std::path::Path;
use urlencoding::decode;

pub fn canonicalize_path(source_path: &str) -> String {
    let mut path_str = source_path.to_string();

    // 1. Handle file:// URIs
    if path_str.starts_with("file://") {
        let decoded = decode(&path_str[7..]).unwrap_or_else(|_| path_str[7..].into());
        path_str = decoded.into_owned();

        // On Windows, file:///C:/... becomes /C:/... so we need to strip the leading /
        if cfg!(windows) && path_str.starts_with('/') {
            // Check for /C:/ style
            if path_str.chars().nth(2) == Some(':') {
                path_str.remove(0);
            }
        }
    }

    // 2. Handle WSL mount paths (/mnt/c/... -> C:/...)
    if path_str.starts_with("/mnt/") {
        let parts: Vec<&str> = path_str.split('/').collect();
        // Index 0 is empty (before first /), Index 1 is "mnt", Index 2 is the drive
        if parts.len() >= 3 && parts[2].len() == 1 {
            let drive_letter = parts[2].to_uppercase();
            let remaining = parts[3..].join("/");
            path_str = format!("{}:/{}", drive_letter, remaining);
        }
    }

    // 3. Resolve to absolute path
    let path = Path::new(&path_str);
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir().unwrap_or_default().join(path)
    };

    // 4. Use dunce to resolve . and .. and simplify Windows paths (removes \\?\)
    // This requires the 'dunce' crate in Cargo.toml
    let canonical = dunce::canonicalize(&absolute).unwrap_or(absolute);

    // 5. Final Step: Convert to String and FORCE forward slashes
    let mut final_path = canonical.to_string_lossy().replace('\\', "/");

    // Windows Drive Letter Normalization (C:/ not c:/)
    if cfg!(windows) {
        final_path = uppercase_drive_letter(final_path);
    }

    // UNC Path Normalization (//SERVER/SHARE/path)
    if final_path.starts_with("//") {
        let parts: Vec<String> = final_path[2..]
            .split('/')
            .enumerate()
            .map(|(i, s)| if i < 2 { s.to_uppercase() } else { s.to_string() })
            .collect();
        final_path = format!("//{}", parts.join("/"));
    }

    final_path
}

/// Does the path start with a drive letter (`C:`)? Purely textual, so it gives the same answer on every host.
fn has_drive_letter(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

/// `c:/foo` -> `C:/foo`. Anything without a drive letter is returned unchanged.
fn uppercase_drive_letter(mut path: String) -> String {
    if has_drive_letter(&path) {
        path[..1].make_ascii_uppercase();
    }
    path
}

/// Join a path from debug info to the directory it is relative to. A path that is already rooted is
/// returned unchanged. The ELF may have been built on another OS, so both Unix and Windows roots are
/// recognized regardless of the host.
pub fn join_debug_path(base: &str, path: &str) -> String {
    if base.is_empty() || path.starts_with(['/', '\\']) || has_drive_letter(path) {
        return path.to_string();
    }
    if base.ends_with(['/', '\\']) {
        format!("{}{}", base, path)
    } else {
        format!("{}/{}", base, path)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct CanonicalPath {
    path: String,
}

impl CanonicalPath {
    pub fn new(source_path: &str) -> Self {
        let canonical = canonicalize_path(source_path);
        Self { path: canonical }
    }

    pub fn as_str(&self) -> &str {
        &self.path
    }
}

impl std::fmt::Display for CanonicalPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.path)
    }
}

pub fn nodejs_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

pub fn nodejs_arch() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        "x86" => "ia32",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_letter_is_uppercased_without_an_extra_colon() {
        let fix = |p: &str| uppercase_drive_letter(p.to_string());
        assert_eq!(fix("c:/Users/me/main.c"), "C:/Users/me/main.c");
        assert_eq!(fix("C:/Users/me/main.c"), "C:/Users/me/main.c");
        assert_eq!(fix("/home/me/main.c"), "/home/me/main.c");
        assert_eq!(fix(""), "");
    }

    #[cfg(windows)]
    #[test]
    fn canonicalize_path_keeps_a_single_drive_colon() {
        assert_eq!(canonicalize_path("c:\\no_such_dir\\main.c"), "C:/no_such_dir/main.c");
    }

    #[test]
    fn relative_debug_paths_are_joined_to_their_base() {
        assert_eq!(
            join_debug_path("C:/Users/me/app", "../mtb_shared/cy_gpio.h"),
            "C:/Users/me/app/../mtb_shared/cy_gpio.h"
        );
        assert_eq!(join_debug_path("/src/app", "main.c"), "/src/app/main.c");
        assert_eq!(join_debug_path("/src/app/", "main.c"), "/src/app/main.c");
        assert_eq!(join_debug_path("", "main.c"), "main.c");
    }

    #[test]
    fn rooted_debug_paths_ignore_the_base() {
        for path in [
            "/usr/include/stdio.h",
            "C:/inc/stdio.h",
            "c:\\inc\\stdio.h",
            "\\\\server\\share\\a.h",
        ] {
            assert_eq!(join_debug_path("/src/app", path), path);
        }
    }
}
