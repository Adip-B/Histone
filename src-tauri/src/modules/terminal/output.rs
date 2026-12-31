//! What a shell prints, on its way to the page.
//!
//! The latest of it is kept as well. If the page starts over, the shell goes on, and
//! the new page draws the same screen from that.

use std::collections::VecDeque;
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};

/// Output that may wait for the page, which collects more after drawing what it
/// has. When a program prints faster than that, the program waits, as in any
/// terminal, and Ctrl+C still takes effect at once.
const UNREAD_BYTES: usize = 64 * 1024;
/// Enough for what the page keeps of a screen.
const RECENT_BYTES: usize = 256 * 1024;
/// Thrown away in pieces of this size, and not with every line.
const SPARE_BYTES: usize = 32 * 1024;

pub struct Output {
    state: Mutex<State>,
    changed: Condvar,
}

struct State {
    /// Not collected yet. Nothing is, while there is no page.
    unread: Vec<u8>,
    recent: Recent,
    has_reader: bool,
    /// Once the tab is closed.
    is_closed: bool,
}

impl Output {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State {
                unread: Vec::new(),
                recent: Recent::default(),
                has_reader: true,
                is_closed: false,
            }),
            changed: Condvar::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits until at most `limit` bytes are left to collect, or the tab is closed.
    fn wait_for(&self, limit: usize) -> MutexGuard<'_, State> {
        let is_over = |state: &mut State| !state.is_closed && state.unread.len() > limit;
        self.changed
            .wait_while(self.lock(), is_over)
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Adds output once there is room. False if the tab is closed.
    pub fn add(&self, bytes: &[u8]) -> bool {
        let mut state = self.wait_for(UNREAD_BYTES);
        if state.is_closed {
            return false;
        }
        state.recent.add(bytes);
        if state.has_reader {
            state.unread.extend(bytes);
        }
        true
    }

    /// Waits until everything has been collected.
    pub fn finish(&self) {
        drop(self.wait_for(0));
    }

    /// What was printed since the last call.
    pub fn take(&self) -> Vec<u8> {
        let taken = std::mem::take(&mut self.lock().unread);
        self.changed.notify_all();
        taken
    }

    /// The page is gone. The program goes on without waiting for the next one.
    pub fn detach(&self) {
        let mut state = self.lock();
        state.has_reader = false;
        state.unread = Vec::new();
        drop(state);
        self.changed.notify_all();
    }

    /// For a new page: what draws the screen as it is. The rest comes from `take`.
    pub fn attach(&self) -> Vec<u8> {
        let mut state = self.lock();
        state.has_reader = true;
        state.unread = Vec::new();
        let recent = state.recent.replay();
        drop(state);
        self.changed.notify_all();
        recent
    }

    pub fn close(&self) {
        let mut state = self.lock();
        state.is_closed = true;
        state.unread = Vec::new();
        state.recent = Recent::default();
        drop(state);
        self.changed.notify_all();
    }
}

/// The end of the output, from a place where nothing is cut in half.
#[derive(Default)]
struct Recent {
    bytes: VecDeque<u8>,
    /// Switches set in what was thrown away, such as the one for the screen of
    /// full-screen programs, with their latest position.
    modes: Vec<(u16, bool)>,
}

impl Recent {
    fn add(&mut self, bytes: &[u8]) {
        self.bytes.extend(bytes);
        if self.bytes.len() <= RECENT_BYTES + SPARE_BYTES {
            return;
        }
        let excess = self.bytes.len() - RECENT_BYTES;
        let end = self
            .bytes
            .iter()
            .enumerate()
            .skip(excess)
            .find_map(|(at, byte)| match byte {
                b'\n' => Some(at + 1),
                b'\x1b' => Some(at),
                _ => None,
            })
            .unwrap_or(excess);
        let old: Vec<u8> = self.bytes.drain(..end).collect();
        for (mode, is_on) in modes_in(&old) {
            self.modes.retain(|(other, _)| *other != mode);
            self.modes.push((mode, is_on));
        }
    }

    fn replay(&self) -> Vec<u8> {
        let mut replay: Vec<u8> = self
            .modes
            .iter()
            .flat_map(|(mode, is_on)| {
                format!("\x1b[?{mode}{}", if *is_on { 'h' } else { 'l' }).into_bytes()
            })
            .collect();
        replay.extend(&self.bytes);
        replay
    }
}

/// Every `ESC [ ? number ; number h`, or `l` for off.
fn modes_in(bytes: &[u8]) -> Vec<(u16, bool)> {
    const START: &[u8] = b"\x1b[?";
    let mut modes = Vec::new();
    let mut rest = bytes;
    while let Some(at) = rest.windows(START.len()).position(|window| window == START) {
        rest = &rest[at + START.len()..];
        let is_number = |byte: &u8| byte.is_ascii_digit() || *byte == b';';
        let length = rest.iter().take_while(|byte| is_number(byte)).count();
        let is_on = match rest.get(length) {
            Some(b'h') => true,
            Some(b'l') => false,
            _ => continue,
        };
        let numbers = String::from_utf8_lossy(&rest[..length]).into_owned();
        let numbers = numbers.split(';').filter_map(|number| number.parse().ok());
        modes.extend(numbers.map(|number| (number, is_on)));
    }
    modes
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{mpsc, Arc};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn lets_a_program_wait_until_the_page_has_caught_up() {
        let output = Arc::new(Output::new());
        assert!(output.add(&[1; UNREAD_BYTES + 1]));

        let (send, added) = mpsc::channel();
        let program = output.clone();
        thread::spawn(move || {
            for byte in 2..4 {
                let _ = send.send(program.add(&[byte; UNREAD_BYTES + 1]));
            }
        });
        let short = Duration::from_millis(50);
        let long = Duration::from_secs(5);
        assert!(added.recv_timeout(short).is_err());

        assert_eq!(output.take(), [1; UNREAD_BYTES + 1]);
        assert_eq!(added.recv_timeout(long), Ok(true));
        assert!(added.recv_timeout(short).is_err());

        // Closing the tab releases it, and nothing is kept.
        output.close();
        assert_eq!(added.recv_timeout(long), Ok(false));
        assert!(output.take().is_empty());
        output.finish();
    }

    #[test]
    fn a_new_page_gets_the_screen_and_then_only_what_is_new() {
        let output = Output::new();
        output.add(b"one ");
        assert_eq!(output.take(), b"one ");
        output.add(b"two ");

        // Without a page, nothing holds a program back.
        output.detach();
        assert!(output.add(&[b'x'; UNREAD_BYTES + 1]));
        assert!(output.add(b" three"));
        assert!(output.take().is_empty());
        output.finish();

        let screen = output.attach();
        assert!(screen.starts_with(b"one two xxx"));
        assert!(screen.ends_with(b"x three"));
        output.add(b" four");
        assert_eq!(output.take(), b" four");
    }

    #[test]
    fn keeps_the_end_from_a_clean_place_with_its_switches() {
        let mut recent = Recent::default();
        recent.add(b"\x1b[?1049h\x1b[?25l\x1b[?2004;1h");
        recent.add(b"\x1b[?25h\x1b[?9");
        let line = format!("\x1b[32m{}\x1b[0m\r\n", "é".repeat(40));
        for _ in 0..8000 {
            recent.add(line.as_bytes());
        }
        assert!(recent.bytes.len() <= RECENT_BYTES + SPARE_BYTES);
        assert!(recent.bytes.len() > RECENT_BYTES - line.len());

        let replay = String::from_utf8(recent.replay()).unwrap();
        let rest = replay
            .strip_prefix("\x1b[?1049h\x1b[?2004h\x1b[?1h\x1b[?25h")
            .unwrap();
        assert!(rest.starts_with('\x1b') || rest.starts_with("\r\n"));
        assert!(rest.ends_with(&line));
    }
}
