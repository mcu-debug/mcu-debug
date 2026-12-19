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

//! ratatui-based Glass Cockpit TUI.
//!
//! Layout (AI section only rendered when an `!!AI-REQUEST:` is active):
//!
//! ```text
//! ┌─────────────────────────────────────────┐
//! │  LIVE OUTPUT  (scrollable)              │  ← [GDB], [RTT#N], [SWO], …
//! │                                         │
//! ├─────────────────────────────────────────┤  (optional)
//! │ ⚑ AI REQUEST  <text>                    │  ← persists until !!AI-REQUEST-CLEAR
//! ├─────────────────────────────────────────┤
//! │ > [user input]                          │  ← always present
//! └─────────────────────────────────────────┘
//! ```
//!
//! Keyboard shortcuts:
//!   ↑/↓              — navigate command history
//!   PgUp/PgDn        — scroll output
//!   End              — jump to bottom (re-enable auto-follow)
//!   Enter            — submit input line (added to history, consecutive duplicates dropped)
//!   Backspace        — delete last character
//!   Ctrl-C           — interrupt target (sends !!SIGINT)
//!   Ctrl-D           — graceful exit (sends "exit" to Node)
//!   Ctrl-X           — emergency TUI exit (kills Node)
//!   F1               — show / hide key-binding help

#[cfg(unix)]
use libc;

use anyhow::Result;
use crossterm::event::{Event, KeyCode, KeyModifiers};
use ratatui::{
    layout::{Constraint, Direction, Layout, Rect},
    style::{Color, Modifier, Style},
    text::{Line, Span, Text},
    widgets::{Block, Borders, Clear, Paragraph, Wrap},
    DefaultTerminal,
};
use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::mpsc;
use std::time::Duration;

use super::transport::{MuxReader, MuxWriter};
use ratatui_textarea::{CursorMove, TextArea};

const MAX_LINES: usize = 2000;
const POLL_TIMEOUT: Duration = Duration::from_millis(50);

const BANNER: &str = r#"
___  ________ _   _            
|  \/  /  __ \ | | |           
| .  . | /  \/ | | |           
| |\/| | |   | | | |           
| |  | | \__/\ |_| |           
\_|  |_/\____/\___/            
                               
                               
______ ___________ _   _ _____ 
|  _  \  ___| ___ \ | | |  __ \
| | | | |__ | |_/ / | | | |  \/
| | | |  __|| ___ \ | | | | __ 
| |/ /| |___| |_/ / |_| | |_\ \
|___/ \____/\____/ \___/ \____/

"#;

// ── App state ─────────────────────────────────────────────────────────────────

struct App {
    output: VecDeque<String>,
    /// Active AI request text. `None` means the section is hidden.
    ai_request: Option<String>,
    textarea: TextArea<'static>,
    /// Number of lines scrolled up from the bottom (0 = pinned to bottom).
    scroll: u16,
    /// When true, new output lines automatically pull the view to the bottom.
    auto_follow: bool,
    should_quit: bool,
    /// Submitted command history, oldest → newest. Consecutive duplicates are dropped.
    history: Vec<String>,
    /// `Some(i)` while navigating history; `None` when composing a new line.
    history_pos: Option<usize>,
    /// The in-progress draft saved when the user first presses Up.
    history_draft: String,
    /// Height of the output panel in rows, updated every frame by `render_output`.
    /// Used to compute proportional page-scroll amounts in `handle_key`.
    output_height: u16,
    /// When true, a help overlay is rendered on top of all other content.
    show_help: bool,
    /// current session status, as reported by `status: ` lines from the Node socket. Forwarded to the AI agent via `ai_request`.
    status: String,
}

/// Create a styled single-line `TextArea` for the input bar.
///
/// `initial` pre-populates the line (used when restoring history entries).
/// The cursor is placed at the end of the text.
fn styled_textarea(initial: &str) -> TextArea<'static> {
    let mut ta = TextArea::new(vec![initial.to_owned()]);
    // No whole-line background highlight.
    ta.set_cursor_line_style(Style::default());
    // Reverse-video block cursor.
    ta.set_cursor_style(Style::default().add_modifier(Modifier::REVERSED));
    // Placeholder shown when the box is empty.
    ta.set_placeholder_text("Enter 'gdb' command — F1 for help");
    ta.set_placeholder_style(Style::default().fg(Color::DarkGray));
    if !initial.is_empty() {
        ta.move_cursor(CursorMove::End);
    }
    ta
}

impl App {
    fn new() -> Self {
        Self {
            output: VecDeque::new(),
            ai_request: None,
            textarea: styled_textarea(""),
            scroll: 0,
            auto_follow: true,
            should_quit: false,
            history: Vec::new(),
            history_pos: None,
            history_draft: String::new(),
            output_height: 20,
            show_help: false,
            status: String::new(),
        }
    }

    fn set_status(&mut self, status: String) {
        // Status lines are emitted by session-driver.ts to report the current
        // session state (e.g. "running", "paused", "no-session"). We display
        // them in the TUI header for quick reference, and also forward to the
        // AI agent via the `app.ai_request` field so it can adjust its behaviour
        // accordingly.
        self.status = status.clone();
    }

    /// Handle a raw line received from the mux socket.
    fn push_line(&mut self, line: String) {
        let trimmed = line.trim_end();

        // Meta-commands emitted by the AI — intercept and don't show in output.
        if let Some(rest) = trimmed.strip_prefix("!!AI-REQUEST:") {
            self.ai_request = Some(rest.to_owned());
            return;
        }
        if trimmed == "!!AI-REQUEST-CLEAR" {
            self.ai_request = None;
            return;
        }

        // Simulate terminal \r (carriage return) behaviour for progress bars.
        //
        // Two patterns both occur in practice:
        //  (a) single read_line contains multiple updates: "[ 0%]\r[ 50%]\r[100%]\n"
        //      → keep only the last \r-segment for display, append normally
        //  (b) each update ends with \n:  "\r[ 76%] [...]\n"
        //      → strip leading \r, replace the previous output entry (overwrite)
        let starts_with_cr = trimmed.starts_with('\r');
        let display = if trimmed.contains('\r') {
            // Last segment after the final \r is what a real terminal would show.
            trimmed.rsplit('\r').next().unwrap_or(trimmed)
        } else {
            trimmed
        };

        if display.is_empty() {
            return;
        }

        if starts_with_cr && !self.output.is_empty() {
            *self.output.back_mut().unwrap() = format!("{}\n", display);
        } else {
            self.output.push_back(format!("{}\n", display));
        }
        if self.output.len() > MAX_LINES {
            self.output.pop_front();
        }
        if self.auto_follow {
            self.scroll = 0;
        }
    }

    fn scroll_up(&mut self, amount: u16) {
        self.scroll = self.scroll.saturating_add(amount);
        self.auto_follow = false;
    }

    fn scroll_down(&mut self, amount: u16) {
        self.scroll = self.scroll.saturating_sub(amount);
        if self.scroll == 0 {
            self.auto_follow = true;
        }
    }

    fn jump_to_bottom(&mut self) {
        self.scroll = 0;
        self.auto_follow = true;
    }

    fn scroll_page_up(&mut self) {
        let amount = ((self.output_height as f32 * 0.9) as u16).max(1);
        self.scroll_up(amount);
    }

    fn scroll_page_down(&mut self) {
        let amount = ((self.output_height as f32 * 0.9) as u16).max(1);
        self.scroll_down(amount);
    }

    fn history_up(&mut self) {
        if self.history.is_empty() {
            return;
        }
        match self.history_pos {
            None => {
                // Save whatever the user was typing and jump to the most recent entry.
                self.history_draft = self.textarea.lines().first().cloned().unwrap_or_default();
                self.history_pos = Some(self.history.len() - 1);
            }
            Some(0) => return, // already at the oldest entry
            Some(i) => {
                self.history_pos = Some(i - 1);
            }
        }
        let text = self.history[self.history_pos.unwrap()].clone();
        self.textarea = styled_textarea(&text);
    }

    fn history_down(&mut self) {
        match self.history_pos {
            None => (), // already composing a new line
            Some(i) if i + 1 >= self.history.len() => {
                // Past the newest entry → restore the saved draft.
                self.history_pos = None;
                let draft = std::mem::take(&mut self.history_draft);
                self.textarea = styled_textarea(&draft);
            }
            Some(i) => {
                self.history_pos = Some(i + 1);
                let text = self.history[i + 1].clone();
                self.textarea = styled_textarea(&text);
            }
        }
    }

    fn history_push(&mut self, line: &str) {
        // Drop consecutive duplicates (same rule as bash HISTCONTROL=ignoredups).
        if self.history.last().is_none_or(|last| last != line) {
            self.history.push(line.to_owned());
        }
        self.history_pos = None;
        self.history_draft.clear();
    }

    fn handle_key(&mut self, event: crossterm::event::KeyEvent, writer: &mut dyn MuxWriter) {
        // Any key dismisses the help overlay.
        if self.show_help {
            self.show_help = false;
            return;
        }

        match (event.code, event.modifiers) {
            // ── Help overlay ──────────────────────────────────────────────────
            (KeyCode::F(1), _) => {
                self.show_help = true;
            }
            // crossterm intercepts Ctrl-C in raw mode; the OS never sees it.
            // We forward `!!SIGINT` over the mux socket so Node can call the
            // DAP `pause` request — same path as `startReadlineRunning`'s
            // SIGINT handler in session-driver.ts.
            (KeyCode::Char('c'), KeyModifiers::CONTROL) => {
                self.textarea = styled_textarea("");
                let _ = writer.write_line("!!SIGINT");
            }

            // ── Quit the TUI ──────────────────────────────────────────────────
            // Normal exit: type "exit" + Enter → Node terminates → socket EOF
            // → SocketMsg::Eof → should_quit.
            // Ctrl-D: EOF convention — send "exit" to Node for a graceful shutdown.
            // Ctrl-X: emergency escape hatch when the socket is hung (kills Node).
            (KeyCode::Char('d'), KeyModifiers::CONTROL) => {
                // TODO: if the target is running, Node's readline is in "running" mode
                // and discards plain input. A !!QUIT meta-command will be needed once
                // the Node socket reader handles all session states.
                let _ = writer.write_line("exit");
            }
            (KeyCode::Char('x'), KeyModifiers::CONTROL) => {
                self.should_quit = true;
            }

            // ── History navigation ────────────────────────────────────────────
            (KeyCode::Up, KeyModifiers::NONE) => self.history_up(),
            (KeyCode::Down, KeyModifiers::NONE) => self.history_down(),

            // ── Output scroll ─────────────────────────────────────────────────
            (KeyCode::PageUp, _) => self.scroll_page_up(),
            (KeyCode::PageDown, _) => self.scroll_page_down(),
            (KeyCode::End, _) => self.jump_to_bottom(),

            // ── Input editing ─────────────────────────────────────────────────
            // Enter submits; all other editing (Ctrl-A/E/K/U/W, Alt-F/B, arrows,
            // Backspace, Delete, …) is handled by ratatui-textarea (emacs/bash style).
            (KeyCode::Enter, _) => {
                let line = self.textarea.lines().first().cloned().unwrap_or_default();
                self.textarea = styled_textarea("");
                if !line.is_empty() {
                    self.history_push(&line);
                    let _ = writer.write_line(&line);
                }
            }
            // Pass everything else to the textarea for emacs/bash-style editing.
            _ => {
                self.textarea.input(event);
            }
        }
    }
}

// ── Rendering ─────────────────────────────────────────────────────────────────

/// Convert a raw output line (may contain ANSI SGR escapes and tabs) into a
/// ratatui `Line` with proper styled spans. No external crate needed — we own
/// the parser so there are no version-compatibility surprises.
///
/// Approach inspired by the `ansi-to-tui` crate by Uttarayan Mondal
/// (https://crates.io/crates/ansi-to-tui, MIT licence).
///
/// Handles: bold/dim/italic/underline/reverse/strikethrough, standard 16
/// colours, 256-colour (38;5;n / 48;5;n), true-colour (38;2;r;g;b / 48;2;r;g;b).
/// Non-SGR CSI sequences (cursor movement etc.) are silently dropped.
fn ansi_line(s: &str) -> Line<'static> {
    let s = s.trim_end_matches('\n');

    // Expand tabs to 8-space stops so ratatui cell-counting stays correct.
    let expanded: String = {
        let mut out = String::with_capacity(s.len() + 8);
        let mut col = 0usize;
        for ch in s.chars() {
            if ch == '\t' {
                let n = 8 - (col % 8);
                for _ in 0..n {
                    out.push(' ');
                }
                col += n;
            } else {
                out.push(ch);
                col += 1;
            }
        }
        out
    };

    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut style = Style::default();
    let mut plain_start = 0usize;
    let bytes = expanded.as_bytes();
    let mut i = 0usize;

    while i < bytes.len() {
        // Look for ESC [
        if bytes[i] != 0x1b || bytes.get(i + 1) != Some(&b'[') {
            i += 1;
            continue;
        }

        // Flush accumulated plain text before this escape.
        if plain_start < i {
            spans.push(Span::styled(expanded[plain_start..i].to_owned(), style));
        }

        // Scan to the final byte of the CSI sequence (first ASCII letter).
        let param_start = i + 2;
        let mut seq_end = param_start;
        while seq_end < bytes.len() && !bytes[seq_end].is_ascii_alphabetic() {
            seq_end += 1;
        }

        if seq_end < bytes.len() && bytes[seq_end] == b'm' {
            // SGR — parse numeric parameters separated by ';'.
            let raw = &expanded[param_start..seq_end];
            let codes: Vec<u32> = raw
                .split(';')
                .map(|p| if p.is_empty() { 0 } else { p.parse().unwrap_or(0) })
                .collect();
            style = apply_sgr(style, &codes);
        }
        // Any other CSI terminator (A–Z except m) is silently discarded.

        i = seq_end + 1;
        plain_start = i;
    }

    // Flush any trailing plain text.
    if plain_start < expanded.len() {
        spans.push(Span::styled(expanded[plain_start..].to_owned(), style));
    }

    if spans.is_empty() {
        Line::from(expanded)
    } else {
        Line::from(spans)
    }
}

/// Apply a parsed SGR parameter list to the current style.
fn apply_sgr(mut style: Style, codes: &[u32]) -> Style {
    let mut i = 0;
    while i < codes.len() {
        match codes[i] {
            0 => style = Style::default(),
            1 => style = style.add_modifier(Modifier::BOLD),
            2 => style = style.add_modifier(Modifier::DIM),
            3 => style = style.add_modifier(Modifier::ITALIC),
            4 => style = style.add_modifier(Modifier::UNDERLINED),
            7 => style = style.add_modifier(Modifier::REVERSED),
            9 => style = style.add_modifier(Modifier::CROSSED_OUT),
            22 => style = style.remove_modifier(Modifier::BOLD | Modifier::DIM),
            23 => style = style.remove_modifier(Modifier::ITALIC),
            24 => style = style.remove_modifier(Modifier::UNDERLINED),
            27 => style = style.remove_modifier(Modifier::REVERSED),
            29 => style = style.remove_modifier(Modifier::CROSSED_OUT),
            // Standard fg (30–37), bright fg (90–97)
            30 => style = style.fg(Color::Black),
            31 => style = style.fg(Color::Red),
            32 => style = style.fg(Color::Green),
            33 => style = style.fg(Color::Yellow),
            34 => style = style.fg(Color::Blue),
            35 => style = style.fg(Color::Magenta),
            36 => style = style.fg(Color::Cyan),
            37 => style = style.fg(Color::White),
            39 => style = style.fg(Color::Reset),
            90 => style = style.fg(Color::DarkGray),
            91 => style = style.fg(Color::LightRed),
            92 => style = style.fg(Color::LightGreen),
            93 => style = style.fg(Color::LightYellow),
            94 => style = style.fg(Color::LightBlue),
            95 => style = style.fg(Color::LightMagenta),
            96 => style = style.fg(Color::LightCyan),
            97 => style = style.fg(Color::Gray),
            // Standard bg (40–47), bright bg (100–107)
            40 => style = style.bg(Color::Black),
            41 => style = style.bg(Color::Red),
            42 => style = style.bg(Color::Green),
            43 => style = style.bg(Color::Yellow),
            44 => style = style.bg(Color::Blue),
            45 => style = style.bg(Color::Magenta),
            46 => style = style.bg(Color::Cyan),
            47 => style = style.bg(Color::White),
            49 => style = style.bg(Color::Reset),
            100 => style = style.bg(Color::DarkGray),
            101 => style = style.bg(Color::LightRed),
            102 => style = style.bg(Color::LightGreen),
            103 => style = style.bg(Color::LightYellow),
            104 => style = style.bg(Color::LightBlue),
            105 => style = style.bg(Color::LightMagenta),
            106 => style = style.bg(Color::LightCyan),
            107 => style = style.bg(Color::Gray),
            // 256-colour and true-colour fg
            38 => match (codes.get(i + 1), codes.get(i + 2)) {
                (Some(5), Some(&n)) => {
                    style = style.fg(ansi256(n as u8));
                    i += 2;
                }
                (Some(2), _) if codes.len() > i + 4 => {
                    style = style.fg(Color::Rgb(codes[i + 2] as u8, codes[i + 3] as u8, codes[i + 4] as u8));
                    i += 4;
                }
                _ => {}
            },
            // 256-colour and true-colour bg
            48 => match (codes.get(i + 1), codes.get(i + 2)) {
                (Some(5), Some(&n)) => {
                    style = style.bg(ansi256(n as u8));
                    i += 2;
                }
                (Some(2), _) if codes.len() > i + 4 => {
                    style = style.bg(Color::Rgb(codes[i + 2] as u8, codes[i + 3] as u8, codes[i + 4] as u8));
                    i += 4;
                }
                _ => {}
            },
            _ => {} // unknown / future codes — ignore
        }
        i += 1;
    }
    style
}

/// Map an xterm-256 palette index to a ratatui `Color`.
fn ansi256(n: u8) -> Color {
    match n {
        // First 16: standard + bright colours (same as the named colours above).
        0 => Color::Black,
        1 => Color::Red,
        2 => Color::Green,
        3 => Color::Yellow,
        4 => Color::Blue,
        5 => Color::Magenta,
        6 => Color::Cyan,
        7 => Color::White,
        8 => Color::DarkGray,
        9 => Color::LightRed,
        10 => Color::LightGreen,
        11 => Color::LightYellow,
        12 => Color::LightBlue,
        13 => Color::LightMagenta,
        14 => Color::LightCyan,
        15 => Color::Gray,
        // 16–231: 6×6×6 colour cube.
        16..=231 => {
            let v = n - 16;
            let b = v % 6;
            let g = (v / 6) % 6;
            let r = v / 36;
            let to_byte = |x: u8| if x == 0 { 0 } else { 55 + x * 40 };
            Color::Rgb(to_byte(r), to_byte(g), to_byte(b))
        }
        // 232–255: greyscale ramp.
        _ => {
            let v = 8 + (n - 232) * 10;
            Color::Rgb(v, v, v)
        }
    }
}

fn render(frame: &mut ratatui::Frame, app: &mut App, output_height: &Cell<u16>) {
    let has_ai = app.ai_request.is_some();

    // Build vertical layout: output | [ai request] | input
    let constraints = if has_ai {
        vec![
            Constraint::Min(1),    // output — fills remaining space
            Constraint::Length(3), // AI request
            Constraint::Length(3), // input bar
        ]
    } else {
        vec![Constraint::Min(1), Constraint::Length(3)]
    };

    let chunks = Layout::default()
        .direction(Direction::Vertical)
        .constraints(constraints)
        .split(frame.area());

    render_output(frame, app, chunks[0], output_height);

    if has_ai {
        render_ai_request(frame, app, chunks[1]);
        render_input(frame, app, chunks[2]);
    } else {
        render_input(frame, app, chunks[1]);
    }

    if app.show_help {
        render_help(frame);
    }
}

/// How many rows `line` occupies once ratatui word-wraps it into `width` columns.
///
/// Mirrors `Wrap { trim: false }`: break at whitespace, hard-split a word that cannot fit on a
/// line of its own. Kept in step with the real renderer by `wrapped_rows_matches_renderer`.
fn wrapped_rows(line: &Line, width: usize) -> usize {
    if width == 0 {
        return 1;
    }
    let text: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
    if text.is_empty() {
        return 1;
    }
    let mut rows = 1usize;
    let mut col = 0usize;
    for word in text.split_inclusive(char::is_whitespace) {
        let w = word.chars().count();
        if col + w > width && col > 0 {
            rows += 1;
            col = 0;
        }
        if w > width {
            // Hard-split: the word alone spans several rows.
            let extra = (w - 1) / width;
            rows += extra;
            col = w - extra * width;
        } else {
            col += w;
        }
    }
    rows
}

/// Pick the slice of lines to hand a wrapped Paragraph so the newest one lands on the bottom row.
///
/// Taking the last `visible_height` *logical* lines overflows the pane as soon as any of them
/// wrap, and ratatui clips a Paragraph at the bottom -- so the newest output is exactly what
/// disappears. Fill the pane by rendered rows instead, walking backwards from the newest line.
fn visible_range(all: &[Line], visible_height: usize, scroll: usize, width: usize) -> (usize, usize) {
    let end = all.len().saturating_sub(scroll);
    let mut start = end;
    let mut rows = 0usize;
    while start > 0 {
        let need = wrapped_rows(&all[start - 1], width);
        if rows + need > visible_height && rows > 0 {
            break;
        }
        rows += need;
        start -= 1;
    }
    (start, end)
}

fn render_output(frame: &mut ratatui::Frame, app: &App, area: ratatui::layout::Rect, output_height: &Cell<u16>) {
    // How many content lines fit (subtract 2 for the block border).
    // Write back so handle_key can compute proportional page-scroll amounts.
    let visible_height = area.height.saturating_sub(2) as usize;
    output_height.set(visible_height as u16);

    let all_lines: Vec<Line> = app.output.iter().map(|s| ansi_line(s)).collect();

    let inner_width = area.width.saturating_sub(2) as usize;
    let (start, end) = visible_range(&all_lines, visible_height, app.scroll as usize, inner_width);
    let visible: Vec<Line> = all_lines[start..end].to_vec();

    let status_str = if app.status.is_empty() {
        "".to_owned()
    } else {
        format!(": Status - {}", app.status)
    };

    let title = if app.scroll > 0 {
        format!(" Output{} ▲ +{} lines ", status_str, app.scroll)
    } else {
        format!(" Output{} ", status_str).to_owned()
    };

    let block = Block::default().borders(Borders::ALL).title(title);
    let para = Paragraph::new(Text::from(visible))
        .block(block)
        .wrap(Wrap { trim: false });

    frame.render_widget(para, area);
}

fn render_ai_request(frame: &mut ratatui::Frame, app: &App, area: ratatui::layout::Rect) {
    let text = app.ai_request.as_deref().unwrap_or("");
    let line = Line::from(vec![
        Span::styled(
            "⚑ AI REQUEST  ",
            Style::default().fg(Color::Yellow).add_modifier(Modifier::BOLD),
        ),
        Span::raw(text),
    ]);
    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(Color::Yellow));
    let para = Paragraph::new(line).block(block);
    frame.render_widget(para, area);
}

fn render_input(frame: &mut ratatui::Frame, app: &mut App, area: ratatui::layout::Rect) {
    let (border_style, title) = match app.history_pos {
        Some(i) => (
            Style::default().fg(Color::Cyan),
            format!(" History [{}/{}] ", i + 1, app.history.len()),
        ),
        None => (Style::default().fg(Color::Green), " Input ".to_owned()),
    };
    let block = Block::default()
        .borders(Borders::ALL)
        .title(title)
        .border_style(border_style);
    app.textarea.set_block(block);
    frame.render_widget(&app.textarea, area);
}

fn render_help(frame: &mut ratatui::Frame) {
    const ROWS: u16 = 27;
    const COLS: u16 = 56;

    let area = centered_rect(COLS, ROWS, frame.area());
    frame.render_widget(Clear, area);

    let key = Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD);
    let dim = Style::default().fg(Color::DarkGray);
    let sent_test1 = "Send text (including newlines) to RTT/Serial port if there is only one";
    let sent_test2 = "Send text (including newlines) to the specified RTT/Serial port";

    let rows: &[(&str, &str)] = &[
        ("  ↑ / ↓               ", "Navigate command history"),
        ("  PgUp / PgDn         ", "Scroll output (90 % page)"),
        ("  End                 ", "Jump output to bottom"),
        ("  Enter               ", "Submit command"),
        ("                      ", ""),
        ("  Ctrl-A / Home       ", "Beginning of line"),
        ("  Ctrl-E              ", "End of line"),
        ("  Ctrl-F / →          ", "Forward char"),
        ("  Ctrl-B / ←          ", "Backward char"),
        ("  Alt-F / Alt-B       ", "Forward / backward word"),
        ("  Ctrl-K              ", "Kill to end of line"),
        ("  Ctrl-U              ", "Kill to beginning of line"),
        ("  Ctrl-W              ", "Kill previous word"),
        ("  Backspace           ", "Delete char before cursor"),
        ("  Delete              ", "Delete char at cursor"),
        ("                      ", ""),
        ("  Ctrl-C              ", "Interrupt target"),
        ("  Ctrl-D              ", "Graceful exit"),
        ("  Ctrl-X              ", "Emergency exit"),
        ("  reset/restart       ", "Reset device or restart the session"),
        ("                      ", ""),
        ("  !!send text         ", sent_test1),
        ("  !!send [port] text  ", sent_test2),
        ("  !!ai text           ", "Send attached AI a message"),
        ("                      ", ""),
        ("  F1                  ", "Show / hide this help"),
        ("                      ", ""),
        ("  Press any key to close", ""),
    ];

    let lines: Vec<Line> = rows
        .iter()
        .map(|(k, v)| {
            if v.is_empty() {
                Line::from(Span::styled(*k, dim))
            } else {
                Line::from(vec![Span::styled(*k, key), Span::raw(*v)])
            }
        })
        .collect();

    let block = Block::default()
        .borders(Borders::ALL)
        .border_style(Style::default().fg(Color::Cyan))
        .title(Span::styled(
            " Key Bindings ",
            Style::default().fg(Color::Cyan).add_modifier(Modifier::BOLD),
        ));

    let para = Paragraph::new(Text::from(lines)).block(block);
    frame.render_widget(para, area);
}

fn centered_rect(width: u16, height: u16, area: Rect) -> Rect {
    let x = area.x + area.width.saturating_sub(width) / 2;
    let y = area.y + area.height.saturating_sub(height) / 2;
    Rect {
        x,
        y,
        width: width.min(area.width),
        height: height.min(area.height),
    }
}

// ── Public entry point ────────────────────────────────────────────────────────
enum SocketMsg {
    Line(String),
    Status(String),
    Eof,
}

/// Start the ratatui TUI. Blocks until the user quits or the socket closes.
pub fn run_tui(
    out_reader: Box<dyn MuxReader>,
    err_reader: Box<dyn MuxReader>,
    mut writer: Box<dyn MuxWriter>,
) -> Result<()> {
    let (tx, rx) = mpsc::channel::<SocketMsg>();
    let tx2 = tx.clone();

    // Background thread: stream lines from the mux socket into the channel.
    std::thread::spawn(move || {
        let mut reader = out_reader;
        loop {
            match reader.read_line() {
                Ok(Some(line)) => {
                    if tx.send(SocketMsg::Line(line)).is_err() {
                        break;
                    }
                }
                Ok(None) => {
                    let _ = tx.send(SocketMsg::Eof);
                    break;
                }
                Err(e) => {
                    let _ = tx.send(SocketMsg::Line(format!("[ERROR] {e}\n")));
                    let _ = tx.send(SocketMsg::Eof);
                    break;
                }
            }
        }
    });

    std::thread::spawn(move || {
        let mut reader = err_reader;
        loop {
            match reader.read_line() {
                Ok(Some(line)) => {
                    // Look for /^status: .*$/ lines emitted by session-driver.ts to transmit session status
                    if line.starts_with("status: ") {
                        let status = line.trim_end().strip_prefix("status: ").unwrap_or("").to_owned();
                        if tx2.send(SocketMsg::Status(status)).is_err() {
                            break;
                        }
                    }
                }
                Ok(None) => {
                    break;
                }
                Err(_) => {
                    // let _ = tx.send(SocketMsg::Line(format!("[ERROR] {e}\n")));
                    // let _ = tx.send(SocketMsg::Eof);
                    break;
                }
            }
        }
    });

    // On Unix, LLDB's PTY management can trigger SIGHUP via kqueue EV_HUP on stdin.
    // Ignore it so the TUI survives debugger attach/detach cycles.
    #[cfg(unix)]
    unsafe {
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
    }

    let mut terminal = ratatui::init();
    let result = event_loop(&mut terminal, rx, &mut *writer);
    ratatui::restore();

    // After leaving the alternate screen, print the last screenful so the
    // output is visible in the terminal scrollback rather than just vanishing.
    let term_height = crossterm::terminal::size().map(|(_, h)| h as usize).unwrap_or(24);
    if let Ok(output) = &result {
        let skip = output.len().saturating_sub(term_height.saturating_sub(2));
        for line in output.iter().skip(skip) {
            print!("{}", line);
        }
    }
    println!("─── mcu-debug session ended ───");

    result.map(|_| ())
}

fn event_loop(
    terminal: &mut DefaultTerminal,
    rx: mpsc::Receiver<SocketMsg>,
    writer: &mut dyn MuxWriter,
) -> Result<VecDeque<String>> {
    let mut app = App::new();

    for line in BANNER.lines() {
        app.push_line(line.to_string());
    }

    loop {
        // Drain all pending socket lines before rendering.
        loop {
            match rx.try_recv() {
                Ok(SocketMsg::Line(line)) => app.push_line(line),
                Ok(SocketMsg::Status(status)) => {
                    app.set_status(status);
                }
                Ok(SocketMsg::Eof) => {
                    app.should_quit = true;
                    break;
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    app.should_quit = true;
                    break;
                }
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }

        let output_height_cell = Cell::new(app.output_height);
        terminal.draw(|frame| render(frame, &mut app, &output_height_cell))?;
        app.output_height = output_height_cell.get();

        if app.should_quit {
            break;
        }

        // Poll for keyboard events with a short timeout so socket lines don't stall.
        if crossterm::event::poll(POLL_TIMEOUT)? {
            if let Event::Key(key) = crossterm::event::read()? {
                app.handle_key(key, writer);
            }
        }

        if app.should_quit {
            break;
        }
    }

    Ok(app.output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::backend::TestBackend;
    use ratatui::Terminal;

    /// Render `lines` into a `width` x `height` bordered pane and return the rows as strings.
    fn render_rows(lines: &[Line], width: u16, height: u16) -> Vec<String> {
        let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
        let visible = lines.to_vec();
        terminal
            .draw(|frame| {
                let para = Paragraph::new(Text::from(visible))
                    .block(Block::default().borders(Borders::ALL))
                    .wrap(Wrap { trim: false });
                frame.render_widget(para, frame.area());
            })
            .unwrap();
        let buf = terminal.backend().buffer().clone();
        (0..height)
            .map(|y| (0..width).map(|x| buf[(x, y)].symbol().to_owned()).collect::<String>())
            .collect()
    }

    /// Rows a single line actually occupies, measured from a real render.
    fn measured_rows(text: &str, inner_width: u16) -> usize {
        let rows = render_rows(&[Line::from(text.to_owned())], inner_width + 2, 40);
        rows[1..rows.len() - 1]
            .iter()
            .filter(|r| {
                // Strip the border glyphs by character, not byte: they are multi-byte.
                let n = r.chars().count();
                let inner: String = r.chars().skip(1).take(n.saturating_sub(2)).collect();
                !inner.trim().is_empty()
            })
            .count()
    }

    /// The estimate must never come in *under* the real thing: undercounting is what lets the
    /// newest line overflow the pane and get clipped.
    #[test]
    fn wrapped_rows_matches_renderer() {
        let samples = [
            "one",
            "[cu.usbmodem11103] LED blinking paused ",
            "[cu.usbmodem11103] https://github.com/Infineon/Code-Examples-for-ModusToolbox-Software",
            "[cu.usbmodem11103] ****************** HAL: Hello World! Example ****************** ",
            "a very long line that must wrap onto a second row",
            "supercalifragilisticexpialidociousandthensomemoretomakeitlonger",
            "short words that just barely fit in here ok",
            "",
        ];
        for w in [20u16, 22, 40, 80] {
            for s in samples {
                let predicted = wrapped_rows(&Line::from(s.to_owned()), w as usize);
                let actual = measured_rows(s, w);
                assert!(
                    predicted >= actual,
                    "width {w}: predicted {predicted} < actual {actual} for {s:?}"
                );
            }
        }
    }

    #[test]
    fn newest_line_survives_a_wrapped_earlier_line() {
        let texts = [
            "one",
            "two",
            "a very long line that must wrap onto a second row",
            "four",
            "NEWEST",
        ];
        let all: Vec<Line> = texts.iter().map(|s| Line::from((*s).to_owned())).collect();
        // 24 wide -> 22 usable; 7 tall -> 5 usable rows. The long line needs three of them.
        let (start, end) = visible_range(&all, 5, 0, 22);
        let joined = render_rows(&all[start..end], 24, 7).join("\n");
        assert!(
            joined.contains("NEWEST"),
            "newest line must reach the bottom row:\n{joined}"
        );
    }

    #[test]
    fn scroll_offset_still_walks_back_through_history() {
        let all: Vec<Line> = (0..50).map(|i| Line::from(format!("line {i}"))).collect();
        let (_, end) = visible_range(&all, 5, 10, 22);
        assert_eq!(end, 40, "scroll of 10 should stop 10 lines short of the newest");
    }
}
