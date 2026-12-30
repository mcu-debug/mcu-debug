# Change Log

> Please report any issues to https://github.com/mcu-debug/mcu-debug/issues

## [Unreleased]


## [v0.2.3] - 2026-12-30

- **Chore**: There have been a spate of security updates by various open source software modules (TypeScript, JavaScript and Rust) we rely on. Those are now integrated into our extensions. Thanks to GitHub for reporting these.
- **News**: After 0.2.2 was released, we tested our extensions with **Antigravity and it worked**. We also tested VSCode remoting (WSL, Docker) and it worked. The debug experience was idententical to VSCode. We also tried **Cursor** and it worked fine. However Cursor's performance in WSL seems a bit lagging compared to VSCode/Antigravity where I couldn't even tell that I am in a remote environment. Cursor also did not auto-install the proxy extension automatically like the other IDEs. It appears that cursor does not support Extension Packs
- **Improved**: OS-specific path settings (`.windows`, `.linux`, `.osx`) now pick the right OS for where each tool actually runs: workspace-side tools (`armToolchainPath`, `gdbPath`, `objdumpPath`) use the workspace OS, while Probe Host gdb-servers (`openocdPath`, `JLinkGDBServerPath`, `stlinkPath`, `stutilPath`, `probeRSPath`, `pyocdPath`, `PEGDBServerPath`, `qemupath`, `stm32cubeprogrammer`) use the **Probe Host's** OS reported by the Probe Agent (covering WSL, Dev Containers, Remote-SSH, and direct SSH lab servers), falling back to the unsuffixed setting if none matches.
- **Added**: Portable `${config:mcu-debug.<setting>}` (and `${config:cortex-debug.<setting>}`) expansion in `launch.json` when only OS-specific settings (`.windows`, `.linux`, `.osx`) are defined in `settings.json`. Normally VS Code rejects `${config:mcu-debug.openocdPath}` if only `mcu-debug.openocdPath.windows` / `.linux` / `.osx` exist; `mcu-debug` now resolves it to the active OS-specific value across the entire launch configuration (including arrays like `searchDir` and nested `${config:...}` / `${env:...}` references), keeping a single `launch.json` portable across mixed-OS local and remote setups.
- **Fixed**: The J-Link path setting `mcu-debug.jlinkGDBServerPath` was ignored because it was declared with the wrong capitalization. It is now `mcu-debug.JLinkGDBServerPath`, the same as in Cortex-Debug.
- **Fixed**: [#87](https://github.com/mcu-debug/mcu-debug/issues/87). You can now get much better disassembly for all MCU types. However it still does not work on code that was generated at runtime (like loading ramdom code into RAM). We currently use what objdump reports.

## [v0.2.2] - 2026-12-18

- **Major (Remote Proxy Versioning)**: `mcu-debug-proxy` is now a lightweight pure-TypeScript UI shim (~60 KB, down from ~11 MB) versioned independently from `mcu-debug` (`MIN_PROXY_VERSION = 0.2.2`). In remote workspaces (WSL, Dev Containers, Remote-SSH), `mcu-debug` automatically pushes its own matching `mcu-debug-agent` binary to `~/.mcu-debug/bin/agents/<version>/` on the Probe Host on first launch (with progress notification, SHA-256 verification, and in-use-safe cache pruning), eliminating routine version-mismatch failures between the two extensions.
- **Added**: Funnel Protocol version (`protocol_version`) reporting in the Probe Agent so mixed-version windows sharing a single Probe Host distinguish compatible skew from genuinely breaking wire changes.
- **Added**: Interactive prompt when starting a debug session in a remote workspace without `hostConfig` in `launch.json` (offering **Try Host Probe**, **Run on Remote** with workspace suppression after 3 runs, and a direct link to remote setup docs), plus a non-blocking warning in CLI mode.
- **Fixed (WSL)**: Removed an older WSL `cmd.exe` shortcut in extension mode so VS Code in WSL always routes through `mcu-debug-proxy` and uses the provisioned Probe Agent (preserving the standalone CLI WSL path), and increased the initial proxy launch timeout to 30 s for first-time binary transfers.
- **Fixed**: Restored SWO startup callbacks (`serverLaunchStarted` / `serverLaunchCompleted`) and `ports-done` signaling for `servertype: "external"` (and `bmp`).
- **Fixed**: QEMU default CPU (`"cortex-m3"`), Windows executable fallback (`qemu-system-arm.exe`), and explicit `127.0.0.1` GDB bind (`-gdb tcp:127.0.0.1:<port>`) so QEMU connects reliably via the Probe Agent without IPv6/firewall mismatches.
- **Fixed**: `da_helper::disasm_worker` test now creates its output directory before writing so fresh clones and git worktrees pass `npm run test:rust`.
- **Fined**: The CLI version was not doing all variable substitutions when one variable relied in another coming within settings. It was also ignoring system environment variables
- **Docs**: Added *Under the Hood: Session Lifecycle & Command Hooks*, Windows Firewall notes for local & remote sessions, and an experimental/unsupported notice for `servertype: "bmp"`.

## [v0.2.1] - 2026-12-16

- **Fixed**: Race condition between setting breakpoints and running post-start/reset session commands (e.g., `stepi`) that change target state while continuing for `runToEntryPoint`, which could prevent the debugger from stopping at the entry point or trigger repeated interrupt/continue loops.
- **Improved**: Probe Agent status reporting (`mcu-debug-agent proxy --status` and `MCU-Debug Developer: Show Probe Agent Status`) now includes the path to the current daemon log file and log directory to make troubleshooting easier.
- **Improved**: Remote version-mismatch prompt now triggers an in-place extension update (`Update MCU-Debug`) followed by a window reload prompt, instead of only opening the extension page.
- **Improved**: Telemetry notice dialog now lets you explicitly choose `Allow`, `What's collected`, or `Disable`, and re-prompts on reload if dismissed without making a choice.

## [v0.2.0] - 2026-12-15

- [Issue #10](https://github.com/mcu-debug/mcu-debug/issues/10) Change in packaging. mcu-debug extension is now an extension pack which will auto install the proxy. This will work fine on local setups but there is no way to test how this works on remote setups (WSL/Container/SSH) until the extension is published in the marketplace.
- The proxy excutable is now called `mcu-debug-agent`. It is used both for local and remote debug scenarios. It is still a requirement to have both the main and the proxy extension versions be the same.

## [v0.1.21] - 2026-10-14

- Bugfix: A debug session that does not use any kind of remote host (WSL, Docker, etc.) should not require
  a proxy extension to be installed. This is fixed. Partial fix for [Issue #10](https://github.com/mcu-debug/mcu-debug/issues/10)

## [v0.1.20] - 2026-10-14

### General
- The Rust executable `mdbg` is not named `mcu-debug-agent`. Most prople do not use this executable directly
  except when using `ssh` without VSCode. This executable for Windows also identifies itself as coming
  from the "MCU Debug Authors" so it is easily identifable in the firewall dialog that may popup. This also
  helps in the Activity Monitor, Process Viewer, pkill, ps, etc. to identify the agent process


## [v0.1.19] - 2026-10-09

### General

- Fixed a compatibility issue with cortex-debug. The `preLaunchCommands`/`preAttachCommands` was done before gdb connected to the gdb-server. This prevented any `monitor` commands to be used. They are poorly named but now behave the same as cortex-debug. They are run right after gdb connects to the gdb-server
- Added `preConnectCommands` which is for running any commands just before gdb connects to the gdb-server. So, no monitor commands allowed and no commands that require access to the targer
- Fixed an issue reported https://github.com/Marus/cortex-debug/issues/1243. The fix is experimental and we may have to back it out if it causes issues like symbol table collision
- Fixed bug with `envFile` substitions where it could ruin Windows path backslashes, it could also affect any backslashes used in regex entries. Was more of a problem in CLI launch.json processing

### CLI

- **Support for `!!watch` and `!!liveWatch` added.** These are the equivalent of VSCode `Watch` window and our own `MCU Debug Live Watch` window. See https://mcu-debug.github.io/mcu-debug/docs/reference/meta-commands. This brings much of the functionality of the GUI version and they are presistent across CLI sessions.

## [v0.1.18] - 2026-10-05

This release has a **LOT** of changes, fixes and enhancements.

### General

- **Fixed**: The pause button did not work if there was no breakOnReset, no runToEntryPoint and have not stopped for some other brakpoint
- **Fixed**: Regisers were not displayed properly on non top-level frames
- The proxy is now used for local gdb server launches as well. All debug sessions (remote and local) now use the proxy helper but this does not require the mcu-debug-proxy extension installation. Use of the proxy server has the following benefits
  - Gdb-servers (openocd, pyocd, etc) lauched by the debugger are always terminated thereby freeing up the USB port. Before, sometimes VSCode killed our debugger before we had a chance to complete cleanuo
  - We no longer need to search for a regex pattern on gdb-server stdout/stderr to know that the server started properly. The proxy server waits for the gdb port to open.
  - We can now provide RTT services without a need for a second gdb-connection (some gdb-servers like probe-rs do not allow a second gdb-server).

### CLI

- `--batch` option added to the CLI command so that an pipe/reidrect a set of gdb/meta commands from a file
- Also added meta commands `!!sleep ms` to sleep for the said duration, and `!!wait-stop [ms]` to wait for the
  FW to halt before executing the next command
- There is now a `c&` command to continue the FW in background so you can add additional commands
- See http://localhost:3000/mcu-debug/docs/reference/meta-commands

### RTT

- There is now a Rust based builtin RTT provider. It is high performance and is the default where applicable (all gdb-servers execept pyOCD). pyOCD will continue to use our builtin Typescript based provider
- THe `rttConfig` is a little bit different from the previous release. It adds a field `engine` where you can chose which implementation you would like. [`"auto"`, `"builtin-rust"`, `"builtin-typescript"`, `"gdb-server"`]. `"gdb-server"` is only applicable for OpenoCD and JLink, but we still recommend our builtin RTT service
- RTT is now supported for all gdb-servers even they do not provide an RTT facility natively
- Add a 'pipe' RTT decoder: You can use this to send RTT data to any program
  and use stdio to process the data. The data output from your program is displayed
  back in a terminal (or CLI output). So it works similar to a "console" but your
  program processing any data first. The following is the formal definition, but you
  only need the "port", "type" and "program" properties. "label" is recommended
  ```
  "rttConfig": {
    "enabled": true,
    "decoders": [
      type: { enum: ["pipe"], type: "string", description: "Send this channel's bytes to an external program's stdin and show what it writes to stdout." },
      port: { description: "RTT Channel Number (0 to 15)", default: 0, maximum: 15, minimum: 0, multipleOf: 1, type: "number" },
      label: { description: "A label for the output window.", type: "string" },
      program: {
          type: "string",
          description:
              "Program to pipe this channel through, e.g. 'defmt-print'. Its stdin receives the raw RTT bytes and its stdout is displayed. If omitted, the bytes are counted and discarded -- which with \"stats\": true measures the channel's throughput with nothing else in the path.",
      },
      args: { type: "array", description: "Arguments for the program.", items: { type: "string" }, default: ["-e", "${executable}"] },
      cwd: { type: "string", description: "Working directory for the program.", default: "${workspaceFolder}" },
      env: { type: "object", description: "Additional environment variables for the program.", additionalProperties: { type: "string" }, default: {} },
      output: {
          type: "string",
          enum: ["terminal", "none"],
          default: "terminal",
          description:
              "Where the program's output goes. 'terminal' opens a normal RTT terminal for it. 'none' discards it, which is how you measure throughput without a terminal in the data path.",
      },
      stats: { type: "boolean", description: "Report the byte rate of this channel to the debug console.", default: true },
      statsInterval: { type: "number", description: "Seconds between rate reports.", default: 5, minimum: 1 },
    ]
  }
  ```

### Live Watch
- In certain cases, live-watch did not automatically start and showed variables as "not available"

### Find in the MCU DEBUG panel

- **`Ctrl+F` searches the output of the tab you are on** (`Cmd+F` on macOS). Until now, finding
  something in a long serial or RTT log meant scrolling and reading. The bar offers match case,
  whole word, and regular expression, and keeps a running count of matches
- `Enter` and `Shift+Enter` step through matches, as do `F3` and `Shift+F3`; `Escape` closes the
  bar. The shortcut works wherever you are in the tab — the output, the input line, or the
  search box
- **Matches are marked beside the scrollbar**, the way the editor marks them, so you can see
  where they fall in the scrollback rather than stepping through blindly
- Every tab keeps its own search, output keeps arriving while the bar is open, and the bar sits
  inside the output area rather than over the tabs, so you can still switch tabs while searching.
  Searching covers the scrollback the tab is holding, not the full session log

### Panel terminals

- **Right-click a tab's output and choose Clear Terminal** to empty it. There was no way to do
  this from the UI before — a tab that had been collecting output for hours could only be read
  around. It clears the tab you clicked on, and is also in the Command Palette as
  **MCU-Debug: Clear Terminal**, where it clears whichever tab is in front
- **Up and Down recall what you typed before.** Every tab that has an input line now keeps its
  own history: the half-typed line is put aside while you browse and comes back when you arrive
  past the newest entry, and a command repeated twice in a row is only stored once. The history
  survives the panel being hidden and reopened, and matches the keys the TUI and the CLI already
  had. Ports in raw mode are unchanged — there, every keystroke belongs to the device
- **The terminal engine was updated** (xterm.js 5.5 → 6.0, eighteen months of fixes). The change
  you will notice is the scrollbar: it is now the same one the rest of VS Code uses, sized and
  themed to match, in place of a plain browser scrollbar

### Messaging an AI now has its own command

- **Use `!!ai <text>` to send a message to an attached AI.** Any line starting with `!!` used to
  be treated as one, which had two costs: a mistyped meta-command was quietly relayed as chat
  instead of being reported — `!!sigin` became a note to the AI rather than an interrupt — and no
  line beginning with `!!` could ever be sent onward. **If you type `!!` messages today, add
  `ai`.** `!!send`, `!!SIGINT`, `!!RESET`, `!!NOTE:` and `!!AI-REQUEST:` are unaffected
- Anything else starting with `!!` is now reported as an unknown meta-command wherever it comes
  from, rather than being silently accepted. `!!ai` with nothing after it prints how to use it
  instead of sending an empty message

## [v0.1.17] - 2026-09-16

### Serial ports

- **Several clients can watch the same port at once.** The serial panel and the CLI attached
  to one port used to take turns, so one of them showed nothing. Each now gets the full live
  output and can type into the port
- **Serial ports open before the debug session starts.** They were opened partway through the
  launch, so a target that ran its firmware quickly could print its first lines before anyone
  was listening. Early boot output is now captured
- **A client that joins late sees the last minute of output, not everything since the port
  opened.** A new panel or CLI session used to open with a backlog that could be an hour old,
  with nothing to tell it apart from what the target was printing now

## [v0.1.16] - 2026-09-13

### Seeing what the Probe Agent is doing

- **New command: MCU-Debug Developer: Show Probe Agent Status.** The Probe Agent is the
  background process that talks to your debug probe. It is shared by every window and by the
  CLI, and it outlives the window that started it — so until now there was no way to see it at
  all from inside VS Code. The command reports every agent running on the machine with the
  probe: version, uptime, how many debug sessions it is serving, which addresses it accepts
  connections on, any serial ports it holds open, and whether its executable has been replaced
  since it started
- **MCU-Debug Developer: Check MCU-Debug Proxy** is now **Check Proxy Extension**. "Proxy"
  was being used for two different things — the companion extension and the background agent —
  and the two questions have separate answers, so they now have separate commands with names
  that say which is which
- `mcu-debug proxy --status` reports the same executable detail, with timestamps in a form you
  can read rather than epoch numbers


### Session notes

- **Fixed a way to lose every note you had ever taken.** `.mcu-debug/notes.json` is the record
  an AI builds up across sessions, and it was rewritten by truncating the file and writing it
  again. A crash, a power cut, or the `kill -9` we tell you not to use, landing in that window,
  left it truncated — not this session's notes, all of them. It is now written to a temporary
  file and renamed into place, so the file on disk is always a complete one
- A `!!NOTE:` no longer discards notes taken by another session running in the same workspace.
  The whole file was rewritten from whatever was loaded at startup, so a second session on a
  different launch configuration would roll the first one back
- Bursts of notes are coalesced into a single write. `!!NOTE:` is issued by an AI, not typed by
  a person, so dozens can arrive at once — and each one used to rewrite the entire file twice
  while the debug session waited. Notes now reach disk within a quarter-second of the first one
  in a burst

### Housekeeping

- The `.mcu-debug` directory the CLI creates now gets a `.gitignore`, so session logs and notes
  stop showing up in `git status`. An existing one is left alone
- `.mcu-debug/archive` is pruned in the background: the 50 most recent sessions, or 64 MB of
  logs, whichever comes first. A session's log and its notes snapshot are removed together, so
  you never end up with evidence and no conclusions or the reverse. A gdb-server that loses its
  USB device can emit hundreds of errors a second, and one such afternoon could leave tens of
  megabytes behind

## [v0.1.15] - 2026-09-11

### Fixed: MCU-Debug would not start in a remote workspace

- **If you are on v0.1.14 and work in WSL, a dev container, or over Remote-SSH, upgrade.** In
  that release MCU-Debug declared
  [MCU-Debug Proxy Server](https://marketplace.visualstudio.com/items?itemName=mcu-debug.mcu-debug-proxy)
  as an extension dependency so VS Code would install it for you. That works locally, but VS
  Code resolves extension dependencies on the *workspace* side — and the proxy runs on the UI
  side, because it has to reach a debug probe attached to your local machine. In a remote
  window the requirement could therefore never be satisfied, and VS Code refused to activate
  MCU-Debug at all
- The declaration is gone. MCU-Debug now checks for the proxy at runtime, and only for
  configurations that actually need it — `hostConfig` with type `auto`. Local debugging never
  needs it, and `hostConfig.type: "ssh"` does not either, since that path starts its own agent
  over SSH
- If the proxy is missing when it is needed, you are told why and offered the install, rather
  than finding the extension silently inactive
- New command **MCU-Debug Developer: Check Proxy Extension** reports whether the proxy is
  reachable and which versions the two extensions are at. Worth running first if remote
  debugging misbehaves

### Serial and RTT are now two-way

- **New `!!send` meta-command writes to a serial port or RTT channel.** Until now those streams
  were read-only from a debug session: you could watch firmware print `Press 'Enter' to continue`
  and had no way to answer it, because stdin belongs to GDB. `!!send` addresses a stream by the
  same prefix that tags its output — `!!send [ttyACM0] help`, or just `!!send` to answer a bare
  Enter prompt. Serial menus and UART shells are now reachable from the session, and from an AI
  agent driving it. See
  [Meta-Commands](https://mcu-debug.github.io/mcu-debug/docs/reference/meta-commands)
- Messages you type to an attached AI agent (any other `!!` text) are now documented, and are no
  longer written straight to the console outside the normal output stream. They are seen by any
  AI attached to the session as user requests

### Target output fidelity

- **Lines from a serial port no longer arrive split.** The reassembly timer measured time since
  the first byte rather than silence on the port, so on a busy port it fired mid-line at fixed
  intervals and cut output at arbitrary places
- Blank lines and trailing spaces printed by firmware are preserved instead of being dropped —
  `printf("...\r\n\n")` now renders the way it was written
- Cursor movement and screen control from the target is stripped, keeping colour. Firmware that
  redraws a status line in place was overwriting the stream's prefix and producing garbled text,
  and a `\x1b[2J` at startup could clear the debug session's scrollback. In-place redraws now
  read as a scrolling transcript
- Lower latency on serial and RTT traffic, most noticeably to a probe on another machine
  (WSL, container, or SSH)

### TUI

- **The newest output is no longer hidden when a line wraps.** The output pane sized itself in
  lines rather than screen rows, so every wrapped line pushed one line off the bottom — on a
  narrow window the most recent output could be permanently invisible

### CLI

- Added `--nostdin` for running a session in the background, where reading the terminal would
  otherwise suspend the process. Implies `--wait-for-client`
- Meta-commands are now recognised regardless of case. `!!NOTE:` and `!!AI-REQUEST:` used to
  require exact capitalisation, and a lower-case variant was silently relayed as a message
  instead of being executed — losing the note
- An unrecognised meta-command is now reported as a warning rather than an informational line

## [v0.1.14] - 2026-09-10

- MCU-Debug now declares
  [MCU-Debug Proxy Server](https://marketplace.visualstudio.com/items?itemName=mcu-debug.mcu-debug-proxy)
  as an extension dependency, so VS Code installs it for you. The proxy is what lets MCU-Debug
  reach a debug probe attached to a different machine than your workspace — WSL, a dev container,
  or a lab server over SSH. If you only debug locally it sits idle and costs nothing, but do not
  uninstall it: VS Code will not load MCU-Debug while a declared dependency is missing

## [v0.1.12] - 2026-09-10

### AI / CLI

- Added a skill template for AI agents, shipped with the extension and published at
  [Writing Skills and Prompts](https://mcu-debug.github.io/mcu-debug/docs/ai/writing-skills).
  It documents the session lifecycle, the tagged output stream, meta-commands, and the
  troubleshooting cases that come up on real hardware
- **GDB commands are no longer blocked while the target is running.** The CLI used to silently
  discard any command sent while the core was executing — no error, no echo, nothing in the
  stream. Because mcu-debug drives GDB through the MI interface, plenty of commands are legal
  while running, and GDB itself rejects the ones that are not. Commands are now delivered
  whatever the state and GDB decides
- Commands sent while the target is running are now echoed to the log/socket stream
  (`user-input` / `socket-input`), as they always were when paused
- Session status notifications now carry machine-readable `status` and `reason` **fields**
  alongside the human-readable message, so consumers no longer have to parse prose. `status` is
  one of `not-started`, `starting`, `initialized`, `running`, `paused`, `terminated`
- The history replayed to a newly connected socket client now always begins at a whole line.
  Previously the ring buffer could wrap mid-record, so the first thing a client received was a
  truncated JSON fragment
- `mcu-debug attach` now exits when its stdin closes, instead of lingering with a half-dead
  connection. Detaching this way leaves the debug session running so it can be re-attached to
- **Breaking:** the `startedAt` field in `.mcu-debug/socket.json` is now `started`, matching
  what the Rust side has always expected. Anything parsing that file needs updating

### Live Watch

- Live watch can now lazy-start: registering a client connection starts the connection
  automatically rather than requiring it to be up front
- Added `always` vs `onReady` client modes for the live GDB connection
- Added client unregistration, and clean-up of GDB variables when children change
- `LiveConnectedEvent` now reports failure with a reason instead of failing silently

### Fixes

- Better error messages from memory read/write, including `Busy` and `notStopped` status

## [v0.1.11] - 2026-08-29

- See the [GitHub releases](https://github.com/mcu-debug/mcu-debug/releases) for history prior
  to this changelog
