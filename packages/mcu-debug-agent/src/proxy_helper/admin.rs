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

//! Admin control channel (Tier 1, Phase C).
//!
//! Proxy-global operations — `status`, `shutdown`, `serialClose` — travel over the **same**
//! listener as sessions. A newly accepted connection is discriminated by its
//! first byte: a funnel session's first frame is a control message on stream 0
//! (first byte `0x00`); an admin request is a single line of JSON (first byte
//! `{`). See `discriminate` and `run.rs`'s accept loop.
//!
//! Wire format: one line of JSON in, one line of JSON out, then close.

use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};

use crate::proxy_helper::lifetime::Lifetime;
use crate::proxy_helper::singleton::{self, Endpoint};

/// How a freshly accepted connection should be handled.
pub enum Kind {
    /// Funnel session (first byte `0x00`).
    Session,
    /// Admin request (first byte `{`).
    Admin,
    /// Neither — silent client, timeout, or junk. Close it.
    Unknown,
}

/// Peek (non-destructively) at the first byte to classify the connection.
/// Uses a read timeout so a client that connects but sends nothing can't stall
/// the handling thread forever.
pub fn discriminate(stream: &TcpStream) -> Kind {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut b = [0u8; 1];
    let kind = match stream.peek(&mut b) {
        Ok(1) if b[0] == 0x00 => Kind::Session,
        Ok(1) if b[0] == b'{' => Kind::Admin,
        _ => Kind::Unknown,
    };
    // Restore blocking reads for the session path (peek doesn't consume, so the
    // funnel stream is intact).
    let _ = stream.set_read_timeout(None);
    kind
}

// ── Wire types ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminRequest {
    pub v: u32,
    /// `"status"` | `"shutdown"` | `"upgrade"` | `"serialClose"` | `"widen"` | `"narrow"`.
    pub cmd: String,
    #[serde(default)]
    pub token: String,
    /// For `shutdown`: drain (wait for sessions) vs. … (Phase C only drains).
    #[serde(default)]
    pub graceful: bool,
    /// For `upgrade`: the requesting (newer) proxy's version. The running proxy
    /// steps down only if this is strictly newer than its own.
    #[serde(default)]
    pub version: String,
    /// For `serialClose`: the port path to force-close, or `"all"` for every open
    /// port. Empty for every other command.
    #[serde(default)]
    pub path: String,
    /// For `widen`/`narrow`: the interface address to start or stop accepting on.
    /// Empty for every other command.
    #[serde(default)]
    pub host: String,
    /// For `upgrade`: the requester's build -- the commit it was compiled from, plus `+dirty`.
    ///
    /// The evidence that justifies a same-version handover when the two binaries live at different
    /// paths, where `exe` is deliberately incomparable. Self-reported like `exe`, and safe for the
    /// same reason: the running proxy re-derives the decision, and `decide_handover` treats an
    /// empty or `"unknown"` value as no evidence rather than as a difference.
    #[serde(default)]
    pub build: String,
    /// For `upgrade`: the requester's executable path and mtime, which is what lets a
    /// *same-version* handover be justified (the binary was replaced in place).
    ///
    /// Self-reported, and safe to be: the running proxy checks it against its own stamp
    /// with [`singleton::decide_handover`], and every field can only *narrow* the outcome
    /// — a lie about the path makes acceptance harder, not easier. Combined with the
    /// loopback requirement on `upgrade`, a caller able to abuse this could already have
    /// sent `shutdown`.
    #[serde(default)]
    pub exe: singleton::ExeStamp,
}

#[derive(Debug, Clone, Serialize, Deserialize, ts_rs::TS)]
#[ts(export, export_to = "proxy-protocol/")]
pub struct StatusInfo {
    pub pid: u32,
    pub version: String,
    pub port: u16,
    pub instance: String,
    pub state: String,
    /// Active refs = live sessions + (window keep-alive, if `--heartbeat`).
    pub active_refs: usize,
    pub uptime_secs: u64,
    /// Every address this proxy accepts on. `default` so a status reply from an older
    /// proxy (during an upgrade handover) still parses.
    #[serde(default)]
    pub hosts: Vec<String>,
    /// Serial ports this proxy currently holds open. `default` so a status reply
    /// from an older proxy (during an upgrade handover) still parses.
    #[serde(default)]
    pub serial_ports: Vec<crate::proxy_helper::proxy_server::SerialStatus>,
    /// Which executable this proxy is serving from, and whether that file has been
    /// replaced since it started — the difference between "running the build you think
    /// it is" and "still serving code that no longer exists on disk". `default` so a
    /// reply from an older proxy (which happens mid-handover) still parses.
    #[serde(default)]
    pub exe: singleton::ExeStatus,
    /// Path to the active log file for this proxy instance, or `None` if file logging failed
    /// to initialize. `default` so a status reply from an older proxy (during an upgrade
    /// handover) still parses.
    #[serde(default)]
    pub log_file: Option<String>,
    /// Wire-protocol generation spoken by this proxy ([`singleton::FUNNEL_PROTOCOL_VERSION`]).
    /// `0` when parsed from an older proxy predating the field.
    #[serde(default)]
    pub protocol_version: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminResponse {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<StatusInfo>,
    /// Human-readable note (e.g. "draining: 2 active session(s)").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// For `serialClose`: the port paths actually closed. Empty means nothing
    /// matched, which is still `ok: true` — the requested end state holds either way.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub closed: Vec<String>,
    /// For `widen`/`narrow`: every address the proxy accepts on after the change.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hosts: Vec<String>,
}

impl AdminResponse {
    fn err(msg: impl Into<String>) -> Self {
        AdminResponse {
            ok: false,
            error: Some(msg.into()),
            status: None,
            message: None,
            closed: Vec::new(),
            hosts: Vec::new(),
        }
    }
}

// ── Line-JSON framing ─────────────────────────────────────────────────────────

/// Read a single `\n`-terminated line without over-reading past it (so the
/// funnel stream is never disturbed if we misclassify).
fn read_line(stream: &mut TcpStream) -> Result<String> {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        match stream.read(&mut byte)? {
            0 => break,
            _ => {
                if byte[0] == b'\n' {
                    break;
                }
                buf.push(byte[0]);
                if buf.len() > 64 * 1024 {
                    bail!("admin request line too long");
                }
            }
        }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn write_line(stream: &mut TcpStream, resp: &AdminResponse) -> Result<()> {
    let mut s = serde_json::to_string(resp)?;
    s.push('\n');
    stream.write_all(s.as_bytes())?;
    stream.flush()?;
    Ok(())
}

// ── Server side ───────────────────────────────────────────────────────────────

/// Agent-global state the admin handler needs. One is built in `run()` and
/// shared (via `Arc`) with every admin connection.
pub struct AdminContext {
    pub token: String,
    pub lifetime: Arc<Lifetime>,
    pub draining: Arc<AtomicBool>,
    /// Set on `upgrade`: this proxy has handed its identity to a newer one, so on
    /// exit it must release the lock early and NOT delete `endpoint.json` (the
    /// successor owns it).
    pub superseded: Arc<AtomicBool>,
    pub stop_flag: Arc<AtomicBool>,
    /// Needed to wake every blocked `accept()` on shutdown, not just the published
    /// address. This is an `Arc` cycle (an accept loop holds this context, which holds
    /// the set) but a self-limiting one: the accept threads exit during shutdown, which
    /// drops their closures and breaks it.
    pub accept_set: Arc<crate::proxy_helper::listeners::AcceptSet>,
    /// Open serial ports, for `--status` reporting and `--close-serial`. The admin
    /// path is the only operator-level way to release a device that a wedged client
    /// is still holding.
    pub serial_registry: crate::proxy_helper::proxy_server::SerialPortRegistry,
    /// Live client connections, so `begin_drain` / `begin_upgrade` can close serial-only
    /// connections immediately while letting active gdb-server sessions finish cleanly.
    pub active_sessions: Arc<crate::proxy_helper::proxy_server::ActiveSessionRegistry>,
    pub local_port: u16,
    pub endpoint_path: PathBuf,
    pub pid: u32,
    pub version: String,
    pub instance: String,
    pub started_at_unix: u64,
    /// This proxy's executable as stamped at *its* startup — the incumbent half of the
    /// comparison in [`singleton::decide_handover`]. Never re-stat it: the file may have
    /// been replaced since, which is exactly the condition being detected.
    pub exe: singleton::ExeStamp,
    /// The commit this proxy was compiled from. Fixed at compile time, so unlike `exe` it cannot
    /// go stale — which is what makes it the more reliable half of the same comparison.
    pub build: String,
    /// Path to the active log file for this proxy instance, if file logging initialized.
    pub log_file: Option<String>,
}

/// Handle one admin connection: read the request line, act, reply, close.
pub fn handle(mut stream: TcpStream, ctx: &Arc<AdminContext>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    // Some commands are restricted to local callers, so the peer address has to be
    // read from the socket -- never from the request, which the peer controls.
    let peer_is_loopback = stream.peer_addr().map(|a| a.ip().is_loopback()).unwrap_or(false);
    let resp = match read_line(&mut stream)
        .and_then(|l| serde_json::from_str::<AdminRequest>(l.trim()).context("invalid admin request JSON"))
    {
        Ok(req) if req.token != ctx.token => AdminResponse::err("bad token"),
        Ok(req) => dispatch(&req, ctx, peer_is_loopback),
        Err(e) => AdminResponse::err(format!("{e:#}")),
    };
    let _ = write_line(&mut stream, &resp);
    let _ = stream.shutdown(Shutdown::Both);
}

fn dispatch(req: &AdminRequest, ctx: &Arc<AdminContext>, peer_is_loopback: bool) -> AdminResponse {
    match req.cmd.as_str() {
        "status" => AdminResponse {
            ok: true,
            error: None,
            message: None,
            status: Some(StatusInfo {
                pid: ctx.pid,
                version: ctx.version.clone(),
                port: ctx.local_port,
                instance: ctx.instance.clone(),
                state: if ctx.draining.load(Ordering::SeqCst) {
                    singleton::STATE_DRAINING.into()
                } else {
                    singleton::STATE_ACTIVE.into()
                },
                active_refs: ctx.lifetime.count(),
                uptime_secs: Endpoint::now_unix().saturating_sub(ctx.started_at_unix),
                hosts: ctx.accept_set.hosts(),
                serial_ports: crate::proxy_helper::proxy_server::serial_status(&ctx.serial_registry),
                // Stat-ed here, not by the caller: we are the only process that knows what
                // we started with, and the one certain to share a filesystem with the file.
                exe: singleton::ExeStatus::describe(&ctx.exe),
                log_file: ctx.log_file.clone(),
                protocol_version: singleton::FUNNEL_PROTOCOL_VERSION,
            }),
            closed: Vec::new(),
            hosts: Vec::new(),
        },
        "shutdown" => begin_drain(ctx),
        "upgrade" => begin_upgrade(req, ctx, peer_is_loopback),
        "serialClose" => close_serial(req, ctx),
        "widen" => widen(req, ctx, peer_is_loopback),
        "narrow" => narrow(req, ctx, peer_is_loopback),
        other => AdminResponse::err(format!("unknown admin cmd: {other}")),
    }
}

/// Hand off to a newer proxy: stop accepting immediately (so the lock is
/// released for the successor at once), keep serving existing sessions to
/// completion, and do not delete `endpoint.json` on exit. Idempotent.
fn begin_upgrade(req: &AdminRequest, ctx: &Arc<AdminContext>, peer_is_loopback: bool) -> AdminResponse {
    // Local-only, unlike `shutdown`. Replacing the binary is inherently a local act, so
    // there is no legitimate remote upgrade to support — and accepting a same-version
    // handover on self-reported file evidence is not something to expose off-box. (An
    // off-box `shutdown` does have a use: draining a lab daemon from elsewhere.)
    if !peer_is_loopback {
        return AdminResponse::err("upgrade may only be requested from loopback");
    }
    // Re-derive the decision instead of trusting the requester's: same function, same
    // inputs, so a challenger cannot argue its way past the rule. `true` for
    // auto_upgrade — the env var gates whether a launch *asks*, never whether we agree,
    // because a daemon started by an ordinary window must still be replaceable.
    let decision = singleton::decide_handover(
        &req.version,
        &req.build,
        &req.exe,
        &ctx.version,
        &ctx.build,
        &ctx.exe,
        true,
    );
    let reason = match decision {
        singleton::Handover::Reuse => {
            return AdminResponse::err(format!(
                "requester v{} ({}) does not supersede running v{} ({}) (exe {} vs {})",
                req.version,
                if req.build.is_empty() {
                    "build unknown"
                } else {
                    &req.build
                },
                ctx.version,
                if ctx.build.is_empty() {
                    "build unknown"
                } else {
                    &ctx.build
                },
                req.exe.mtime_ms.map(|m| m.to_string()).unwrap_or_else(|| "?".into()),
                ctx.exe.mtime_ms.map(|m| m.to_string()).unwrap_or_else(|| "?".into()),
            ));
        }
        singleton::Handover::UpgradeByVersion => "newer version",
        singleton::Handover::UpgradeByExe => "same version, newer executable",
        singleton::Handover::UpgradeByBuild => "same version, different build",
    };
    let first = !ctx.superseded.swap(true, Ordering::SeqCst);
    if first {
        ctx.draining.store(true, Ordering::SeqCst);
    }
    let (debug_sessions, closed_non_debug) = ctx.active_sessions.drain_non_debug();
    if first {
        if let Ok(mut ep) = singleton::read_endpoint(&ctx.endpoint_path) {
            ep.state = singleton::STATE_DRAINING.into();
            let _ = singleton::write_endpoint_atomic(&ctx.endpoint_path, &ep);
        }
        // Break the accept loop NOW so run() releases the lock immediately; the
        // successor is waiting to acquire it. Existing debug sessions keep running while
        // serial-only connections close immediately so they release COM/USB ports.
        log::info!(
            "Superseded by v{} ({reason}) — releasing identity; {debug_sessions} debug session(s) finish here, closed {closed_non_debug} serial-only connection(s)",
            req.version
        );
        crate::proxy_helper::run::trigger_graceful_shutdown(&ctx.stop_flag, &ctx.accept_set);
    }
    let message = if debug_sessions == 0 {
        if closed_non_debug > 0 {
            format!("superseded: releasing lock (closed {closed_non_debug} serial-only connection(s))")
        } else {
            "superseded: releasing lock".to_string()
        }
    } else {
        format!("superseded: releasing lock; {debug_sessions} active debug session(s) finish on the old proxy")
    };
    AdminResponse {
        ok: true,
        error: None,
        status: None,
        message: Some(message),
        closed: Vec::new(),
        hosts: Vec::new(),
    }
}

/// Enter drain: give up the instance immediately and exit once the last *existing*
/// session ends. Idempotent. The same shape as an upgrade hand-off, minus the successor
/// — `run()` releases the lock and removes `endpoint.json` as soon as the accept loops stop.
fn begin_drain(ctx: &Arc<AdminContext>) -> AdminResponse {
    let first = !ctx.draining.swap(true, Ordering::SeqCst);
    let (debug_sessions, closed_non_debug) = ctx.active_sessions.drain_non_debug();

    if first {
        // Say so. Without this the only evidence a drain ever started was the stream of
        // refusals that followed it, with nothing to explain them.
        log::info!(
            "Drain requested — {debug_sessions} active debug session(s), closing {closed_non_debug} serial-only connection(s); releasing the instance"
        );
        // Mark the record first: run() removes it once the accept loops exit, and until
        // then this is what tells a reader the instance is on its way out.
        if let Ok(mut ep) = singleton::read_endpoint(&ctx.endpoint_path) {
            ep.state = singleton::STATE_DRAINING.into();
            let _ = singleton::write_endpoint_atomic(&ctx.endpoint_path, &ep);
        }
        // Give up the instance *now*, exactly as an upgrade does, rather than holding it
        // until the last session ends. Serial-only connections are closed immediately so
        // they release OS serial ports and let the proxy exit promptly when no gdb-server
        // session is active; active gdb-server sessions are still served to completion.
        crate::proxy_helper::run::trigger_graceful_shutdown(&ctx.stop_flag, &ctx.accept_set);
    }

    let message = if debug_sessions == 0 {
        if closed_non_debug > 0 {
            format!("shutting down (closed {closed_non_debug} serial-only connection(s))")
        } else {
            "shutting down".to_string()
        }
    } else {
        format!("draining: {debug_sessions} active debug session(s); will exit when they finish")
    };

    AdminResponse {
        ok: true,
        error: None,
        status: None,
        message: Some(message),
        closed: Vec::new(),
        hosts: Vec::new(),
    }
}

/// Force-close one serial port (or all of them), whoever is using it.
///
/// The operator counterpart to `serial.close`, which is cooperative and per-client:
/// a wedged client that never closes would otherwise pin a device for the life of the
/// proxy, with no way to take it back.
///
/// Closing nothing is **not** an error. `--close-serial <path>` asks for the port to
/// end up closed, and if it was not open the caller's goal already holds; failing here
/// would only make scripts special-case the benign outcome.
fn close_serial(req: &AdminRequest, ctx: &Arc<AdminContext>) -> AdminResponse {
    if req.path.is_empty() {
        return AdminResponse::err("serialClose requires a path (or \"all\")");
    }
    let closed = crate::proxy_helper::proxy_server::force_close_serial(&ctx.serial_registry, &req.path);
    let message = match (closed.is_empty(), req.path.as_str()) {
        (true, crate::proxy_helper::proxy_server::CLOSE_ALL_SERIAL) => "no serial ports are open".to_string(),
        (true, path) => format!("no open serial port matched '{path}'"),
        (false, _) => format!("closed {} serial port(s)", closed.len()),
    };
    AdminResponse {
        ok: true,
        error: None,
        status: None,
        message: Some(message),
        closed,
        hosts: Vec::new(),
    }
}

/// Start accepting on an additional interface address, without disturbing any
/// existing listener or live session.
///
/// **Loopback callers only.** The token is a shared secret readable from
/// `endpoint.json` by any local user, which is an acceptable boundary for a local
/// tool. Once the proxy is bound off-loopback, that same token would let a remote
/// caller widen it further — so reachability must only ever be *granted* from the
/// machine the proxy runs on, never from the network it was just exposed to.
fn widen(req: &AdminRequest, ctx: &Arc<AdminContext>, peer_is_loopback: bool) -> AdminResponse {
    if !peer_is_loopback {
        return AdminResponse::err("widen may only be requested from loopback");
    }
    let host = match req.host.parse::<std::net::Ipv4Addr>() {
        Ok(h) => h,
        Err(e) => return AdminResponse::err(format!("invalid host '{}': {e}", req.host)),
    };
    match ctx.accept_set.widen(host, ctx.local_port) {
        Ok(addr) => {
            let hosts = ctx.accept_set.hosts();
            publish_hosts(ctx, &hosts);
            log::info!("Widened: now accepting on {addr}");
            AdminResponse {
                ok: true,
                error: None,
                status: None,
                message: Some(format!("accepting on {addr}")),
                closed: Vec::new(),
                hosts,
            }
        }
        Err(e) => AdminResponse::err(e),
    }
}

/// Stop accepting on an address added by [`widen`]. Sessions already accepted there
/// keep running; only the door closes.
fn narrow(req: &AdminRequest, ctx: &Arc<AdminContext>, peer_is_loopback: bool) -> AdminResponse {
    if !peer_is_loopback {
        return AdminResponse::err("narrow may only be requested from loopback");
    }
    let host = match req.host.parse::<std::net::Ipv4Addr>() {
        Ok(h) => h,
        Err(e) => return AdminResponse::err(format!("invalid host '{}': {e}", req.host)),
    };
    match ctx.accept_set.narrow(host, ctx.local_port) {
        Ok(removed) => {
            let hosts = ctx.accept_set.hosts();
            publish_hosts(ctx, &hosts);
            AdminResponse {
                ok: true,
                error: None,
                status: None,
                message: Some(if removed {
                    format!("stopped accepting on {host}")
                } else {
                    format!("was not accepting on {host}")
                }),
                closed: Vec::new(),
                hosts,
            }
        }
        Err(e) => AdminResponse::err(e),
    }
}

/// Republish the endpoint's host list so a later discovery read reflects reality.
/// Best-effort: the proxy is already serving the new address either way, and failing
/// the request over a file write would be worse than a stale anchor.
fn publish_hosts(ctx: &Arc<AdminContext>, hosts: &[String]) {
    if let Ok(mut ep) = singleton::read_endpoint(&ctx.endpoint_path) {
        ep.hosts = hosts.to_vec();
        if let Err(e) = singleton::write_endpoint_atomic(&ctx.endpoint_path, &ep) {
            log::warn!("could not republish endpoint hosts: {e:#}");
        }
    }
}

// ── Client side (invoked by `mcu-debug-agent proxy --status` / `--shutdown`) ─────────────

/// Ask the running proxy to step down in favor of us.
/// Returns once it has acknowledged (it releases its lock right after).
///
/// `my_exe` is what justifies a *same-version* handover — the running proxy re-derives the
/// decision from it rather than taking our word for the outcome.
pub fn request_upgrade(
    endpoint: &Endpoint,
    my_version: &str,
    my_build: &str,
    my_exe: &singleton::ExeStamp,
) -> Result<AdminResponse> {
    let req = AdminRequest {
        v: 1,
        cmd: "upgrade".into(),
        token: endpoint.token.clone(),
        graceful: true,
        path: String::new(),
        host: String::new(),
        version: my_version.into(),
        build: my_build.into(),
        exe: my_exe.clone(),
    };
    let resp = query(endpoint, &req)?;
    if !resp.ok {
        bail!("running proxy refused handover: {}", resp.error.unwrap_or_default());
    }
    Ok(resp)
}

/// Send an admin request to the running proxy for `endpoint` and return its reply.
pub fn query(endpoint: &Endpoint, req: &AdminRequest) -> Result<AdminResponse> {
    let mut stream = TcpStream::connect(("127.0.0.1", endpoint.port))
        .with_context(|| format!("could not connect to proxy on port {}", endpoint.port))?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut line = serde_json::to_string(req)?;
    line.push('\n');
    stream.write_all(line.as_bytes())?;
    stream.flush()?;
    let reply = read_line(&mut stream)?;
    serde_json::from_str(reply.trim()).context("invalid admin reply JSON")
}
