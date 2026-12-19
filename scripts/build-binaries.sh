#!/usr/bin/env bash
set -euo pipefail

# Build script for producing Rust executables for multiple platforms.
# Usage: ./scripts/build-binaries.sh [dev|prod]
# - dev: build only for current host (debug) and place binary at packages/mcu-debug/bin/mcu-debug
# - prod: attempt release builds for multiple targets and place them under packages/mcu-debug/bin/<platform>/

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
RUST_DIR="$ROOT_DIR/packages/mcu-debug-agent"
BINDIR="$ROOT_DIR/packages/mcu-debug/bin"
BIN_NAME="mcu-debug-agent"

mkdir -p "$BINDIR"

mode="${1:-dev}"

SYNC_TS="$ROOT_DIR/scripts/sync-ts-exports.js"

# ts-rs writes to a staging dir (TS_RS_EXPORT_DIR in packages/mcu-debug-agent/.cargo/config.toml);
# sync-ts-exports.js prettier-formats it into packages/shared, touching only changed files.
# The two ensure_ts_exports tests between them export every type, so stale files are reportable.
function ensure_ts_exports() {
  echo "Generating TypeScript exports..."
  node "$SYNC_TS" clean
  cargo test --lib da_helper::helper_requests::tests::ensure_ts_exports --quiet
  cargo test --lib proxy_helper::proxy_server::tests::ensure_ts_exports --quiet
  node "$SYNC_TS" --report-stale
}

function host_platform() {
  local os arch
  os=$(uname -s)
  arch=$(uname -m)
  case "$os" in
    Darwin)
      if [[ "$arch" == "arm64" || "$arch" == "aarch64" ]]; then
        echo "darwin-arm64"
      else
        echo "darwin-x64"
      fi
      ;;
    Linux)
      if [[ "$arch" == "aarch64" ]]; then
        echo "linux-arm64"
      else
        echo "linux-x64"
      fi
      ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT)
      if [[ "$arch" == "aarch64" ]]; then
        echo "win32-arm64"
      else
        echo "win32-x64"
      fi
      ;;
    *)
      echo "unknown"
      ;;
  esac
}

function native_rust_target() {
  local os arch
  os=$(uname -s)
  arch=$(uname -m)

  case "$os" in
    Darwin)
      # On Apple Silicon, a shell may run under Rosetta and report x86_64.
      # Detect underlying arm64 hardware and force native arm target.
      if [[ "$(sysctl -in hw.optional.arm64 2>/dev/null || echo 0)" == "1" ]]; then
        echo "aarch64-apple-darwin"
      else
        echo "x86_64-apple-darwin"
      fi
      ;;
    Linux)
      if [[ "$arch" == "aarch64" ]]; then
        echo "aarch64-unknown-linux-gnu"
      else
        echo "x86_64-unknown-linux-gnu"
      fi
      ;;
    MINGW*|MSYS*|CYGWIN*|Windows_NT)
      if [[ "$arch" == "aarch64" ]]; then
        echo "aarch64-pc-windows-msvc"
      else
        echo "x86_64-pc-windows-msvc"
      fi
      ;;
    *)
      echo ""
      ;;
  esac
}

function copy_artifact() {
  local src=$1 dest_dir=$2 dest_name=$3
  mkdir -p "$dest_dir"
  if [[ ! -f "$src" ]]; then
    echo "Warning: artifact not found: $src"
    return 1
  fi
  # Replace the destination by swapping in a fresh inode instead of writing
  # into the existing one. The singleton proxy daemon is long-lived and may
  # still have the old binary mmap'd; an in-place `cp` overwrite corrupts the
  # running Mach-O's code signature, and on macOS AMFI then SIGKILLs the very
  # next exec of that path ("zsh: killed"). `mv` unlinks the old inode (the
  # daemon keeps its now-anonymous mapping, unharmed) and atomically links a
  # brand-new, correctly-signed file for future launches.
  local tmp="$dest_dir/.$dest_name.tmp.$$"
  cp "$src" "$tmp"
  chmod +x "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$dest_dir/$dest_name"
  echo "Wrote: $dest_dir/$dest_name"
}

# Kept, but NOT called any more: the proxy now detects a replaced executable itself
# (same version, newer mtime at the same path) and hands over gracefully, which is
# strictly better than this was. `pkill` takes out EVERY instance including one another
# window is mid-session on, and kills rather than drains.
#
# Still here for the case a handover cannot cover: a daemon so wedged it will not answer
# on its admin channel. Call it by hand then. `pkill -f 'mcu-debug-agent proxy'` targets only proxy
# daemons (not an unrelated `mcu-debug-agent da-helper`/cockpit) across all instances at once;
# `killall` is a fallback where pkill is unavailable. Copy safety never depended on it —
# copy_artifact's inode swap is safe regardless.
function stop_running_proxies() {
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "$BIN_NAME proxy" 2>/dev/null || true
  elif command -v killall >/dev/null 2>&1; then
    killall "$BIN_NAME" 2>/dev/null || true
  fi
}

if [[ "$mode" == "dev" ]]; then
  echo "Dev build: building for host platform (debug)"
  cd "$RUST_DIR"

  # Generate TypeScript exports via ts_rs (requires test execution in v12.0+)
  ensure_ts_exports

  target=$(native_rust_target)
  if [[ -n "$target" ]]; then
    if ! rustup target list --installed | grep -q "^${target}$"; then
      echo "Adding rust target: $target"
      rustup target add "$target" || true
    fi
    echo "Building debug helper for target: $target"
    cargo build --bin "$BIN_NAME" --target "$target"
    dbg_path="target/$target/debug/$BIN_NAME"
  else
    echo "Unknown host target, using default cargo host build"
    cargo build --bin "$BIN_NAME"
    dbg_path="target/debug/$BIN_NAME"
  fi

  host=$(host_platform)
  if [[ "$host" == win32-* ]]; then
    if [[ -n "$target" ]]; then
      dbg_path="target/$target/debug/$BIN_NAME.exe"
    else
      dbg_path="target/debug/$BIN_NAME.exe"
    fi
    BIN_NAME="$BIN_NAME.exe"
  fi

  # No `stop_running_proxies` here any more. A dev rebuild keeps the same version, which
  # `is_newer` cannot see, so a kill used to be the only way to stop the next launch
  # reusing a daemon running the old bytes. The proxy asks for a graceful handover instead --
  # live sessions finish where they are rather than dying with a signal.
  #
  # It compares two things, and the second exists because the first has a blind spot. The
  # executable's mtime and content hash catch a binary replaced *in place*, but are treated as
  # incomparable when the paths differ -- deliberately, since a fresh install can hold an older
  # file than a dev build. A dev tree has the same version at three paths (`bin/$BIN_NAME`,
  # `bin/<platform>-<arch>/$BIN_NAME`, `target/debug/$BIN_NAME`), so that blind spot is exactly
  # the dev case, and a daemon survived a rebuild through it. The commit stamped in by `build.rs`
  # is compared too, and a commit survives being copied. See `singleton::decide_handover`.

  # Copy root binary
  copy_artifact "$dbg_path" "$BINDIR" "$BIN_NAME" || true

  echo "Dev build complete. Main binary: $BINDIR/$BIN_NAME"
  exit 0
fi

if [[ "$mode" == "prod" ]]; then
  echo "Production build: release builds for multiple targets"

  host_os="$(uname -s)"
  if [[ "$host_os" != "Darwin" && "$host_os" != "Linux" ]]; then
    echo "Error: production builds are only supported on macOS and Linux."
    echo "Current host OS: $host_os"
    exit 1
  fi

  cd "$RUST_DIR"

  # Resolve commonly-used toolchain aliases on Linux distributions.
  # .cargo/config.toml uses the canonical *-unknown-* names, but several
  # distros provide equivalent binaries with slightly different names.
  linux_x64_musl_gcc="x86_64-unknown-linux-musl-gcc"
  linux_arm64_musl_gcc="aarch64-unknown-linux-musl-gcc"

  if command -v musl-gcc >/dev/null 2>&1; then
    linux_x64_musl_gcc="musl-gcc"
  fi
  if command -v x86_64-linux-musl-gcc >/dev/null 2>&1; then
    linux_x64_musl_gcc="x86_64-linux-musl-gcc"
  fi
  if command -v x86_64-unknown-linux-musl-gcc >/dev/null 2>&1; then
    linux_x64_musl_gcc="x86_64-unknown-linux-musl-gcc"
  fi

  if command -v aarch64-linux-musl-gcc >/dev/null 2>&1; then
    linux_arm64_musl_gcc="aarch64-linux-musl-gcc"
  fi
  if command -v aarch64-unknown-linux-musl-gcc >/dev/null 2>&1; then
    linux_arm64_musl_gcc="aarch64-unknown-linux-musl-gcc"
  fi

  has_linux_x64_musl="false"
  has_linux_arm64_musl="false"
  has_win_x64_gnu="false"
  command -v "$linux_x64_musl_gcc" >/dev/null 2>&1 && has_linux_x64_musl="true"
  command -v "$linux_arm64_musl_gcc" >/dev/null 2>&1 && has_linux_arm64_musl="true"
  if command -v x86_64-w64-mingw32-gcc >/dev/null 2>&1 && command -v x86_64-w64-mingw32-ar >/dev/null 2>&1; then
    has_win_x64_gnu="true"
  fi

  # Override linker selection so rustc/cc-rs use the resolved native toolchains.
  # Only set these when the native toolchain is actually present: leaving them
  # unset lets the `cross` fallback below use the linker baked into its own
  # container images instead of a host binary name that doesn't exist there.
  if [[ "$has_linux_x64_musl" == "true" ]]; then
    export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER="$linux_x64_musl_gcc"
    export CC_x86_64_unknown_linux_musl="$linux_x64_musl_gcc"
  fi
  if [[ "$has_linux_arm64_musl" == "true" ]]; then
    export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER="$linux_arm64_musl_gcc"
    export CC_aarch64_unknown_linux_musl="$linux_arm64_musl_gcc"
  fi
  if [[ "$has_win_x64_gnu" == "true" ]]; then
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER="x86_64-w64-mingw32-gcc"
    export CC_x86_64_pc_windows_gnu="x86_64-w64-mingw32-gcc"
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_AR="x86_64-w64-mingw32-ar"
  fi

  # Fallback: use `cross` (Docker/Podman-based) for any target whose native
  # toolchain isn't installed. Requires both the `cross` cargo subcommand and
  # a reachable container runtime.
  needs_container="false"
  if [[ "$has_linux_x64_musl" != "true" || "$has_linux_arm64_musl" != "true" || "$has_win_x64_gnu" != "true" ]]; then
    needs_container="true"
  fi

  # If a container runtime is required and installed but not currently
  # running, try to start it ourselves (Docker Desktop / podman machine are
  # both local, reversible, single-command starts) instead of just failing.
  # Skipped in CI, where the runtime is expected to already be up (see the
  # CI guard in package-extensions.sh) and there's no GUI app to launch.
  function try_start_container_runtime() {
    if [[ "$host_os" != "Darwin" || "${CI:-}" == "true" ]]; then
      return 1
    fi
    if command -v docker >/dev/null 2>&1 && ! docker info >/dev/null 2>&1; then
      echo "Docker CLI found but the daemon isn't responding — starting Docker Desktop..."
      open -a Docker >/dev/null 2>&1 || true
      local waited=0 max_wait=90
      while (( waited < max_wait )); do
        sleep 3
        waited=$(( waited + 3 ))
        if docker info >/dev/null 2>&1; then
          echo "Docker is up (after ${waited}s)."
          return 0
        fi
        echo "  ...still waiting for Docker (${waited}s/${max_wait}s)"
      done
      echo "Docker didn't come up within ${max_wait}s. Start it manually with: open -a Docker"
      return 1
    fi
    if command -v podman >/dev/null 2>&1 && ! podman info >/dev/null 2>&1; then
      echo "podman CLI found but not responding — starting podman machine..."
      podman machine start >/dev/null 2>&1 && podman info >/dev/null 2>&1 && return 0
      echo "podman machine didn't come up. Start it manually with: podman machine start"
      return 1
    fi
    return 1
  }

  has_cross="false"
  if [[ "$needs_container" == "true" ]] && command -v cross >/dev/null 2>&1; then
    if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
      has_cross="true"
    elif command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1; then
      has_cross="true"
    elif try_start_container_runtime; then
      has_cross="true"
    fi
  fi

  # Two skip categories:
  # - skipped_expected: structurally impossible on this host (e.g. Apple
  #   targets from a non-macOS host, no legal/technical way around it).
  # - skipped_env: this host *should* be able to build the target (native
  #   toolchain or cross+container), but isn't currently set up for it. This
  #   is an environment problem, not an inherent limitation, so it's treated
  #   as a hard failure below instead of silently shipping stale binaries.
  skipped_expected=()
  skipped_env=()

  # Generate TypeScript exports via ts_rs (requires test execution in v12.0+)
  ensure_ts_exports

  # Stamp every target with one exact value, computed after the export sync since that can
  # change the tree. build.rs then reruns -- and recompiles the crate -- only when this value
  # changes, instead of whenever git rewrote .git/index. Same format as build.rs and
  # packages/mcu-debug/scripts/commit-hash.js. An MDBG_BUILD already set by the caller wins.
  if [[ -z "${MDBG_BUILD:-}" ]]; then
    MDBG_BUILD="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
    if [[ "$MDBG_BUILD" != "unknown" && -n "$(git status --short 2>/dev/null)" ]]; then
      MDBG_BUILD="$MDBG_BUILD+dirty"
    fi
  fi
  export MDBG_BUILD
  echo "Build stamp: $MDBG_BUILD"

  # platform|target_triple|exe_ext|method
  # Linux targets use MUSL for static-friendly binaries.
  # Note: aarch64-pc-windows-gnu not yet in stable Rust, omitted for now.
  targets=()

  # Native Apple targets are only practical when building on macOS.
  if [[ "$host_os" == "Darwin" ]]; then
    targets+=("darwin-arm64|aarch64-apple-darwin||native")
    targets+=("darwin-x64|x86_64-apple-darwin||native")
  else
    skipped_expected+=("darwin-arm64 (non-macOS host)")
    skipped_expected+=("darwin-x64 (non-macOS host)")
  fi

  if [[ "$has_linux_arm64_musl" == "true" ]]; then
    targets+=("linux-arm64|aarch64-unknown-linux-musl||native")
  elif [[ "$has_cross" == "true" ]]; then
    targets+=("linux-arm64|aarch64-unknown-linux-musl||cross")
  else
    skipped_env+=("linux-arm64 (missing $linux_arm64_musl_gcc, and no cross+container available)")
  fi

  if [[ "$has_linux_x64_musl" == "true" ]]; then
    targets+=("linux-x64|x86_64-unknown-linux-musl||native")
  elif [[ "$has_cross" == "true" ]]; then
    targets+=("linux-x64|x86_64-unknown-linux-musl||cross")
  else
    skipped_env+=("linux-x64 (missing $linux_x64_musl_gcc, and no cross+container available)")
  fi

  if [[ "$has_win_x64_gnu" == "true" ]]; then
    targets+=("win32-x64|x86_64-pc-windows-gnu|.exe|native")
  elif [[ "$has_cross" == "true" ]]; then
    targets+=("win32-x64|x86_64-pc-windows-gnu|.exe|cross")
  else
    skipped_env+=("win32-x64 (missing x86_64-w64-mingw32-gcc/ar, and no cross+container available)")
  fi

  if [[ ${#skipped_expected[@]} -gt 0 ]]; then
    echo "Skipping targets not buildable from this host:"
    for s in "${skipped_expected[@]}"; do
      echo "  - $s"
    done
    echo ""
  fi

  if [[ ${#targets[@]} -eq 0 ]]; then
    echo "Error: no buildable production targets found on this host."
    if [[ "$host_os" == "Darwin" ]]; then
      echo "Install native toolchains with:"
      echo "  brew tap messense/macos-cross-toolchains"
      echo "  brew trust --tap messense/macos-cross-toolchains   # Homebrew 6+ only; required before install below will work"
      echo "  brew install x86_64-unknown-linux-musl aarch64-unknown-linux-musl mingw-w64"
    else
      echo "Install native toolchains on Debian/Ubuntu with: sudo apt-get update && sudo apt-get install -y musl-tools gcc-mingw-w64 binutils-mingw-w64"
      echo "For linux-arm64, install a cross toolchain that provides aarch64-unknown-linux-musl-gcc (or aarch64-linux-musl-gcc)."
    fi
    echo "Or install 'cross' (cargo install cross --locked) and start Docker/Podman: see scripts/setup-cross-compile.sh"
    exit 1
  fi

  # Unlike skipped_expected, these targets are ones this host is supposed to
  # be able to build. Shipping without them would silently leave stale
  # binaries in place from a previous build, so fail loudly instead.
  if [[ ${#skipped_env[@]} -gt 0 ]]; then
    echo "Error: the following targets should be buildable from this host but their toolchain isn't set up:"
    for s in "${skipped_env[@]}"; do
      echo "  - $s"
    done
    echo ""
    if ! command -v cross >/dev/null 2>&1; then
      echo "Fix by installing the missing native toolchain(s) above, or install 'cross' to build via container:"
      echo "  cargo install cross --locked"
    elif [[ "$host_os" == "Darwin" ]] && command -v docker >/dev/null 2>&1; then
      echo "'cross' is installed but Docker isn't running. Start it, then re-run this build:"
      echo "  open -a Docker"
    elif [[ "$host_os" == "Darwin" ]] && command -v podman >/dev/null 2>&1; then
      echo "'cross' is installed but podman isn't running. Start it, then re-run this build:"
      echo "  podman machine start"
    else
      echo "Fix by installing the missing native toolchain(s) above, or install and start Docker/Podman"
      echo "for 'cross' to use (see scripts/setup-cross-compile.sh)."
    fi
    echo "Refusing to proceed with a partial build — packaging would silently ship stale binaries for these platforms."
    exit 1
  fi

  # Deliberately no `stop_running_proxies` -- see the note in the dev branch above.

  # Targets build IN PARALLEL. The release profile is fat LTO with codegen-units = 1, so each
  # target spends most of its time in a single-threaded LTO/link phase (~30 s apiece on an
  # Apple-silicon laptop); run one after another that left most cores idle. Each target writes
  # its own log, so five cargo outputs don't interleave. Set MDBG_PROD_SERIAL=1 to build one at
  # a time instead (e.g. on a small machine, or to watch a single build's output live).
  #
  # Every target needs its OWN --target-dir: cargo locks a target dir for the whole build
  # ("Blocking waiting for file lock on build directory"), so targets sharing `target/` would
  # just queue behind each other. The first parallel build therefore compiles dependencies once
  # per target; after that each dir is incremental.
  #
  # Written for bash 3.2 (macOS /bin/bash): indexed arrays and plain `wait <pid>` only.
  log_dir="target/prod/logs"
  mkdir -p "$log_dir"

  # Sequential preparation: concurrent `rustup target add` calls can trip over each other.
  start=$SECONDS
  pids=()
  descs=()
  logs=()
  artifacts=()
  dests=()
  for entry in "${targets[@]}"; do
    IFS='|' read -r platform triple ext method <<< "$entry"

    if [[ "$method" == "native" ]]; then
      if ! rustup target list --installed | grep -q "^${triple}$"; then
        echo "Adding rust target: $triple"
        rustup target add "$triple" || true
      fi
      target_dir="target/prod/$triple"
      build_cmd=(cargo build --release --bin "$BIN_NAME" --target "$triple" --target-dir "$target_dir")
    else
      # Each cross target gets its own --target-dir. cross's per-triple
      # container images aren't ABI-compatible with each other, but the
      # host-side proc-macro/build-script artifacts cargo compiles while
      # cross-compiling live under <target-dir>/release (not namespaced by
      # triple) — sharing one target dir across triples causes cargo to
      # reuse a proc-macro .so built by a different container's toolchain
      # and fail with "can't find crate for `foo_impl`".
      target_dir="target-cross/$triple"
      build_cmd=(cross build --release --bin "$BIN_NAME" --target "$triple" --target-dir "$target_dir")
    fi

    log="$log_dir/$triple.log"
    descs+=("$triple (platform: $platform, via: $method)")
    logs+=("$log")
    artifacts+=("$target_dir/$triple/release/$BIN_NAME$ext")
    dests+=("$platform|$BIN_NAME$ext")

    if [[ "${MDBG_PROD_SERIAL:-}" == "1" ]]; then
      printf "\nBuilding target: %s\n" "${descs[${#descs[@]}-1]}"
      # Live output, and a copy in the log so the summary below works the same way.
      if "${build_cmd[@]}" 2>&1 | tee "$log"; then
        pids+=("ok")
      else
        pids+=("failed")
      fi
    else
      echo "Started: ${descs[${#descs[@]}-1]}  -> log: $RUST_DIR/$log"
      # The subshell times its own build: the wait loop below reaps targets in list order, not
      # completion order, so it can't tell how long any single one took.
      (
        t0=$SECONDS
        if "${build_cmd[@]}"; then rc=0; else rc=$?; fi
        echo "[build took $(( SECONDS - t0 ))s]"
        exit $rc
      ) >"$log" 2>&1 &
      pids+=("$!")
    fi
  done

  # Ctrl-C (or a kill) while waiting must not leave cargo builds running in the background.
  # Each pid is the timing subshell; cargo/cross is its child, so stop the children first.
  # (A terminal Ctrl-C already reaches them through the process group; this covers `kill`.)
  function kill_builds() {
    local p
    for p in "${pids[@]}"; do
      if [[ "$p" =~ ^[0-9]+$ ]]; then
        pkill -TERM -P "$p" 2>/dev/null || true
        kill "$p" 2>/dev/null || true
      fi
    done
  }
  trap 'echo; echo "Interrupted -- stopping target builds"; kill_builds; exit 130' INT TERM

  # Wait for every build, even after a failure, so none is left running and every failure is
  # reported in one go. `wait` runs inside `if` so a failure doesn't trip `set -e`.
  failed=0
  for i in "${!pids[@]}"; do
    p="${pids[$i]}"
    status=0
    if [[ "$p" == "ok" ]]; then
      status=0
    elif [[ "$p" == "failed" ]]; then
      status=1
    elif ! wait "$p"; then
      status=1
    fi

    if [[ $status -eq 0 ]]; then
      took="$(grep -o 'build took [0-9]*s' "${logs[$i]}" 2>/dev/null | tail -n 1 || true)"
      echo "Finished: ${descs[$i]}${took:+  ($took)}"
      IFS='|' read -r platform dest_name <<< "${dests[$i]}"
      if [[ -f "${artifacts[$i]}" ]]; then
        copy_artifact "${artifacts[$i]}" "$BINDIR/$platform" "$dest_name" || true
      else
        echo "Expected artifact not found: ${artifacts[$i]}"
        failed=1
      fi
    else
      failed=1
      echo ""
      echo "==== build FAILED: ${descs[$i]} -- last 40 lines of ${logs[$i]} ===="
      tail -n 40 "${logs[$i]}" || true
      echo "==== end of ${logs[$i]} ===="
    fi
  done
  trap - INT TERM

  if [[ $failed -ne 0 ]]; then
    echo ""
    echo "Production build FAILED for one or more targets (full logs under $RUST_DIR/$log_dir)."
    echo "Binaries for the targets that succeeded were still copied; do not package this tree."
    exit 1
  fi

  echo "Production build done in $(( SECONDS - start ))s. Binaries under: $BINDIR"
  exit 0
fi

echo "Unknown mode: $mode"
echo "Usage: $0 [dev|prod]"
exit 2
