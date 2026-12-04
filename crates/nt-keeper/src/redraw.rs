//! Builds the byte stream that brings a freshly attached terminal to the
//! session's current state (scrollback, screen, cursor, input modes, title).

use std::num::NonZeroU16;

use vt100::capture::{BasicFormattedCaptureRange, BasicFormattedCaptureState};

/// Lines of history kept per session (vt100 trims blank cells of scrolled-off
/// rows, so short lines stay cheap).
pub const SCROLLBACK: usize = 2000;
/// Lines of history replayed on attach.
pub const REPLAY_LINES: usize = 1000;

/// Reset, wipe the client's screen and scrollback.
const RESET: &[u8] = b"\x1bc\x1b[H\x1b[2J\x1b[3J";

/// vt100 hands the window title to a callback instead of storing it.
#[derive(Default)]
pub struct Cb {
    title: Vec<u8>,
}

impl vt100::Callbacks for Cb {
    fn set_window_title(&mut self, _: &mut vt100::Screen, title: &[u8]) {
        self.title = title.iter().copied().filter(|b| *b >= 0x20 && *b != 0x7f).take(512).collect();
    }
}

pub type Term = vt100::Parser<Cb>;

fn nz(n: u16) -> NonZeroU16 {
    NonZeroU16::new(n).unwrap_or(NonZeroU16::MIN)
}

pub fn new_term(rows: u16, cols: u16) -> Term {
    vt100::Parser::new_with_callbacks(nz(rows), nz(cols), SCROLLBACK, Cb::default())
}

pub fn set_size(t: &mut Term, rows: u16, cols: u16) {
    t.set_size(nz(rows), nz(cols));
}

/// Redraw for an attaching client. `term` must already be at the client's size.
pub fn redraw(term: &Term) -> Vec<u8> {
    let screen = term.screen();
    let mut out = RESET.to_vec();
    if screen.alternate_screen() {
        // vim, htop, less...: their screen is all that is visible. (vt100 does
        // not expose the primary screen while the alternate one is active.)
        out.extend_from_slice(b"\x1b[?1049h");
    } else {
        // History + screen as plain lines (SGR only; soft-wrapped rows stay
        // joined so the client can reflow them). They scroll up into the
        // client's scrollback and leave the screen rows at the bottom; the
        // exact repaint below then fixes cursor, attributes and modes.
        let mut text = String::new();
        let mut st = BasicFormattedCaptureState::new();
        let _ = screen.write_contents_formatted_basic(&mut text, BasicFormattedCaptureRange::Full(&mut st));
        let keep = REPLAY_LINES + usize::from(screen.size().0.get());
        let start = text.rmatch_indices('\n').nth(keep - 1).map(|(i, _)| i + 1).unwrap_or(0);
        out.extend_from_slice(b"\x1b[m");
        for (i, line) in text[start..].split('\n').enumerate() {
            if i > 0 {
                out.extend_from_slice(b"\r\n");
            }
            out.extend_from_slice(line.as_bytes());
        }
    }
    // Exact screen (cleared and repainted in place), cursor position and
    // visibility, current SGR attributes, keypad / cursor-key / bracketed-paste
    // / mouse modes, cursor style.
    out.extend_from_slice(screen.state_formatted().as_bytes());
    let title = &term.callbacks().title;
    if !title.is_empty() {
        out.extend_from_slice(b"\x1b]2;");
        out.extend_from_slice(title);
        out.push(0x07);
    }
    out
}

/// Most lines a preview may ask for (the screen is never taller than this anyway).
pub const PEEK_MAX: u16 = 1000;

/// The visible screen as plain text for a preview (`nt-keeper peek`): no
/// colours or escapes, trailing spaces and blank rows below the content cut,
/// the last `lines` rows kept (0 = all). Read-only: does not touch the model.
pub fn peek_text(term: &Term, lines: u16) -> String {
    let screen = term.screen();
    let cols = screen.size().1.get();
    let mut rows: Vec<String> = screen.rows(0, cols).map(|r| r.trim_end().to_string()).collect();
    while rows.last().is_some_and(|r| r.is_empty()) {
        rows.pop();
    }
    let keep = if lines == 0 { rows.len() } else { usize::from(lines.min(PEEK_MAX)) };
    let start = rows.len().saturating_sub(keep);
    let mut out = rows[start..].join("\n");
    if !out.is_empty() {
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peek_plain_text() {
        let mut t = new_term(6, 30);
        assert_eq!(peek_text(&t, 15), "");
        for i in 0..10 {
            t.process(format!("\x1b[3{}mline {i}\x1b[m   \r\n", i % 8).as_bytes());
        }
        t.process(b"prompt$ ");
        // 6 rows on screen: lines 5..9 + the prompt; no escapes, no trailing blanks.
        assert_eq!(peek_text(&t, 0), "line 5\nline 6\nline 7\nline 8\nline 9\nprompt$\n");
        assert_eq!(peek_text(&t, 2), "line 9\nprompt$\n");
        let mut fresh = new_term(24, 80);
        fresh.process(b"$ ls\r\na  b\r\n$ ");
        // Blank rows under the prompt are not part of the preview.
        assert_eq!(peek_text(&fresh, 15), "$ ls\na  b\n$\n");
        // Full-screen apps: their (alternate) screen is what is shown.
        fresh.process(b"\x1b[?1049h\x1b[H\x1b[2Jtop - 10:00\x1b[3;1Hmem");
        assert_eq!(peek_text(&fresh, 15), "top - 10:00\n\nmem\n");
        // Peeking changes nothing.
        let before = fresh.screen().contents_formatted();
        let _ = peek_text(&fresh, 3);
        assert_eq!(fresh.screen().contents_formatted(), before);
    }

    fn assert_same_screen(a: &Term, b: &Term) {
        let (a, b) = (a.screen(), b.screen());
        assert_eq!(a.contents(), b.contents());
        assert_eq!(a.contents_formatted(), b.contents_formatted());
        assert_eq!(a.cursor_position(), b.cursor_position());
        assert_eq!(a.hide_cursor(), b.hide_cursor());
        assert_eq!(a.alternate_screen(), b.alternate_screen());
        assert_eq!(a.application_cursor(), b.application_cursor());
        assert_eq!(a.application_keypad(), b.application_keypad());
        assert_eq!(a.bracketed_paste(), b.bracketed_paste());
        assert_eq!(a.mouse_protocol_mode(), b.mouse_protocol_mode());
        assert_eq!(a.mouse_protocol_encoding(), b.mouse_protocol_encoding());
        assert_eq!(a.attributes_formatted(), b.attributes_formatted());
    }

    #[test]
    fn shell_with_scrollback() {
        let mut src = new_term(10, 40);
        for i in 0..1500 {
            src.process(format!("\x1b[3{}mline {i}\x1b[m tail\r\n", i % 8).as_bytes());
        }
        src.process("prompt$ échο 漢字 \x1b[1mbold".as_bytes());
        let bytes = redraw(&src);
        let mut dst = new_term(10, 40);
        dst.process(&bytes);
        assert_same_screen(&src, &dst);
        // The replayed history is in the new terminal's scrollback, in order,
        // capped at REPLAY_LINES. 1500 lines + prompt: the 10-row screen holds
        // lines 1491..1499 + the prompt, so history ends with line 1490.
        dst.screen_mut().set_scrollback(usize::MAX);
        assert_eq!(dst.screen().scrollback(), REPLAY_LINES);
        assert_eq!(dst.screen().contents().lines().next().unwrap(), format!("line {} tail", 1491 - REPLAY_LINES));
        dst.screen_mut().set_scrollback(1);
        assert_eq!(dst.screen().contents().lines().next().unwrap(), "line 1490 tail");
        // Colours survive in history.
        assert_eq!(dst.screen().cell(0, 0).unwrap().fgcolor(), vt100::Color::Idx((1490 % 8) as u8));
    }

    #[test]
    fn full_screen_app_on_alternate_screen() {
        let mut src = new_term(12, 50);
        src.process(b"$ vim notes.txt\r\n");
        // What a vim-like app sends: title, alt screen, app cursor keys,
        // keypad, bracketed paste, mouse, draw, hidden cursor.
        src.process(b"\x1b]2;notes.txt - VIM\x07\x1b[?1049h\x1b[?1h\x1b=\x1b[?2004h\x1b[?1000h\x1b[?1006h");
        src.process(b"\x1b[H\x1b[2J\x1b[1;1Hhello world\x1b[2;1H\x1b[34m~\x1b[3;1H~\x1b[m");
        src.process(b"\x1b[12;1H\x1b[7m-- INSERT --\x1b[m\x1b[1;6H\x1b[?25l");
        let bytes = redraw(&src);
        let mut dst = new_term(12, 50);
        dst.process(&bytes);
        assert!(dst.screen().alternate_screen());
        assert_same_screen(&src, &dst);
        assert!(dst.screen().contents().contains("-- INSERT --"));
        assert_eq!(dst.callbacks().title, b"notes.txt - VIM");
        // Leaving the alternate screen works on the client too.
        dst.process(b"\x1b[?1049l");
        assert!(!dst.screen().alternate_screen());
    }

    #[test]
    fn wrapped_long_lines_and_cursor_past_end() {
        let mut src = new_term(5, 20);
        let long = "x".repeat(47);
        for _ in 0..8 {
            src.process(format!("{long}\r\n").as_bytes());
        }
        src.process("12345678901234567890".as_bytes()); // cursor in the pending-wrap column
        let bytes = redraw(&src);
        let mut dst = new_term(5, 20);
        dst.process(&bytes);
        assert_same_screen(&src, &dst);
        // Typing continues on the next line in both.
        src.process(b"Z");
        dst.process(b"Z");
        assert_eq!(src.screen().contents(), dst.screen().contents());
    }

    #[test]
    fn fresh_session() {
        let mut src = new_term(24, 80);
        src.process(b"$ ");
        let mut dst = new_term(24, 80);
        dst.process(&redraw(&src));
        assert_same_screen(&src, &dst);
        dst.screen_mut().set_scrollback(usize::MAX);
        assert_eq!(dst.screen().scrollback(), 0);
    }
}
