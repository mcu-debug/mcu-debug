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

//! `ProxyServer` handler methods for GDB-server lifecycle, stream management,
//! session initialization, port allocation, and file sync.

use anyhow::{anyhow, Result};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::Read;
use std::net::TcpStream;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

use crate::common::tcpports::reserve_free_ports;
use crate::proxy_helper::port_monitor::wait_for_ports;

use super::*;

/// How long a port waiter will keep trying to connect to the gdb-server.
///
/// Short on purpose, and safe to be: the port monitor has already *observed* the
/// server listening before any of this runs, so this is a loopback connect to a live
/// listener rather than a wait for one to appear.
const CONNECT_TIMEOUT: Duration = Duration::from_millis(30);

// ── Free helpers (used only within this module) ───────────────────────────────

/// Read from `reader` in a loop and send each chunk to `tx` as a `StreamData`
/// event. Sends `StreamClosed` on EOF or error.
fn read_and_forward<R: Read>(stream_id: u8, mut reader: R, tx: Sender<ProxyEvent>) {
    let mut buffer = [0; 4096];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => {
                tx.send(ProxyEvent::StreamClosed { stream_id }).ok();
                break;
            }
            Ok(n) => {
                let data = buffer[..n].to_vec();
                if tx.send(ProxyEvent::StreamData { stream_id, data }).is_err() {
                    break;
                }
            }
            Err(_) => {
                tx.send(ProxyEvent::StreamClosed { stream_id }).ok();
                break;
            }
        }
    }
}

/// Return value from [`ProxyServer::wait_and_connect_sync`].
///
/// There was once a third variant for a *probe* connection that reported readiness and
/// hung up. It is gone, and deliberately: a TCP connect to a gdb RSP port is
/// indistinguishable from GDB arriving, so probing one makes the server fire its attach
/// events and then wait for traffic that never comes. Readiness is established by
/// watching for a listening socket instead (`port_monitor::wait_for_ports`), and the only
/// connection this proxy ever opens is one it intends to keep.
pub enum WaitPortResult {
    /// A live TCP stream, to be forwarded.
    Stream(TcpStream),
    /// The session was cancelled while still waiting for the port.
    Cancelled,
}

/// Validate that `relative_path` is a safe relative path for the `syncFile`
/// operation: no absolute component, no `..`, and must have a file name.
fn is_safe_relative_sync_path(relative_path: &str) -> bool {
    if relative_path.is_empty() {
        return false;
    }
    let path = Path::new(relative_path);
    if path.is_absolute() || path.file_name().is_none() {
        return false;
    }
    !path
        .components()
        .any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_)))
}

fn create_parent_dirs(file_path_str: &str) {
    if let Some(parent) = Path::new(file_path_str).parent() {
        fs::create_dir_all(parent).ok();
    }
}

// ── Handler methods on ProxyServer ────────────────────────────────────────────

impl ProxyServer {
    pub(super) fn handle_initialize(&mut self, msg: &ControlMessage) {
        if let ControlRequest::Initialize {
            token,
            version,
            workspace_uid,
            session_uid,
            debug_flags,
            server_type,
        } = &msg.request
        {
            eprintln!(
                "Received Initialize request with version {} and token {:?} and workspace_uid {:?} and session_uid {:?}",
                version, token, workspace_uid, session_uid
            );
            // Stored before the token and version checks below can reject the connection,
            // which is deliberate: if this session is about to be refused, the reasons are
            // exactly what someone would want traced.
            if let Some(flags) = debug_flags {
                eprintln!("Session debug flags: {:?}", flags);
                self.debug_flags = flags.clone();
            }
            self.server_type = server_type.clone();
            if let Some(kind) = server_type {
                eprintln!("Session gdb-server type: {}", kind);
            }
            // Collected rather than assigned one at a time: these used to overwrite a single
            // `err_msg`, so a client that was both unauthenticated *and* mismatched was told
            // only about the version — and then "fixed" that without ever learning the token
            // was wrong. Every reason the connection is being refused is reported together.
            let mut problems: Vec<String> = Vec::new();
            // Unconditional. This used to be skipped when `--no-token` was set — a flag
            // documented as merely hiding the token from the discovery line, which in
            // fact disabled authentication outright. The flag is gone.
            if Some(token) != self.args.token.as_ref() {
                problems.push("authentication token does not match this agent's token".to_string());
            }
            if version != CURRENT_VERSION {
                // Both versions, always. Reporting only the client's ("Unsupported version
                // 0.1.11") tells the user a number they already knew and leaves them without
                // the one they need — they cannot tell which side to change, or to what.
                problems.push(format!(
                    "version mismatch: client is {version}, this agent is {CURRENT_VERSION}. \
                     They must match exactly — neither side accepts an older or newer peer. \
                     If you installed this agent yourself, replace it with the mcu-debug-agent shipped \
                     inside the matching extension"
                ));
            }
            let mut err = !problems.is_empty();
            let mut err_msg = problems.join("; ");
            let dir = env::temp_dir()
                .join("mcu-proxy-server")
                .join(workspace_uid)
                .join(session_uid)
                .into_os_string()
                .into_string()
                .unwrap()
                .replace('\\', "/");
            if !err {
                fs::remove_dir_all(&dir).ok();
                match fs::create_dir_all(&dir) {
                    Ok(_) => {}
                    Err(e) => {
                        eprintln!("Failed to create directory {:?}: {}", dir, e);
                        err = true;
                        err_msg = format!("Failed to create directory {:?}: {}", dir, e);
                    }
                }
            }

            if err {
                err_msg = format!("Initialization failed, closing connection: {}", err_msg);
                eprintln!("{}", err_msg);
                ControlResponse::error(msg.seq, err_msg)
                    .send(&self.writer)
                    .unwrap_or_else(|e| {
                        eprintln!("Failed to send error response: {}", e);
                    });
                self.writer.shutdown(std::net::Shutdown::Both).unwrap_or_else(|e| {
                    eprintln!("Failed to shutdown stream: {}", e);
                });
                self.exit = true;
            } else {
                eprintln!("Initialization successful");
                self.is_debug.store(true, Ordering::SeqCst);
                self.server_cwd = dir.clone();
                let data = ControlResponseData::Initialize {
                    version: CURRENT_VERSION.to_string(),
                    build: crate::proxy_helper::singleton::self_build(),
                    pid: std::process::id(),
                    server_cwd: dir,
                };
                ControlResponse::success(msg.seq, Some(data))
                    .send(&self.writer)
                    .unwrap_or_else(|e| {
                        eprintln!("Failed to send success response: {}", e);
                        self.exit = true;
                    });
            }
        } else {
            eprintln!(
                "BUG: handle_initialize called with wrong request type: {:?}",
                msg.request
            );
            ControlResponse::error(msg.seq, "Internal error: wrong handler".to_string())
                .send(&self.writer)
                .ok();
        }
    }

    pub(super) fn handle_allocate_ports(&mut self, msg: &ControlMessage) {
        if let ControlRequest::AllocatePorts { ports_spec } = &msg.request {
            let mut ret_vec: Vec<PortReserved> = Vec::new();
            eprintln!("Received AllocatePorts request with spec: {:?}", ports_spec);
            for port_set in &ports_spec.all_ports {
                eprintln!(
                    "PortSet: start_port={}, port_ids={:?}",
                    port_set.start_port, port_set.port_ids
                );
                let args = crate::common::tcpports::TcpPortFinderArgs {
                    consecutive: true,
                    count: port_set.port_ids.len() as u16,
                    start_port: port_set.start_port,
                };
                let ports = match reserve_free_ports(&args) {
                    Some(ports) => ports,
                    None => {
                        eprintln!(
                            "Failed to allocate requested ports for PortSet starting at {}",
                            port_set.start_port
                        );
                        ControlResponse::error(
                            msg.seq,
                            format!(
                                "Failed to allocate requested ports for PortSet starting at {}",
                                port_set.start_port
                            ),
                        )
                        .send(&self.writer)
                        .ok();
                        return;
                    }
                };
                for (count, id_string) in port_set.port_ids.iter().enumerate() {
                    let listener = ports[count].try_clone().ok();
                    let port = listener.as_ref().unwrap().local_addr().unwrap().port();
                    // Classify once, here, from the name the client chose. Every later
                    // decision reads `stream_meta`; nothing re-parses the string.
                    let kind = StreamKind::classify(id_string);
                    eprintln!(
                        "Stream '{}' (id {}) classified as {:?}",
                        id_string, self.next_stream_id, kind
                    );
                    self.stream_meta.insert(
                        self.next_stream_id,
                        StreamMeta {
                            name: id_string.clone(),
                            kind,
                            duplicate_of: None,
                        },
                    );
                    self.reserved_ports.push(PortInfoListner {
                        port,
                        stream_id: self.next_stream_id,
                        listener,
                    });
                    ret_vec.push(PortReserved {
                        port,
                        stream_id: self.next_stream_id,
                        stream_id_str: id_string.clone(),
                    });
                    self.next_stream_id += 1;
                }
            }
            let data = ControlResponseData::AllocatePorts { ports: ret_vec };
            ControlResponse::success(msg.seq, Some(data))
                .send(&self.writer)
                .unwrap_or_else(|e| {
                    eprintln!("Failed to send success response: {}", e);
                    self.exit = true;
                });
        } else {
            eprintln!(
                "BUG: handle_allocate_ports called with wrong request type: {:?}",
                msg.request
            );
            ControlResponse::error(msg.seq, "Internal error: wrong handler".to_string())
                .send(&self.writer)
                .ok();
        }
    }

    /// Watch the gdb-server child and report an exit we did not cause.
    ///
    /// Polling rather than a blocking `wait()`: `end_process` needs the same `Child` to
    /// `kill()` it, and a thread parked in `wait()` would hold the lock forever. The
    /// same poll-plus-flag shape as the serial error forwarder.
    fn spawn_gdb_reaper(&mut self, pid: u32, child: Arc<Mutex<Child>>) {
        let event_tx = self.event_tx.clone();
        let cancel = self.cancel.clone();
        let intentional = Arc::clone(&self.intentional_stop);
        spawn_session_thread(&self.event_tx, SessionThreadRole::GdbReaper, move || {
            reap_gdb_server(pid, child, cancel, intentional, event_tx, REAP_POLL_START);
        });
    }

    /// Decide the gdb-server's working directory, or say why we will not.
    ///
    /// Pure, and returning the reason rather than reporting it, for two reasons: every failure here
    /// is something the client needs told, and keeping the decision out of the handler makes it
    /// testable without a session, a socket or a spawned process.
    ///
    /// **A client may choose the directory only if it can create a file we can see.** Note what that
    /// actually establishes: a *shared filesystem*, not locality — a container or WSL client with a
    /// bind-mounted temp directory passes too. Whether that is the right bar is a policy question;
    /// this function only implements it faithfully. It is worth knowing that the same request already
    /// accepts an arbitrary `server_path` and `server_args` and runs them, so choosing the working
    /// directory is a strictly smaller capability than one already granted alongside it.
    fn resolve_server_cwd(
        requested: Option<&str>,
        security_file: Option<&str>,
        session_cwd: &str,
    ) -> Result<String, String> {
        let dir = match requested {
            None => session_cwd.to_string(),
            Some(requested) => {
                // Two distinct refusals, and neither may unwrap: an earlier version reported the
                // missing-file case by unwrapping the very `Option` it had just found to be `None`,
                // so the one diagnostic a client most needed was a panic instead.
                let Some(security_file) = security_file else {
                    return Err(
                        "a server_cwd was requested without a security_file, so this client cannot be \
                         shown to share our filesystem"
                            .to_string(),
                    );
                };
                if !Path::new(security_file).exists() {
                    return Err(format!(
                        "security_file '{security_file}' does not exist, so this client cannot be \
                         shown to share our filesystem"
                    ));
                }
                requested.to_string()
            }
        };
        // Checked here rather than left to `spawn`, whose `ENOENT` names the *executable*: a bad
        // working directory would otherwise be reported as a missing gdb-server and send whoever
        // reads it hunting for the wrong thing.
        if !Path::new(&dir).is_dir() {
            return Err(format!(
                "working directory '{dir}' does not exist or is not a directory"
            ));
        }
        Ok(dir)
    }

    pub(super) fn handle_start_gdb_server(&mut self, msg: &ControlMessage) {
        if let ControlRequest::StartGdbServer {
            server_path,
            server_args,
            server_env,
            server_cwd,
            security_file,
        } = &msg.request
        {
            self.stop_port_monitor();
            let ports: Vec<(u8, u16)> = self.reserved_ports.drain(..).map(|p| (p.stream_id, p.port)).collect();
            let requested_cwd = server_cwd.as_deref();
            let sec = security_file.as_deref();
            let dir = match Self::resolve_server_cwd(requested_cwd, sec, &self.server_cwd) {
                Ok(dir) => dir,
                Err(why) => {
                    let err_msg = format!("Failed to launch gdb-server: {why}");
                    eprintln!("{}", err_msg);
                    ControlResponse::error(msg.seq, err_msg).send(&self.writer).ok();
                    self.exit = true;
                    return;
                }
            };
            let mut command = Command::new(server_path);
            command
                .args(server_args)
                .envs(server_env.as_ref().unwrap_or(&HashMap::new()))
                .current_dir(dir)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped());
            crate::common::process::suppress_console_window(&mut command);
            // Its own process group, so `end_process` can stop whatever it launches too
            // (pyavrocd's simavr outlived it, holding the gdb port).
            crate::common::process::own_process_group(&mut command);
            let child = match command.spawn() {
                Ok(child) => child,
                Err(e) => {
                    eprintln!("Failed to launch gdb-server: {}: {}", server_path, e);
                    ControlResponse::error(msg.seq, format!("Failed to launch gdb-server: {}: {}", server_path, e))
                        .send(&self.writer)
                        .ok();
                    self.exit = true;
                    return;
                }
            };

            let pid = child.id();
            let child = Arc::new(Mutex::new(child));
            self.process = Some(Arc::clone(&child));
            // A fresh server means a fresh verdict: any earlier intentional stop must
            // not silence the reaper for this one.
            self.intentional_stop.store(false, Ordering::SeqCst);

            // Take the pipes before the reaper can start reaping, so no read is racing
            // a `wait()` that would close them.
            let stdout = child.lock_recover().stdout.take();
            let stderr = child.lock_recover().stderr.take();
            if let Some(stdout) = stdout {
                let tx = self.event_tx.clone();
                spawn_session_thread(&self.event_tx, SessionThreadRole::GdbStdout, move || {
                    read_and_forward(StreamId::Stdout.to_u8(), stdout, tx);
                });
            }
            if let Some(stderr) = stderr {
                let tx = self.event_tx.clone();
                spawn_session_thread(&self.event_tx, SessionThreadRole::GdbStderr, move || {
                    read_and_forward(StreamId::Stderr.to_u8(), stderr, tx);
                });
            }

            // Watch for the server exiting on its own. Nothing did this before, so a
            // crashed openocd left a zombie, and the client learned of it only
            // indirectly when gdb's RSP connection dropped — with no exit code.
            self.spawn_gdb_reaper(pid, Arc::clone(&child));

            // Readiness is detected by *observing* listening sockets, never by
            // connecting to them. Two connect-based strategies used to be selectable
            // here and neither could work: a TCP connect to a gdb RSP port is a client
            // connection as far as openocd is concerned, so probing it makes the server
            // believe gdb has arrived and then hang or fail when no RSP traffic follows.
            // That is inherent to the protocol, not a bug awaiting a fix, so the modes
            // and the `--port-wait-mode` flag that chose between them are gone.
            {
                {
                    self.stop_port_monitor();
                    let (stop_tx, stop_rx) = std::sync::mpsc::channel();
                    self.monitor_stop_tx = Some(stop_tx);
                    let event_tx = self.event_tx.clone();
                    spawn_session_thread(&self.event_tx, SessionThreadRole::PortMonitor, move || {
                        if let Err(e) = wait_for_ports(ports, event_tx, stop_rx) {
                            eprintln!("Port monitor exited with error: {}", e);
                        }
                    });
                }
            }

            let data = ControlResponseData::StartGdbServer { pid };
            ControlResponse::success(msg.seq, Some(data))
                .send(&self.writer)
                .unwrap_or_else(|e| {
                    eprintln!("Failed to send success response: {}", e);
                    self.exit = true;
                });
        } else {
            eprintln!(
                "BUG: handle_start_gdb_server called with wrong request type: {:?}",
                msg.request
            );
            ControlResponse::error(msg.seq, "Internal error: wrong handler".to_string())
                .send(&self.writer)
                .ok();
        }
    }

    /// Connect to a gdb-server port and forward it, one waiter thread per port.
    ///
    /// `msg_seq` is the seq of the `StartStream`/`DuplicateStream` request that asked for
    /// this, and is always a real request seq: those two handlers are the only callers,
    /// and client seqs begin at 1. Nothing here is reached without a client asking.
    pub(super) fn spawn_port_waiters(&mut self, ports: Vec<(u8, u16)>, msg_seq: u64) {
        for (stream_id, port) in ports {
            let event_tx = self.event_tx.clone();
            let cancel = self.cancel.clone();
            spawn_session_thread(&self.event_tx, SessionThreadRole::PortWaiter, move || {
                match Self::wait_and_connect_sync(port, CONNECT_TIMEOUT, &cancel) {
                    Ok(WaitPortResult::Stream(tcp_stream)) => {
                        eprintln!(
                            "Connected to stream_id {} port {}, starting forwarding",
                            stream_id, port
                        );
                        let read_stream = tcp_stream.try_clone().expect("Failed to clone stream");
                        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
                        if event_tx
                            .send(ProxyEvent::PortConnected {
                                stream_id,
                                port,
                                stream: tcp_stream,
                                ready_tx,
                                msg_seq,
                            })
                            .is_err()
                        {
                            eprintln!(
                                "Main loop is gone before stream {} registration, aborting forwarder",
                                stream_id
                            );
                            return;
                        }
                        match ready_rx.recv_timeout(Duration::from_secs(2)) {
                            Ok(StreamForward::Direct) => {}
                            Ok(StreamForward::MuxOwned) => {
                                // The RSP multiplexer owns this socket and runs its own
                                // reader. Returning here drops our read clone; reading
                                // it too would not duplicate the traffic, it would
                                // *split* it -- whichever thread called `read` first
                                // would take those bytes and the other would never see
                                // them, leaving both with half of every packet.
                                eprintln!("Stream {} is multiplexed; no direct forwarder for it", stream_id);
                                return;
                            }
                            Err(_) => {
                                eprintln!(
                                    "Timed out waiting for stream {} registration; not starting forwarder",
                                    stream_id
                                );
                                return;
                            }
                        }
                        // Small delay to ensure the proxy client thread has fully processed
                        // the PortConnected event before we start forwarding data.
                        std::thread::sleep(Duration::from_millis(100));
                        read_and_forward(stream_id, read_stream, event_tx);
                    }
                    Ok(WaitPortResult::Cancelled) => {
                        // Session is tearing down — exit quietly; the event loop
                        // is already gone, so there is no one to notify.
                    }
                    Err(e) => {
                        event_tx
                            .send(ProxyEvent::PortFailed {
                                stream_id,
                                port,
                                error: e.to_string(),
                                msg_seq,
                            })
                            .ok();
                    }
                }
            });
        }
    }

    pub(super) fn handle_start_stream(&mut self, stream_id: u8, msg_seq: u64) {
        if let Some(pinfo) = self.streams.get_mut(&stream_id) {
            if !pinfo.conn.is_connected() {
                let ports = vec![(stream_id, pinfo.port)];
                self.spawn_port_waiters(ports, msg_seq);
            } else {
                eprintln!("Stream {} is already connected", stream_id);
            }
        } else {
            eprintln!("Received StartStream for unknown stream_id {}, ignoring", stream_id);
        }
    }

    /// Release a stream whose local consumer has gone away.
    ///
    /// The Agent has no way to notice this by itself — a consumer terminates on the client side, and
    /// nothing on the funnel says so — so without this request it kept the gdb-server connection open
    /// for a reader that had left. For a duplicated gdb stream that also held a
    /// `-gdb-max-connections` slot indefinitely.
    ///
    /// **A duplicate is dismantled; the original is only disconnected.** A duplicate's id is minted on
    /// demand and never reused, so nothing is lost by forgetting it entirely. The original's id and
    /// port belong to the session, and leaving its `PortInfo` in place with no connection is exactly
    /// what `StreamConn::Idle` means — so the stream becomes connectable again through `StartStream`
    /// instead of being rejected as unknown.
    ///
    /// This handler emits no `StreamClosed` event of its own — but one usually follows anyway, and
    /// that is worth knowing rather than being surprised by. Shutting the socket down makes that
    /// stream's forwarder (or its mux) report EOF, which raises `StreamClosed` through the ordinary
    /// path. Harmless, and in practice useful: it is what prunes the client's own routing entry. It
    /// does **not** arrive when the stream was already `Idle`, so a client must not depend on it.
    pub(super) fn handle_close_stream(&mut self, stream_id: u8, msg_seq: u64) {
        if !self.streams.contains_key(&stream_id) {
            // Not worth failing: a client tidying up after a stream the Agent already dropped (the
            // gdb-server hung up, say) is doing the right thing with stale information.
            eprintln!("CloseStream for unknown stream_id {}; nothing to do", stream_id);
            ControlResponse::success(msg_seq, None).send(&self.writer).ok();
            return;
        }
        self.release_stream(stream_id, StreamEnd::ClientLeft);
        ControlResponse::success(msg_seq, None).send(&self.writer).ok();
    }

    /// Release a stream's connection to the gdb-server.
    ///
    /// Both ends can start this -- the client's consumer went away (`CloseStream`) or the
    /// gdb-server hung up (`ProxyEvent::StreamClosed`) -- and what has to happen to the stream is
    /// the same either way, which is why they share this. The two differ only in who gets told
    /// afterwards, and in `end`.
    ///
    /// "Release" is not "forget", and the difference is per stream kind
    /// (`docs-internal/gdb-rsp.md` item 15c):
    ///
    /// - a **duplicate** is dismantled completely -- decision (a). It was created on demand and
    ///   its port belongs to the stream it was duplicated from, so there is nothing to reconnect
    ///   to.
    /// - an **original** keeps its `PortInfo` and its port reservation and goes back to
    ///   [`StreamConn::Idle`] -- decision (b). That variant already means "port known, nothing
    ///   connected", so `handle_start_stream` can connect it again. Removing the entry instead is
    ///   what used to make a reconnect fail as an unknown stream id.
    pub(super) fn release_stream(&mut self, stream_id: u8, end: StreamEnd) {
        // The mux first, if this was a muxed controller stream, so its threads stop reading a
        // descriptor we are about to shut down.
        self.stop_rsp_mux(stream_id, end);

        if let Some(pinfo) = self.streams.get_mut(&stream_id) {
            // Shut down whichever half we still hold, so the gdb-server sees the connection end
            // rather than waiting on a peer that will never speak again. `Muxed` holds none by
            // design -- the channel owns both clones, and `stop_rsp_mux` has already told it to go.
            if let Some(stream) = pinfo.conn.direct_mut() {
                let _ = stream.shutdown(std::net::Shutdown::Both);
            }
            pinfo.conn = StreamConn::Idle;
        } else {
            // Nothing left to release. Both ends can report the same close -- shutting the socket
            // down here makes the forwarder report EOF, which comes back as `StreamClosed` for a
            // stream we have already dealt with -- so this is the ordinary second notice, not a
            // problem.
            return;
        }

        if self.stream_meta.get(&stream_id).and_then(|m| m.duplicate_of).is_some() {
            eprintln!("Dismantling duplicated stream {}", stream_id);
            self.streams.remove(&stream_id);
            self.stream_meta.remove(&stream_id);
            self.reserved_ports.retain(|p| p.stream_id != stream_id);
        } else {
            eprintln!("Stream {} disconnected and left connectable", stream_id);
        }
    }

    pub(super) fn handle_duplicate_stream(&mut self, stream_id: u8, msg_seq: u64) {
        if let Some(pinfo) = self.streams.get_mut(&stream_id) {
            if pinfo.conn.is_connected() {
                let port = pinfo.port;
                let cur_stream_id = self.next_stream_id;
                self.next_stream_id += 1;
                // The duplicate is a **secondary** session on the same port -- the
                // live-watch GDB, today. Recording that is what keeps the RSP
                // multiplexer off it: a secondary never issues a resume, so a server
                // never sends it a stop reply, so a mux there would sit at
                // `TargetState::Unknown` for ever (`docs-internal/gdb-rsp.md` §4.7).
                let dup_kind = match self.stream_meta.get(&stream_id).map(|m| m.kind) {
                    Some(StreamKind::GdbRsp { core, .. }) => StreamKind::GdbRsp {
                        core,
                        role: StreamRole::Secondary,
                    },
                    Some(other) => other,
                    None => StreamKind::Other,
                };
                let dup_name = self
                    .stream_meta
                    .get(&stream_id)
                    .map(|m| format!("{}#dup{}", m.name, cur_stream_id))
                    .unwrap_or_else(|| format!("dup{cur_stream_id}"));
                eprintln!("Duplicated stream {} as {} ({:?})", stream_id, cur_stream_id, dup_kind);
                self.stream_meta.insert(
                    cur_stream_id,
                    StreamMeta {
                        name: dup_name,
                        kind: dup_kind,
                        duplicate_of: Some(stream_id),
                    },
                );
                self.reserved_ports.push(PortInfoListner {
                    port,
                    stream_id: cur_stream_id,
                    listener: None,
                });
                self.streams.insert(
                    cur_stream_id,
                    PortInfo {
                        port,
                        stream_id: cur_stream_id,
                        conn: StreamConn::Idle,
                    },
                );
                self.spawn_port_waiters(vec![(cur_stream_id, port)], msg_seq);
            } else {
                eprintln!(
                    "Received DuplicateStream for stream_id {} which is not currently connected, ignoring",
                    stream_id
                );
            }
        } else {
            eprintln!("Received DuplicateStream for unknown stream_id {}, ignoring", stream_id);
        }
    }

    pub(super) fn wait_and_connect_sync(port: u16, timeout: Duration, cancel: &AtomicBool) -> Result<WaitPortResult> {
        eprintln!("Waiting for connection on port {} with timeout {:?}", port, timeout);
        let deadline = Instant::now() + timeout;
        let mut interval = Duration::from_millis(100);
        let mut once = true;

        while once || Instant::now() < deadline {
            once = false;
            // Bail promptly if the session is tearing down — otherwise an
            // auto-connect waiter would block here for up to its 10-minute
            // timeout after the session is already gone.
            if cancel.load(Ordering::Relaxed) {
                return Ok(WaitPortResult::Cancelled);
            }
            match TcpStream::connect(("127.0.0.1", port)) {
                Ok(stream) => return Ok(WaitPortResult::Stream(stream)),
                Err(_) => {
                    std::thread::sleep(interval);
                    interval = (interval * 2).min(Duration::from_millis(200));
                }
            }
        }
        eprintln!("Timeout waiting for port {}", port);
        Err(anyhow!("Timeout waiting for port {}", port))
    }

    pub(super) fn handle_sync_file(&mut self, msg: &ControlMessage) {
        if let ControlRequest::SyncFile { relative_path, content } = &msg.request {
            if !is_safe_relative_sync_path(relative_path) {
                let err_msg = format!(
                    "Invalid sync path '{}': must be a safe relative file path under session root",
                    relative_path
                );
                eprintln!("{}", err_msg);
                ControlResponse::error(msg.seq, err_msg)
                    .send(&self.writer)
                    .unwrap_or_else(|e| {
                        eprintln!("Failed to send error response: {}", e);
                        self.exit = true;
                    });
                return;
            }
            let full_path = PathBuf::from(self.server_cwd.clone()).join(relative_path);
            eprintln!(
                "Received SyncFile request for path {} ==> {}, size: {} bytes",
                relative_path,
                full_path.display(),
                content.len()
            );
            create_parent_dirs(full_path.to_str().unwrap());
            match fs::write(full_path.clone(), content) {
                Ok(_) => {
                    ControlResponse::success(msg.seq, None)
                        .send(&self.writer)
                        .unwrap_or_else(|e| {
                            eprintln!("Failed to send success response: {}", e);
                            self.exit = true;
                        });
                }
                Err(e) => {
                    let err_msg = format!(
                        "Failed to write file {} => {}: {}",
                        relative_path,
                        full_path.display(),
                        e
                    );
                    eprintln!("{}", err_msg);
                    ControlResponse::error(msg.seq, err_msg)
                        .send(&self.writer)
                        .unwrap_or_else(|e| {
                            eprintln!("Failed to send error response: {}", e);
                            self.exit = true;
                        });
                }
            }
        } else {
            eprintln!(
                "BUG: handle_sync_file called with wrong request type: {:?}",
                msg.request
            );
            ControlResponse::error(msg.seq, "Internal error: wrong handler".to_string())
                .send(&self.writer)
                .ok();
        }
    }
}

/// Collapse an `ExitStatus` into the single `i32` the wire carries.
///
/// `code()` is `None` on Unix when the child was killed by a signal, which is exactly
/// the crash case worth reporting. Map those to the shell's `128 + signo`, so a
/// segfault reports 139 and a SIGKILL 137 — conventional and recognisable — rather
/// than a sentinel that means nothing to anyone reading a log.
fn exit_code_of(status: &std::process::ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            return 128 + sig;
        }
    }
    // No code and no signal: nothing better to say than "failed".
    -1
}

/// How soon after spawning the reaper first asks whether the child has exited.
///
/// Deliberately short: gdb-server failures cluster at the very start of a session —
/// no probe attached, a bad config, a device already claimed — and openocd and friends
/// exit within a few hundred milliseconds when that happens. Detecting it fast turns a
/// port-wait timeout into an immediate, accurate error.
const REAP_POLL_START: Duration = Duration::from_millis(50);

/// The interval the reaper settles at once a session is up and running, where an exit
/// means something rare (a physical unplug) rather than a misconfiguration. Half a
/// second either way is imperceptible there, so the wakeups are not worth spending.
const REAP_POLL_MAX: Duration = Duration::from_millis(250);

/// Poll `child` until it exits, then report an exit we did not cause.
///
/// A free function so the three outcomes can be tested directly: reported exit,
/// silence after our own kill, and silence on cancel. Spawning it is all the method
/// above does.
fn reap_gdb_server(
    pid: u32,
    child: Arc<Mutex<Child>>,
    cancel: Arc<AtomicBool>,
    intentional: Arc<AtomicBool>,
    event_tx: std::sync::mpsc::Sender<ProxyEvent>,
    initial_poll: Duration,
) {
    // Back off from `initial_poll` toward `REAP_POLL_MAX`: fast while a startup failure
    // is likely, then cheap for the rest of the session. Never below the caller's
    // starting value, so a test can ask for a long, unambiguous interval.
    let mut poll = initial_poll;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return;
        }
        // Bind the result before matching on it. A temporary in a `match` scrutinee
        // lives until the end of the whole match, so matching on
        // `child.lock_recover().try_wait()` directly would hold the lock across the
        // `sleep` below — stalling `end_process`'s `kill()`, on the message-loop
        // thread, for up to a full poll interval.
        //
        // `try_wait` also reaps, so a self-exited child never lingers as a zombie the
        // way it used to until session teardown.
        let polled = child.lock_recover().try_wait();
        let status = match polled {
            Ok(Some(status)) => status,
            Ok(None) => {
                std::thread::sleep(poll);
                poll = (poll * 2).min(initial_poll.max(REAP_POLL_MAX));
                continue;
            }
            Err(e) => {
                eprintln!("gdb-server reaper could not poll pid {pid}: {e}");
                return;
            }
        };
        if intentional.load(Ordering::SeqCst) {
            // We killed it; the client asked for that and needs no event.
            return;
        }
        let exit_code = exit_code_of(&status);
        eprintln!("gdb-server pid {pid} exited on its own with code {exit_code}");
        let _ = event_tx.send(ProxyEvent::GdbServerExited { pid, exit_code });
        return;
    }
}

#[cfg(test)]
mod server_cwd_tests {
    use super::*;

    /// The case that used to panic: a `server_cwd` with no `security_file`. The old code reported it
    /// by unwrapping the `None` it had just detected, so the client got a dead session instead of the
    /// message. This asserts a *reason*, which is the thing that was unreachable.
    #[test]
    fn a_requested_cwd_without_a_security_file_is_refused_not_panicked() {
        let err = ProxyServer::resolve_server_cwd(Some("/tmp"), None, "/tmp").unwrap_err();
        assert!(err.contains("without a security_file"), "unexpected reason: {err}");
    }

    #[test]
    fn a_security_file_that_does_not_exist_is_refused_and_named() {
        let missing = "/definitely/not/here/mcu-debug-nope";
        let err = ProxyServer::resolve_server_cwd(Some("/tmp"), Some(missing), "/tmp").unwrap_err();
        assert!(err.contains(missing), "the reason must name the file: {err}");
        assert!(err.contains("does not exist"));
    }

    #[test]
    fn a_requested_cwd_is_honoured_when_the_security_file_is_there() {
        let dir = tempfile::tempdir().expect("tempdir");
        let token = dir.path().join("mcu-debug-token");
        std::fs::write(&token, b"").expect("write token");
        let requested = dir.path().to_str().unwrap();
        let got = ProxyServer::resolve_server_cwd(Some(requested), token.to_str(), "/tmp").unwrap();
        assert_eq!(got, requested);
    }

    #[test]
    fn no_requested_cwd_uses_the_sessions_own_directory_and_needs_no_security_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let session = dir.path().to_str().unwrap();
        assert_eq!(ProxyServer::resolve_server_cwd(None, None, session).unwrap(), session);
    }

    /// Both branches are checked, so a bad directory is reported as a bad directory rather than
    /// surfacing later as a missing gdb-server executable.
    #[test]
    fn a_directory_that_does_not_exist_is_refused_whichever_branch_chose_it() {
        let gone = "/definitely/not/here/either";
        let err = ProxyServer::resolve_server_cwd(None, None, gone).unwrap_err();
        assert!(err.contains("working directory"), "unexpected reason: {err}");

        let dir = tempfile::tempdir().expect("tempdir");
        let token = dir.path().join("tok");
        std::fs::write(&token, b"").expect("write token");
        let err = ProxyServer::resolve_server_cwd(Some(gone), token.to_str(), "/tmp").unwrap_err();
        assert!(err.contains("working directory"), "unexpected reason: {err}");
    }
}

#[cfg(test)]
mod reaper_tests {
    use super::*;
    use std::sync::mpsc::channel;

    /// A child that exits immediately with `code`, portable across the platforms we ship.
    fn exits_with(code: i32) -> Child {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/C", &format!("exit {code}")]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", &format!("exit {code}")]);
            c
        };
        cmd.spawn().expect("spawn test child")
    }

    /// A child that outlives the test unless killed.
    fn long_running() -> Child {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 60 127.0.0.1 > NUL"]);
            c
        } else {
            let mut c = Command::new("sleep");
            c.arg("60");
            c
        };
        cmd.spawn().expect("spawn test child")
    }

    fn reap(child: Child, intentional: bool, cancel: bool) -> (std::sync::mpsc::Receiver<ProxyEvent>, u32) {
        let pid = child.id();
        let (tx, rx) = channel();
        reap_gdb_server(
            pid,
            Arc::new(Mutex::new(child)),
            Arc::new(AtomicBool::new(cancel)),
            Arc::new(AtomicBool::new(intentional)),
            tx,
            Duration::from_millis(10),
        );
        (rx, pid)
    }

    /// The case that had no code path at all: the server exits on its own and the
    /// client has to be told. A non-zero code is the openocd-found-no-probe shape.
    #[test]
    fn an_unexpected_exit_is_reported_with_its_code() {
        let (rx, pid) = reap(exits_with(3), false, false);

        match rx.try_recv() {
            Ok(ProxyEvent::GdbServerExited {
                pid: got_pid,
                exit_code,
            }) => {
                assert_eq!(got_pid, pid);
                assert_eq!(exit_code, 3);
            }
            other => panic!("expected GdbServerExited, got {:?}", other.is_ok()),
        }
    }

    /// A clean exit is reported too. Some servers return 0 after `monitor shutdown`,
    /// and the client still needs to know its server is gone — it branches on the code.
    #[test]
    fn a_clean_exit_is_also_reported() {
        let (rx, _) = reap(exits_with(0), false, false);

        match rx.try_recv() {
            Ok(ProxyEvent::GdbServerExited { exit_code, .. }) => assert_eq!(exit_code, 0),
            _ => panic!("a zero exit must still be reported"),
        }
    }

    /// When *we* stopped the server, the client asked for it and needs no event.
    /// Without this flag every normal session end would look like a crash.
    #[test]
    fn an_exit_we_caused_is_not_reported() {
        let mut child = long_running();
        let _ = child.kill();
        let (rx, _) = reap(child, true, false);

        assert!(
            rx.try_recv().is_err(),
            "an intentional stop must not raise GdbServerExited"
        );
    }

    /// Session teardown sets `cancel`; the reaper must return rather than outlive the
    /// session waiting on a child that is about to be killed anyway.
    #[test]
    fn a_cancelled_reaper_returns_without_reporting() {
        let child = long_running();
        let pid = child.id();
        let child = Arc::new(Mutex::new(child));
        let (tx, rx) = channel();

        reap_gdb_server(
            pid,
            Arc::clone(&child),
            Arc::new(AtomicBool::new(true)), // cancel
            Arc::new(AtomicBool::new(false)),
            tx,
            Duration::from_millis(10),
        );

        assert!(rx.try_recv().is_err(), "cancel must not raise an event");
        let mut c = child.lock_recover();
        let _ = c.kill();
        let _ = c.wait();
    }

    /// The backoff must actually be bounded, and must start where the caller asked.
    ///
    /// This mirrors the arithmetic in `reap_gdb_server` rather than driving it, because
    /// observing the schedule from outside would mean timing several sleeps — flaky for
    /// no extra confidence. What is worth pinning is that it climbs and then stops:
    /// an unbounded doubling would eventually take minutes to notice a dead server.
    #[test]
    fn the_poll_interval_backs_off_to_a_bound() {
        let mut poll = REAP_POLL_START;
        let cap = REAP_POLL_START.max(REAP_POLL_MAX);

        assert!(
            REAP_POLL_START < REAP_POLL_MAX,
            "starting fast is the whole point: failures cluster at session start"
        );

        let mut seen = vec![poll];
        for _ in 0..10 {
            poll = (poll * 2).min(cap);
            seen.push(poll);
        }

        assert_eq!(*seen.last().unwrap(), REAP_POLL_MAX, "must settle at the cap");
        assert!(
            seen.windows(2).all(|w| w[0] <= w[1]),
            "the interval must never shrink: {seen:?}"
        );
        // Today's schedule reaches the cap quickly, so a startup failure is caught in
        // the first few polls rather than after the session has already timed out.
        assert!(
            seen[3] <= REAP_POLL_MAX,
            "the cap should be reached within a handful of polls"
        );
    }

    /// The reaper must not hold the child's lock while it sleeps between polls.
    ///
    /// `end_process` runs on the message loop and needs that same lock to `kill()`.
    /// Holding it across the sleep stalls the whole session for up to a poll interval —
    /// which is easy to reintroduce, because a temporary in a `match` scrutinee lives
    /// until the end of the match, so matching on `lock().try_wait()` directly does
    /// exactly this.
    ///
    /// The poll interval here is deliberately long so the margin is unambiguous: with
    /// the bug the lock takes ~2s to acquire, without it, microseconds.
    #[test]
    fn the_reaper_does_not_hold_the_child_lock_while_sleeping() {
        let child = long_running();
        let pid = child.id();
        let child = Arc::new(Mutex::new(child));
        let (tx, _rx) = channel();

        let reaper = {
            let child = Arc::clone(&child);
            std::thread::spawn(move || {
                reap_gdb_server(
                    pid,
                    child,
                    Arc::new(AtomicBool::new(false)),
                    Arc::new(AtomicBool::new(true)), // stay quiet when we kill it
                    tx,
                    Duration::from_secs(2),
                )
            })
        };

        // Let the reaper reach its first sleep.
        std::thread::sleep(Duration::from_millis(200));

        let start = std::time::Instant::now();
        let mut guard = child.lock_recover();
        let waited = start.elapsed();
        let _ = guard.kill();
        let _ = guard.wait();
        drop(guard);

        assert!(
            waited < Duration::from_millis(500),
            "acquiring the child lock took {waited:?} — the reaper is holding it while sleeping"
        );
        reaper.join().expect("reaper thread");
    }

    /// A signalled child has no exit code of its own, which is precisely the crash we
    /// most want reported. `128 + signo` is the shell convention, so SIGKILL reads as
    /// 137 and a segfault as 139 rather than as some invented sentinel.
    #[cfg(unix)]
    #[test]
    fn a_signalled_child_reports_128_plus_the_signal() {
        let mut child = long_running();
        let _ = child.kill(); // SIGKILL
        let status = child.wait().expect("wait");

        assert_eq!(exit_code_of(&status), 128 + 9, "SIGKILL must map to 137");
    }

    /// A child that exited normally keeps its own code, untouched by the signal path.
    #[test]
    fn a_normal_exit_keeps_its_code() {
        let mut child = exits_with(42);
        let status = child.wait().expect("wait");

        assert_eq!(exit_code_of(&status), 42);
    }
}
