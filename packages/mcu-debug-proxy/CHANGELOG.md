# Change Log

Starting with **v0.2.2**, this extension is a lightweight pure-TypeScript UI companion for
[MCU-Debug](https://marketplace.visualstudio.com/items?itemName=mcu-debug.mcu-debug) and is
versioned independently (MCU-Debug checks a minimum compatible proxy version and supplies its own
matching `mcu-debug-agent` binary automatically). For debugger changes, see the main extension's
[changelog](https://github.com/mcu-debug/mcu-debug/blob/main/packages/mcu-debug/CHANGELOG.md).

## [Unreleased]

## [v0.2.3] - 2026-12-20

- No user visible changes, just the README file updated to remove ancient information that doesn't apply anymore.

## [v0.2.2] - 2026-12-18

- **Major**: Converted `mcu-debug-proxy` to a pure-TypeScript UI shim (~60 KB VSIX, down from ~11 MB) with independent versioning. `mcu-debug-agent` binaries are no longer bundled here — remote `mcu-debug` (>= 0.2.2) pushes its matching platform binary on demand into `~/.mcu-debug/bin/agents/<version>/` via chunked gzip upload with SHA-256 verification and in-use-safe cache pruning.
- **Improved**: Added a clear, actionable update prompt if an older remote `mcu-debug` (< 0.2.2) tries to start a session before any agent binary has been cached.
- **Improved**: Removed internal-only RPC commands (`startProxyServer`, `startReverseTunnel`, `getRemoteSshHost`) from Command Palette contributions while keeping their `onCommand:` activation events.

## [v0.2.1] - 2026-12-16

- Probe Agent status reporting (`mcu-debug-agent proxy --status` and `MCU-Debug Developer: Show Probe Agent Status`) now includes the path to the active daemon log file and log directory.
- Version bump to stay in lockstep with `mcu-debug` v0.2.1.

## [v0.2.0] - 2026-12-15

- The proxy excutable is now called `mcu-debug-agent`. It is used both for local and remote debug scenarios. It is still a requirement to have both the main and the proxy extension versions be the same.

## [v0.1.20] - 2026-10-14

### General
- The Rust executable `mdbg` is now named `mcu-debug-agent`. Most prople do not use this executable directly
  except when using `ssh` without VSCode. This executable for Windows also identifies itself as coming
  from the "MCU Debug Authors" so it is easily identifable in the firewall dialog that may popup. This also
  helps in the Activity Monitor, Process Viewer, pkill, ps, etc. to identify the agent process

## [v0.1.19] - 2026-10-09

No changes. The version is kept in step with the main extension so that the two always install
as a matched pair.

## [v0.1.17] - 2026-09-16

- More comprehensive proxy status
- Fix issue with serving a serial port to multiple clients.
- Reduce max history of buffered data to 60 seconds. There was no limit before other than a size limit

## [v0.1.16] - 2026-09-13

- This extension ships the Probe Agent binary, and reinstalling a build over itself used to leave
  the previously running agent in place — the new install then talked to the old code. The agent
  now notices that its executable has been replaced and hands over gracefully, finishing any live
  debug sessions on the way out.
- Added a **MCU-Debug Proxy** output channel recording what happens on each launch: which agent
  answered, its version and port, the addresses it accepts on, and whether that is the agent this
  build shipped. Worth opening first when remote debugging does not behave
- Added an internal `proxyStatus` command so MCU-Debug can report on the Probe Agent running on
  this machine. It has to be asked from here: the agent's binary and its control port are both on
  this side, which in a remote window is a different machine from the workspace

## [v0.1.15] - 2026-09-11

- MCU-Debug no longer declares this extension as a dependency — that prevented MCU-Debug from
  activating at all in a remote workspace, since VS Code resolves dependencies on the workspace
  side while this extension has to run on the UI side. It is now detected at runtime instead,
  and you are prompted to install it when a configuration needs it. See the main extension's
  [changelog](https://github.com/mcu-debug/mcu-debug/blob/main/packages/mcu-debug/CHANGELOG.md)
- Added an internal `ping` command so MCU-Debug can detect this extension across extension
  hosts, which is something the VS Code extension API cannot otherwise do

## [v0.1.14] - 2026-09-10

- MCU-Debug now declares this extension as a dependency, so it installs automatically alongside
  MCU-Debug instead of having to be picked up separately
- Otherwise a version bump to stay in lockstep with `mcu-debug` v0.1.14

## [v0.1.12] - 2026-09-10

- Better error reporting from the proxy's memory read/write path, including `Busy` and
  `notStopped` status
- Listing metadata: added an icon, a display name, and the `Debuggers` category
- Otherwise a version bump to stay in lockstep with `mcu-debug` v0.1.12

## [v0.1.11] - 2026-08-29

- See the [GitHub releases](https://github.com/mcu-debug/mcu-debug/releases) for history prior
  to this changelog
