#!/bin/bash
# scripts/package-extensions.sh

set -e
node ./scripts/require-macos.js

mkdir -p dist
rm -f dist/*.vsix

# CI guard: if cross exists, require a container runtime so CI doesn't silently
# rely on host cargo fallback for non-Darwin targets.
if [[ "${CI:-}" == "true" ]] && command -v cross >/dev/null 2>&1; then
	if ! command -v docker >/dev/null 2>&1 && ! command -v podman >/dev/null 2>&1; then
		echo "Error: CI requires Docker or Podman when 'cross' is installed."
		echo "Install Docker/Podman, or remove/disable cross in this CI environment."
		exit 1
	fi
fi

# Pre-release marking must happen at PACKAGE time, not publish time: the flag is baked into
# the VSIX. Convention (shared with prepare-release.mts): odd minor version => pre-release.
# Each extension derives its own flag from its own package.json since mcu-debug-proxy is
# versioned independently as a pure-TS UI shim.
prerelease_flag_for() {
	local pkg_json="$1"
	if node -e "const v=require('$pkg_json').version; process.exit(parseInt(v.split('.')[1],10) % 2 === 1 ? 0 : 1)"; then
		echo "--pre-release"
	else
		echo ""
	fi
}

MAIN_PRERELEASE_FLAG="$(prerelease_flag_for ./packages/mcu-debug/package.json)"
PROXY_PRERELEASE_FLAG="$(prerelease_flag_for ./packages/mcu-debug-proxy/package.json)"
echo "==> mcu-debug channel:       ${MAIN_PRERELEASE_FLAG:-STABLE}"
echo "==> mcu-debug-proxy channel: ${PROXY_PRERELEASE_FLAG:-STABLE}"
echo ""

echo "==> Build mode preflight..."
if command -v cross >/dev/null 2>&1; then
	if command -v docker >/dev/null 2>&1 || command -v podman >/dev/null 2>&1; then
		echo "Mode: native toolchains where installed, 'cross'+container fallback otherwise"
	else
		echo "Mode: cross installed, but no Docker/Podman detected"
		echo "      build-binaries.sh will only build targets with native toolchains installed"
	fi
else
	echo "Mode: native toolchains only ('cross' not installed)"
fi
echo ""

# This is the one place packaging builds Rust: `vscode:prepublish` (run by `vsce package` below)
# only checks the binaries exist (in mcu-debug; mcu-debug-proxy is pure TS with no binaries).
# MCU_DEBUG_RUST_PREBUILT=1 skips it when the caller has just built them -- prepare-release.mts
# does, since its `npm run build` already ran a prod Rust build.
if [[ "${MCU_DEBUG_RUST_PREBUILT:-}" == "1" ]]; then
	echo "==> Skipping Rust build (MCU_DEBUG_RUST_PREBUILT=1)"
else
	echo "==> Building Rust helper binaries (prod, all platforms)..."
	bash ./scripts/build-binaries.sh prod
fi

echo "==> Packaging mcu-debug..."
cd packages/mcu-debug
rm -f ./*.vsix
vsce package --no-dependencies $MAIN_PRERELEASE_FLAG --out ../../dist/

echo ""
echo "==> Packaging mcu-debug-proxy (pure TS)..."
cd ../mcu-debug-proxy
rm -f ./*.vsix
vsce package --no-dependencies $PROXY_PRERELEASE_FLAG --out ../../dist/

echo ""
echo "✓ Extensions packaged in ./dist/"
ls -lh ../../dist/*.vsix
echo ""
cd ../..
node ./scripts/check-proxy-changes.js || true
