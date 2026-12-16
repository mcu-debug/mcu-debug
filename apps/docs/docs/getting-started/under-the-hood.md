---
sidebar_position: 7
title: "Under the Hood: Session Lifecycle"
---

# Under the Hood: Session Lifecycle & Command Hooks

This page documents the exact startup, reset, and shutdown sequence inside `mcu-debug`, where every `*Commands` hook in `launch.json` runs, and what target state (halted vs. running) each stage assumes.

If you are migrating from Cortex-Debug, see the callout on `preConnectCommands` below — `mcu-debug` adds a pre-connect stage that did not exist in Cortex-Debug.

:::note[Terminology: DAP]
In this document, **DAP** refers to the **Debug Adapter Protocol** — the JSON protocol used between VS Code (or the `mcu-debug` CLI) and the `mcu-debug` debug adapter — **not** Arm's hardware Debug Access Port (CMSIS-DAP).
:::

---

## Launch and Attach Lifecycle

```text
Stage 1: Parallel Bootstrap
  ├── Start GDB (-q --interpreter=mi3 + internal init + symbol load)
  ├── Start gdb-server (via Probe Agent)
  └── Start ELF symbol / debug-helper indexing (in background)
        │
        ▼
Stage 2: Connect  (getConnectCommands)
  1. preConnectCommands          ← GDB NOT connected yet (no `monitor` commands!)
  2. Server connectCommands()    ← e.g. `target-select extended-remote 127.0.0.1:<port>`
  3. preLaunchCommands / preAttachCommands   ← GDB IS connected (`monitor` works here)
  4. TargetInfo init + secondary Live-Watch GDB attach (if enabled)
        │
        ▼
Stage 3: Load / Reset / Halt  (getConnectCommandsPost)
  1. overrideLaunchCommands  OR server default launchCommands()   (launch)
     overrideAttachCommands  OR server default attachCommands()   (attach)
  2. postLaunchCommands / postAttachCommands
  3. Optionally clear stale RTT search ID in RAM (for built-in RTT, while halted)
  4. Start background post-init (built-in RTT engine, disassembly adapter)
        │
        ▼
Stage 4: DAP Handshake & Initial Breakpoints
  1. Reply to DAP `launch` / `attach` request
  2. Emit DAP `InitializedEvent`
  3. Client sends `set*Breakpoints` (serialized by SeqDebugSession)
  4. Wait for DAP `configurationDone`
        │
        ▼
Stage 5: Session Mode Commands  (postStartServer → runSessionModeCommands)
  0. If target is already running → log warning & skip Stage 5
  1. Server swoAndRTTCommands()
  2. If `runToEntryPoint` (launch): `-break-insert -t <runToEntryPoint>`
  3. postStartSessionCommands (launch; waits briefly for target state to settle)
  4. Continue OR flush registers + emit `StoppedEvent`
  5. Await background symbol/post-init tasks → emit `PostInitializedEvent`
```

### Stage 1 — Parallel Bootstrap

To keep session startup fast, `mcu-debug` kicks off three things in parallel:

1. **GDB startup**: Launches GDB with `-q --interpreter=mi3` plus any `debuggerArgs`, then sends internal initialization commands (`-gdb-set mi-async on`, demangling, pretty-printing, built-in `.init` helper scripts, and `numberFormat` radix) followed by `file-exec-and-symbols` (or `add-symbol-file` for `symbolFiles`).
2. **gdb-server startup**: Starts the configured `servertype` through the Probe Agent and waits for its GDB TCP port to open.
3. **Symbol & helper indexing**: Starts `da_helper` / symbol table loading in the background so it overlaps with connection and flashing.

### Stage 2 — Connect (`getConnectCommands`)

| Order | Hook / Step | GDB connected to server? | Typical use |
| --- | --- | --- | --- |
| 1 | `preConnectCommands` | **No** | GDB-only settings (`set ...`, `directory ...`, custom GDB scripts) that must take effect before `-target-select`. |
| 2 | Server `connectCommands()` | Connects here | `target-select extended-remote 127.0.0.1:<port>` (generated automatically by the server controller). |
| 3 | `preLaunchCommands` / `preAttachCommands` | **Yes** | Server/target setup via `monitor` commands that must run *before* flashing, reset, or attach halt. |
| 4 | Target info & Live Watch GDB | **Yes** | Reads architecture info and attaches the secondary live-watch GDB connection (if needed) while the core is halted and before any breakpoints exist. |

:::important[New in mcu-debug: `preConnectCommands` vs. `preLaunchCommands`]
In Cortex-Debug, `preLaunchCommands` and `preAttachCommands` ran *after* GDB connected to the gdb-server (so `monitor` commands worked inside them, despite the `pre-` prefix). `mcu-debug` keeps that exact behavior for compatibility and adds **`preConnectCommands`** for commands that genuinely need to run *before* GDB connects to the server.

Do **not** put `monitor` commands or memory/register accesses in `preConnectCommands` — GDB is not connected to the target yet.
:::

### Stage 3 — Load, Reset, or Halt (`getConnectCommandsPost`)

| Mode | Default server commands | Override hook | Post hook |
| --- | --- | --- | --- |
| **Launch** | Flash firmware (`load` / `loadFiles`) and reset + halt (e.g., OpenOCD `monitor reset halt`, J-Link `monitor halt` → `load` → `monitor reset`). | `overrideLaunchCommands` | `postLaunchCommands` |
| **Attach** | Halt target (e.g., `monitor halt`). | `overrideAttachCommands` | `postAttachCommands` |

:::caution[Halted-state expectation]
With the default server commands (and a cooperating gdb-server), the target is **halted** at the end of Stage 3. Because `override*` and `post*` hooks allow arbitrary GDB commands, `mcu-debug` cannot *guarantee* the core is halted:

- If your custom commands leave the target **running**, `mcu-debug` detects `isRunning()` in `postStartServer()`, logs *"Target is running after initial connection commands. Skipping session mode commands."*, and skips Stage 5 (`runToEntryPoint`, `postStartSessionCommands`, and `breakAfterReset` will not run).
- Built-in RTT also optionally zeroes any stale RTT control-block search ID in RAM right after Stage 3 while the core is halted (`rttConfig.clearSearch`, enabled by default) so a reset does not print leftover garbage from a previous run; set `clearSearch: false` if you want target RAM left completely untouched.
:::

### Stage 4 — DAP Handshake & Initial Breakpoints

1. `mcu-debug` responds to the DAP `launch` / `attach` request and emits `InitializedEvent`.
2. The client (VS Code or CLI) sends its initial `setBreakpoints`, `setFunctionBreakpoints`, `setDataBreakpoints`, and `setExceptionBreakpoints` requests, followed by `configurationDone`.
3. `SeqDebugSession` serializes all incoming client requests so each finishes and sends its DAP response before the next begins — normalizing differences between DAP clients.
4. `mcu-debug` waits for `configurationDone` **before** entering Stage 5. All initial breakpoints are installed while the target is halted, avoiding extra interrupt/continue cycles (while background symbol loading continues in parallel).

### Stage 5 — Session Mode Commands (`runSessionModeCommands`)

1. Runs server-side SWO / gdb-server RTT commands (`swoAndRTTCommands()`).
2. Evaluates session mode and `launch.json` flags:

| Mode & Settings | Temporary entry breakpoint? | Session commands run | Final target state |
| --- | --- | --- | --- |
| **Launch** with `noDebug: true` | No | None | **Running** (`continue`) |
| **Launch** with `runToEntryPoint` set | Yes (`-break-insert -t <entry>`) | `postStartSessionCommands` | **Running** toward `<entry>` (`breakAfterReset` is ignored) |
| **Launch** with `breakAfterReset: true` (no `runToEntryPoint`) | No | `postStartSessionCommands` | **Stopped** (flushes registers, emits `StoppedEvent`) |
| **Launch** with `breakAfterReset: false` (no `runToEntryPoint`) | No | `postStartSessionCommands` | **Running** (`continue`) |
| **Attach** with `noDebug: true` | No | None | **Running** (`continue`) |
| **Attach** (normal debug) | No | None | **Stopped** (flushes registers, emits `StoppedEvent`) |

3. If `postStartSessionCommands` (or `postResetSessionCommands` on reset) is non-empty, `mcu-debug` watches for `running`/`stopped` transitions (for commands such as `stepi`) and waits briefly (200 ms, up to 1 s if still transitioning) for GDB and the gdb-server to settle before continuing or reporting the stopped state.
4. Finally, `mcu-debug` awaits background symbol/debug-helper/post-init promises and emits `PostInitializedEvent`.

---

## Reset / Restart Lifecycle

Triggering a restart / reset in VS Code (or via CLI) runs `doResetDevice()`:

```text
1. Suppress intermediate `StoppedEvent` notifications
2. preResetCommands
3. overrideResetCommands  OR server default resetCommands()
     (e.g. OpenOCD `monitor reset halt`, J-Link `monitor halt` + `monitor reset`)
4. postResetCommands
5. Trigger chained child resets (if `chainedConfigurations.enabled`)
6. runSessionModeCommands (in Reset mode):
     ├── Server swoAndRTTCommands()
     ├── If `runToEntryPoint`: `-break-insert -t <runToEntryPoint>`
     ├── postResetSessionCommands (waits briefly for state to settle)
     └── Continue (if `noDebug`, `runToEntryPoint`, or `!breakAfterReset`)
         OR flush registers + emit `StoppedEvent` (if `breakAfterReset: true`)
```

As with launch, default `resetCommands()` leave the target halted before `postResetSessionCommands` and `runToEntryPoint` run; if custom `overrideResetCommands` or `postResetCommands` resume the target (or the gdb-server does not halt on reset), subsequent commands may behave unexpectedly.

---

## End-of-Session Lifecycle

When you stop or detach from a debug session:

1. Disposes background services (live watch, RTT, disassembly/debug helper).
2. If the target is running, sends `-exec-interrupt` so GDB can safely clean up.
3. Silently deletes all active breakpoints.
4. Runs **`overridePreEndSessionCommands`** (if configured), followed by a brief 50 ms settle pause.
5. Sends `-target-detach` (on detach) and `-target-disconnect`, then stops GDB and asks the Probe Agent to terminate the gdb-server.

---

## Quick Reference: All Command Hooks

| Hook | Runs when | Target / GDB state |
| --- | --- | --- |
| `preConnectCommands` | Before `-target-select` (launch & attach) | GDB running, **not** connected to server |
| `preLaunchCommands` | After `-target-select`, before `launchCommands` | Connected to server (`monitor` works) |
| `overrideLaunchCommands` | Replaces default `launchCommands()` (flash + reset halt) | Connected to server |
| `postLaunchCommands` | After `launchCommands`, before `InitializedEvent` / breakpoints | Expected halted |
| `preAttachCommands` | After `-target-select`, before `attachCommands` | Connected to server (`monitor` works) |
| `overrideAttachCommands` | Replaces default `attachCommands()` (halt) | Connected to server |
| `postAttachCommands` | After `attachCommands`, before `InitializedEvent` / breakpoints | Expected halted |
| `postStartSessionCommands` | Launch only — after `configurationDone` & initial breakpoints, before `continue` / `StoppedEvent` | Halted, all initial breakpoints installed |
| `preResetCommands` | Reset — before `resetCommands` | Connected to server |
| `overrideResetCommands` | Reset — replaces default `resetCommands()` | Connected to server |
| `postResetCommands` | Reset — after `resetCommands`, before `postResetSessionCommands` | Expected halted |
| `postResetSessionCommands` | Reset — after `postResetCommands`, before `continue` / `StoppedEvent` | Expected halted |
| `overridePreEndSessionCommands` | Disconnect / Terminate — after halting & clearing breakpoints, before detach/disconnect | Halted, breakpoints cleared |

For full property definitions and types, see [launch.json Properties](../reference/launch-properties.md) and [How mcu-debug Works](./how-it-works.md).
