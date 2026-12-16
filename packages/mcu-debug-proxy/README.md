# MCU-Debug Proxy Server

Companion extension for [MCU-Debug](https://marketplace.visualstudio.com/items?itemName=mcu-debug.mcu-debug).
Install it on the machine your debug probe is **physically plugged into**, and MCU-Debug can drive
that probe from an editor running somewhere else — inside WSL, a dev container, or on another
machine over SSH.

> **This extension does nothing on its own.** It has no UI and no debug configuration of its own.
> It exists so that the main MCU-Debug extension can reach a probe that is not on the same machine
> as your source code.

## Do I need it?

| Your setup                                            | Do you use it? | Install it on  |
| ----------------------------------------------------- | -------------- | -------------- |
| Editor and probe on the same machine, no container    | No             | —              |
| Workspace in WSL, probe plugged into the Windows host | Yes            | Windows        |
| Workspace in a dev container, probe on the host       | Yes            | The host       |
| Workspace on your laptop, probe on a lab server       | Yes            | The lab server |

**You most likely arrived here because MCU-Debug offered to install it.** MCU-Debug looks for this
extension at runtime, and only for a configuration that actually needs it — one reaching a probe on
a different machine than your workspace. When it is needed and missing, you are told why and
offered the install. Purely local debugging never asks, and having it installed anyway costs you
nothing: no UI, nothing running.

> ⚠️ **Uninstalling it no longer breaks MCU-Debug, and keeping it is lightweight.**
> Up to v0.1.14 this extension was a declared dependency and VS Code refused to load MCU-Debug
> without it. Today a missing proxy only costs you a prompt when you next need remote debugging.
> This extension is pure TypeScript (~100 KB) and versioned independently from MCU-Debug — when a
> remote workspace starts debugging, MCU-Debug automatically provisions its exact matching
> `mcu-debug-agent` binary into `~/.mcu-debug/bin/agents/<version>/` on this machine, so the proxy
> rarely needs updating.

## How it works

Your workspace — source, compilers, `launch.json`, GDB — stays where it is. The probe stays where
it is. This extension runs next to the probe and presents it to the debug adapter as though it
were local.

```
   Workspace  (WSL / container / laptop)          Probe host  (Windows / lab server)
  ┌──────────────────────────────────┐          ┌──────────────────────────────────┐
  │  Source, compilers, launch.json  │          │  MCU-Debug Proxy Server          │
  │  MCU-Debug extension             │          │    (this extension)              │
  │  Debug Adapter                   │          │        │                         │
  │  GDB                             │          │        ▼                         │
  │  Views: RTT, SWO, UART,          │          │  gdb-server (OpenOCD, J-Link…)   │
  │         Memory, RTOS, SVD        │          │        │                         │
  │            │                     │          │        ▼                         │
  │       Proxy Client ──────────────┼──────────┼──▶  Debug Probe  ──▶  MCU        │
  └──────────────────────────────────┘          └──────────────────────────────────┘
```

The proxy owns the gdb-server lifecycle on the probe side and tunnels GDB, RTT, SWO and serial
traffic back to the workspace, so telemetry appears in your editor exactly as it would locally.

## Where it gets installed

VS Code decides this for you, and it is worth knowing why it looks backwards. This extension is
marked as a *UI* extension, so when you open a folder in WSL or a container, VS Code keeps it on
your host machine and copies only the main MCU-Debug extension into the remote environment. That
is the correct split: **the proxy has to run where the probe is.**

For WSL and dev containers, the connection is detected automatically. For a lab server, point
`hostConfig` at it in your `launch.json` and the extension deploys and starts what it needs over
SSH.

## Supported topologies

| Topology                                                                  | Use case                                         | Setup                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------ | ---------------------------------------- |
| [WSL](https://mcu-debug.github.io/mcu-debug/docs/remote/wsl)              | Linux dev environment, probe on the Windows host | Auto-detected; minimal config            |
| [Docker](https://mcu-debug.github.io/mcu-debug/docs/remote/docker)        | Dev container, probe on the Docker host          | Auto-detected; `hostConfig.type: "auto"` |
| [SSH / lab server](https://mcu-debug.github.io/mcu-debug/docs/remote/ssh) | Probe on a shared server, you on a laptop        | Explicit `hostConfig` with a host name   |

Full guide: [Remote Debugging](https://mcu-debug.github.io/mcu-debug/docs/remote).

## Diagnostics

This extension does not register any user-facing Command Palette entries — MCU-Debug drives it
automatically when a remote debug session starts. To inspect the proxy or running Probe Agent, use
the diagnostic commands provided by **MCU-Debug**:

| Command                                      | Purpose                                                                |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| `MCU-Debug Developer: Check Proxy Extension` | Verify that this companion extension is reachable and check its version |
| `MCU-Debug Developer: Show Probe Agent Status` | Show running Probe Agent instances, active sessions, and log paths     |

## Status

This extension is a lightweight pure-TypeScript UI companion for MCU-Debug and is versioned
independently (MCU-Debug checks a minimum compatible proxy version and supplies its own matching
Probe Agent binary automatically). Please report anything that misbehaves — remote setups vary
enormously and real-world reports are the most useful thing we can get.

- [Issues](https://github.com/mcu-debug/mcu-debug/issues)
- [Changelog](https://github.com/mcu-debug/mcu-debug/blob/main/packages/mcu-debug-proxy/CHANGELOG.md)

## License

Apache-2.0. See [LICENSE](https://github.com/mcu-debug/mcu-debug/blob/main/LICENSE-APACHE).
