//! Interactive login shells, each on its own pseudo-terminal.
//!
//! A session has three threads: one reads what the shell prints, one passes it
//! on to the page, and one writes what the user types. None of them holds the
//! session list while it waits, so a stuck program can't block the others.
//!
//! Events only say that there is output; the page then collects it with
//! `terminal_read`. Tauri sends events as scripts, and WebKit holds on to recent
//! ones, so output inside them would take up memory long after it was drawn.
//!
//! Tab arrangements and each tab's recent commands are kept in
//! `terminal_state.json` in the app's data folder.

use std::collections::HashMap;
use std::env;
use std::ffi::OsString;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State};

use super::storage::{self, describe};

const DATA_EVENT: &str = "terminal:data";
const EXIT_EVENT: &str = "terminal:exit";

/// Output that may wait for the page, which collects more after drawing what it
/// has. When a program prints faster than that, the program waits, as in any
/// terminal, and Ctrl+C still takes effect at once.
const UNREAD_BYTES: usize = 64 * 1024;
/// Output is gathered for this long, or up to this size, and then announced with
/// one event. After a pause, that happens at once, so that typing doesn't lag.
const BATCH_TIME: Duration = Duration::from_millis(12);
const BATCH_BYTES: usize = 16 * 1024;
const READ_BYTES: usize = 4 * 1024;
/// Reads that may wait to be passed on.
const QUEUED_READS: usize = 64;

/// Commands kept per tab.
const HISTORY_LIMIT: usize = 100;
const STATE_FILE: &str = "terminal_state.json";

/// What both events carry.
#[derive(Clone, Serialize)]
struct Signal {
    id: u32,
}

// ---------------------------------------------------------------------------
// Managed state
// ---------------------------------------------------------------------------

#[derive(Default)]
pub struct Terminals {
    sessions: Mutex<HashMap<u32, TerminalSession>>,
    last_id: AtomicU32,
    /// Held while the state file is read and rewritten.
    state_file: Mutex<()>,
}

pub struct TerminalSession {
    pid: Option<u32>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    input: Sender<Vec<u8>>,
    unread: Arc<Unread>,
}

/// Output on its way to the page.
struct Unread {
    /// `None` once the tab is closed.
    bytes: Mutex<Option<Vec<u8>>>,
    changed: Condvar,
}

impl Unread {
    fn new() -> Self {
        Self {
            bytes: Mutex::new(Some(Vec::new())),
            changed: Condvar::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, Option<Vec<u8>>> {
        self.bytes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Waits until at most `limit` bytes are left, or the tab is closed.
    fn wait_for(&self, limit: usize) -> MutexGuard<'_, Option<Vec<u8>>> {
        let is_over =
            |bytes: &mut Option<Vec<u8>>| bytes.as_ref().is_some_and(|bytes| bytes.len() > limit);
        self.changed
            .wait_while(self.lock(), is_over)
            .unwrap_or_else(PoisonError::into_inner)
    }

    /// Adds output once there is room. False if the tab is closed.
    fn add(&self, output: &[u8]) -> bool {
        match &mut *self.wait_for(UNREAD_BYTES) {
            Some(bytes) => {
                bytes.extend(output);
                true
            }
            None => false,
        }
    }

    fn take(&self) -> Vec<u8> {
        let taken = self.lock().as_mut().map(std::mem::take);
        self.changed.notify_all();
        taken.unwrap_or_default()
    }

    fn close(&self) {
        *self.lock() = None;
        self.changed.notify_all();
    }
}

impl TerminalSession {
    /// Ends the shell: a hangup first, as when any terminal closes, and a hard
    /// kill if it is still there 200 ms later.
    fn end(self) {
        let Self {
            master,
            mut child,
            input,
            unread,
            ..
        } = self;
        // Lets go of the terminal first, which also releases the threads. A
        // process can't finish exiting while its last output waits for a
        // reader, so `wait` might never return otherwise.
        drop((master, input));
        unread.close();
        let _ = child.kill();
        let _ = child.wait();
    }

    /// Whether the shell itself is waiting for a command. Not so while another
    /// program runs in it, nor while something reads a password.
    fn at_prompt(&self) -> bool {
        // From <sys/termios.h>. Password prompts read whole lines without
        // echoing them; a shell's line editor reads single keys.
        const ECHO: u64 = 0x8;
        const ICANON: u64 = 0x100;
        let hidden = self.master.get_termios().is_some_and(|termios| {
            let flags = termios.local_flags.bits();
            flags & ICANON != 0 && flags & ECHO == 0
        });
        let foreground = self
            .master
            .process_group_leader()
            .and_then(|pid| u32::try_from(pid).ok());
        foreground.is_some() && foreground == self.pid && !hidden
    }
}

impl Terminals {
    fn lock(&self) -> MutexGuard<'_, HashMap<u32, TerminalSession>> {
        self.sessions.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn take(&self, id: u32) -> Option<TerminalSession> {
        self.lock().remove(&id)
    }

    /// The process ID of every shell, with the terminal it runs in.
    pub fn shells(&self) -> HashMap<u32, u32> {
        self.lock()
            .iter()
            .filter_map(|(id, session)| Some((session.pid?, *id)))
            .collect()
    }

    /// Ends every shell. Called when the app quits and when the page reloads,
    /// which loses the screens the shells were drawn on.
    pub fn shutdown(&self) {
        let sessions: Vec<_> = self.lock().drain().map(|(_, session)| session).collect();
        // All at once first, so slow shells don't add up.
        for session in &sessions {
            let _ = session.child.clone_killer().kill();
        }
        for session in sessions {
            session.end();
        }
    }
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

fn shell_path() -> OsString {
    env::var_os("SHELL")
        .filter(|shell| !shell.is_empty())
        .unwrap_or_else(|| "/bin/zsh".into())
}

fn home() -> PathBuf {
    env::var_os("HOME").map_or_else(|| "/".into(), PathBuf::from)
}

fn login_shell(shell: &OsString, folder: &Path) -> CommandBuilder {
    let mut command = CommandBuilder::new(shell);
    command.arg("-l");
    command.cwd(folder);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    // If Histone itself was started from a terminal, these still describe that
    // one, and macOS's zsh setup would try to restore its session.
    command.env("TERM_PROGRAM", "Histone");
    command.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    command.env_remove("TERM_SESSION_ID");
    // Apps opened from the Finder have no locale, which breaks everything
    // beyond plain ASCII in the shell.
    if ["LC_ALL", "LC_CTYPE", "LANG"]
        .iter()
        .all(|name| env::var_os(name).is_none())
    {
        command.env("LANG", "en_US.UTF-8");
    }
    command
}

/// The folder a process is in at the moment.
pub fn current_folder(pid: u32) -> Option<String> {
    let output = Command::new("/usr/sbin/lsof")
        .args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"])
        // Without a UTF-8 locale, lsof spells out accented letters as codes.
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| line.strip_prefix('n').filter(|path| path.starts_with('/')))
        .map(unescape)
}

/// Undoes how lsof writes backslashes, tabs and line breaks.
fn unescape(path: &str) -> String {
    let mut plain = String::with_capacity(path.len());
    let mut letters = path.chars();
    while let Some(letter) = letters.next() {
        if letter != '\\' {
            plain.push(letter);
            continue;
        }
        match letters.next() {
            Some('t') => plain.push('\t'),
            Some('n') => plain.push('\n'),
            Some('\\') | None => plain.push('\\'),
            Some(other) => plain.extend(['\\', other]),
        }
    }
    plain
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        cols: cols.max(1),
        rows: rows.max(1),
        ..PtySize::default()
    }
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

fn read_output(mut reader: Box<dyn Read + Send>, output: SyncSender<Vec<u8>>) {
    let mut buffer = vec![0; READ_BYTES];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => return,
            Ok(length) => {
                if output.send(buffer[..length].to_vec()).is_err() {
                    return;
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(_) => return,
        }
    }
}

/// Hands output to the page until the shell exits or its tab is closed.
fn pass_on(app: &AppHandle, id: u32, output: Receiver<Vec<u8>>, unread: &Unread) {
    let mut next = Instant::now();
    while let Ok(mut batch) = output.recv() {
        collect(&mut batch, &output, next);
        if !unread.add(&batch) {
            break;
        }
        let _ = app.emit(DATA_EVENT, Signal { id });
        next = Instant::now() + BATCH_TIME;
    }
    drop(unread.wait_for(0));

    // Already gone if the tab was closed.
    if let Some(session) = app.state::<Terminals>().take(id) {
        session.end();
    }
    let _ = app.emit(EXIT_EVENT, Signal { id });
}

/// Adds output to a batch until it is due or full, or the shell has ended. A
/// batch that is already due still takes what is there.
fn collect(batch: &mut Vec<u8>, output: &Receiver<Vec<u8>>, due: Instant) {
    while batch.len() < BATCH_BYTES {
        match output.recv_timeout(due.saturating_duration_since(Instant::now())) {
            Ok(read) => batch.extend(read),
            Err(_) => return,
        }
    }
}

fn write_input(mut writer: Box<dyn Write + Send>, input: Receiver<Vec<u8>>) {
    for bytes in input {
        if writer
            .write_all(&bytes)
            .and_then(|()| writer.flush())
            .is_err()
        {
            return;
        }
    }
}

// ---------------------------------------------------------------------------
// Saved tabs
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedTab {
    /// Empty unless the user named the tab; the shell names it otherwise.
    pub title: String,
    pub cwd: String,
    /// Oldest first, at most [`HISTORY_LIMIT`].
    pub history: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedArrangement {
    pub id: String,
    pub name: String,
    pub active_index: usize,
    pub tabs: Vec<SavedTab>,
    /// Milliseconds since 1970.
    pub updated_at: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct TerminalPersistedState {
    pub arrangements: Vec<SavedArrangement>,
    pub last_session: Option<SavedArrangement>,
    pub auto_restore: bool,
}

impl Default for TerminalPersistedState {
    fn default() -> Self {
        Self {
            arrangements: Vec::new(),
            last_session: None,
            auto_restore: true,
        }
    }
}

impl SavedArrangement {
    fn new(id: String, name: String, active_index: usize, mut tabs: Vec<SavedTab>) -> Self {
        for tab in &mut tabs {
            let excess = tab.history.len().saturating_sub(HISTORY_LIMIT);
            tab.history.drain(..excess);
        }
        Self {
            id,
            name,
            active_index: active_index.min(tabs.len().saturating_sub(1)),
            tabs,
            updated_at: since_1970().as_millis() as u64,
        }
    }
}

impl TerminalPersistedState {
    /// Adds an arrangement, or replaces the one that has the same name.
    fn save_arrangement(
        &mut self,
        name: &str,
        active_index: usize,
        tabs: Vec<SavedTab>,
    ) -> SavedArrangement {
        let existing = self
            .arrangements
            .iter_mut()
            .find(|saved| saved.name == name);
        let id = match &existing {
            Some(saved) => saved.id.clone(),
            None => format!("{:x}", since_1970().as_nanos()),
        };
        let arrangement = SavedArrangement::new(id, name.to_owned(), active_index, tabs);
        match existing {
            Some(saved) => *saved = arrangement.clone(),
            None => self.arrangements.push(arrangement.clone()),
        }
        arrangement
    }
}

fn since_1970() -> Duration {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
}

fn change_state<T>(
    app: &AppHandle,
    change: impl FnOnce(&mut TerminalPersistedState) -> T,
) -> Result<T, String> {
    let path = storage::path(app, STATE_FILE)?;
    let terminals = app.state::<Terminals>();
    let _guard = terminals
        .state_file
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    let mut state = storage::read(&path)?;
    let result = change(&mut state);
    storage::write(&path, &state)?;
    Ok(result)
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/// Runs on the main thread, like the app's exit handler, so a new shell can't
/// appear behind the back of `shutdown`.
#[tauri::command]
pub fn terminal_spawn(
    app: AppHandle,
    terminals: State<'_, Terminals>,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
) -> Result<u32, String> {
    let shell = shell_path();
    let folder = cwd
        .map(PathBuf::from)
        .filter(|folder| folder.is_dir())
        .unwrap_or_else(home);
    let pty = native_pty_system()
        .openpty(size(cols, rows))
        .map_err(describe)?;
    let reader = pty.master.try_clone_reader().map_err(describe)?;
    let writer = pty.master.take_writer().map_err(describe)?;
    let child = pty
        .slave
        .spawn_command(login_shell(&shell, &folder))
        .map_err(describe)?;

    let id = terminals.last_id.fetch_add(1, Ordering::Relaxed) + 1;
    let (input, typed) = mpsc::channel();
    let (output, printed) = mpsc::sync_channel(QUEUED_READS);
    let unread = Arc::new(Unread::new());
    // Names the tab until the shell sets a title of its own.
    let name = Path::new(&shell).file_name().unwrap_or_default();
    let _ = output.send(format!("\x1b]0;{}\x07", name.to_string_lossy()).into_bytes());

    terminals.lock().insert(
        id,
        TerminalSession {
            pid: child.process_id(),
            master: pty.master,
            child,
            input,
            unread: unread.clone(),
        },
    );
    thread::spawn(move || read_output(reader, output));
    thread::spawn(move || write_input(writer, typed));
    thread::spawn(move || pass_on(&app, id, printed, &unread));
    Ok(id)
}

#[tauri::command]
pub fn terminal_write(
    terminals: State<'_, Terminals>,
    id: u32,
    data: String,
) -> Result<(), String> {
    with(&terminals, id, |session| {
        session.input.send(data.into_bytes()).map_err(describe)
    })
}

#[tauri::command]
pub fn terminal_resize(
    terminals: State<'_, Terminals>,
    id: u32,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    with(&terminals, id, |session| {
        session.master.resize(size(cols, rows)).map_err(describe)
    })
}

/// The raw bytes that were printed since the last call.
#[tauri::command]
pub fn terminal_read(terminals: State<'_, Terminals>, id: u32) -> Response {
    let sessions = terminals.lock();
    let output = sessions.get(&id).map(|session| session.unread.take());
    Response::new(output.unwrap_or_default())
}

/// Whether what is typed now goes to the shell as a command, rather than to a
/// program or a password prompt. Only then does it belong in the history.
#[tauri::command]
pub fn terminal_at_prompt(terminals: State<'_, Terminals>, id: u32) -> bool {
    terminals
        .lock()
        .get(&id)
        .is_some_and(TerminalSession::at_prompt)
}

#[tauri::command(async)]
pub fn terminal_get_cwd(terminals: State<'_, Terminals>, id: u32) -> Result<String, String> {
    let pid = with(&terminals, id, |session| Ok(session.pid))?;
    let folder = pid.and_then(current_folder);
    Ok(folder.unwrap_or_else(|| home().to_string_lossy().into_owned()))
}

/// May wait for the shell to go, so it stays off the main thread.
#[tauri::command(async)]
pub fn terminal_kill(terminals: State<'_, Terminals>, id: u32) -> Result<(), String> {
    // A shell that is already gone is what the caller wanted.
    if let Some(session) = terminals.take(id) {
        session.end();
    }
    Ok(())
}

#[tauri::command(async)]
pub fn terminal_load_state(
    app: AppHandle,
    terminals: State<'_, Terminals>,
) -> Result<TerminalPersistedState, String> {
    let _guard = terminals
        .state_file
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    storage::read(&storage::path(&app, STATE_FILE)?)
}

#[tauri::command(async)]
pub fn terminal_save_arrangement(
    app: AppHandle,
    name: String,
    active_index: usize,
    tabs: Vec<SavedTab>,
) -> Result<SavedArrangement, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("The arrangement needs a name".into());
    }
    change_state(&app, |state| {
        state.save_arrangement(name, active_index, tabs)
    })
}

#[tauri::command(async)]
pub fn terminal_delete_arrangement(app: AppHandle, id: String) -> Result<(), String> {
    change_state(&app, |state| {
        state.arrangements.retain(|saved| saved.id != id);
    })
}

#[tauri::command(async)]
pub fn terminal_save_last_session(
    app: AppHandle,
    active_index: usize,
    tabs: Vec<SavedTab>,
    auto_restore: Option<bool>,
) -> Result<(), String> {
    change_state(&app, |state| {
        state.last_session = Some(SavedArrangement::new(
            "last-session".into(),
            "Last session".into(),
            active_index,
            tabs,
        ));
        if let Some(auto_restore) = auto_restore {
            state.auto_restore = auto_restore;
        }
    })
}

fn with<T>(
    terminals: &Terminals,
    id: u32,
    action: impl FnOnce(&TerminalSession) -> Result<T, String>,
) -> Result<T, String> {
    let sessions = terminals.lock();
    let session = sessions
        .get(&id)
        .ok_or_else(|| format!("Terminal {id} is closed"))?;
    action(session)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn lets_a_program_wait_until_the_page_has_caught_up() {
        let unread = Arc::new(Unread::new());
        assert!(unread.add(&[1; UNREAD_BYTES + 1]));

        let (send, added) = mpsc::channel();
        let program = unread.clone();
        thread::spawn(move || {
            for byte in 2..4 {
                let _ = send.send(program.add(&[byte; UNREAD_BYTES + 1]));
            }
        });
        let short = Duration::from_millis(50);
        let long = Duration::from_secs(5);
        assert!(added.recv_timeout(short).is_err());

        assert_eq!(unread.take(), [1; UNREAD_BYTES + 1]);
        assert_eq!(added.recv_timeout(long), Ok(true));
        assert!(added.recv_timeout(short).is_err());

        // Closing the tab releases it, and nothing is kept.
        unread.close();
        assert_eq!(added.recv_timeout(long), Ok(false));
        assert!(unread.take().is_empty());
        drop(unread.wait_for(0));
    }

    #[test]
    fn collects_output_until_it_is_due_or_full() {
        let (send, output) = mpsc::channel();
        let ms = Duration::from_millis;
        let collected = |due: Duration| {
            let start = Instant::now();
            let mut batch = b"a".to_vec();
            collect(&mut batch, &output, start + due);
            (batch.len(), start.elapsed())
        };

        // Nothing holds back the first piece after a pause.
        let (length, took) = collected(ms(0));
        assert_eq!(length, 1);
        assert!(took < ms(10), "{took:?}");

        // Even when due, it takes along what is already there.
        send.send(vec![0; 10]).unwrap();
        assert_eq!(collected(ms(0)).0, 11);

        let later = send.clone();
        thread::spawn(move || {
            thread::sleep(ms(20));
            let _ = later.send(vec![0; 10]);
        });
        let (length, took) = collected(ms(200));
        assert_eq!(length, 11);
        assert!(took >= ms(200), "{took:?}");

        for _ in 0..8 {
            send.send(vec![0; READ_BYTES]).unwrap();
        }
        let (length, took) = collected(ms(5000));
        assert!((BATCH_BYTES..BATCH_BYTES + READ_BYTES).contains(&length));
        assert!(took < ms(1000), "{took:?}");

        while output.try_recv().is_ok() {}
        drop(send);
        assert!(collected(ms(5000)).1 < ms(1000));
    }

    /// A login shell on a real pseudo-terminal that runs a script.
    fn open(script: &str, folder: &Path) -> (TerminalSession, Box<dyn Read + Send>) {
        let pty = native_pty_system().openpty(size(91, 27)).unwrap();
        let mut command = login_shell(&"/bin/zsh".into(), folder);
        command.args(["-c", script]);
        let child = pty.slave.spawn_command(command).unwrap();
        let reader = pty.master.try_clone_reader().unwrap();
        let session = TerminalSession {
            pid: child.process_id(),
            master: pty.master,
            child,
            input: mpsc::channel().0,
            unread: Arc::new(Unread::new()),
        };
        (session, reader)
    }

    fn read_until(reader: &mut Box<dyn Read + Send>, end: &str) -> String {
        let mut bytes = Vec::new();
        let mut buffer = [0; 1024];
        while !String::from_utf8_lossy(&bytes).contains(end) {
            match reader.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(length) => bytes.extend(&buffer[..length]),
            }
        }
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn is_running(pid: u32) -> bool {
        let ps = Command::new("ps").args(["-p", &pid.to_string()]).output();
        ps.unwrap().status.success()
    }

    fn scratch(name: &str) -> PathBuf {
        let folder = env::temp_dir().join(format!("histone-test-{}-{name}", std::process::id()));
        fs::create_dir_all(&folder).unwrap();
        folder.canonicalize().unwrap()
    }

    #[test]
    fn starts_a_login_shell_in_the_folder_with_the_right_environment() {
        let folder = scratch("shell");
        let (session, mut reader) = open(
            "[[ -o login ]] && echo login; pwd; stty size; tty -s && echo tty; \
             echo $TERM $COLORTERM $TERM_PROGRAM \"[$TERM_SESSION_ID]\"; echo the-end",
            &folder,
        );
        let output = read_until(&mut reader, "the-end");
        for expected in [
            "login",
            folder.to_str().unwrap(),
            "27 91",
            "tty",
            "xterm-256color truecolor Histone []",
        ] {
            assert!(output.contains(expected), "{expected:?} not in {output:?}");
        }
        drop(reader);
        session.end();
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn ends_a_shell_that_ignores_the_hangup() {
        let (session, mut reader) = open(
            "trap '' HUP; echo ready; while true; do sleep 1; done",
            &home(),
        );
        read_until(&mut reader, "ready");
        drop(reader);
        let pid = session.pid.unwrap();
        session.end();
        assert!(!is_running(pid));
    }

    /// Without letting go of the terminal first, this never returns.
    #[test]
    fn ends_a_shell_whose_output_nobody_reads() {
        let (session, mut reader) = open("while true; do echo flood; done", &home());
        read_until(&mut reader, "flood");
        thread::sleep(std::time::Duration::from_millis(200));
        drop(reader);
        let pid = session.pid.unwrap();
        session.end();
        assert!(!is_running(pid));
    }

    #[test]
    fn finds_the_folder_a_shell_is_in() {
        let folder = scratch("caf\u{e9} \\ \u{1f3b5}");
        let (session, mut reader) = open("echo ready; read", &folder);
        read_until(&mut reader, "ready");
        let found = current_folder(session.pid.unwrap());
        assert_eq!(found.as_deref(), folder.to_str());
        drop(reader);
        session.end();
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn password_prompts_are_not_the_shell_prompt() {
        let (session, mut reader) = open("echo ready; read -s; echo", &home());
        read_until(&mut reader, "ready");
        thread::sleep(std::time::Duration::from_millis(200));
        assert!(!session.at_prompt());
        drop(reader);
        session.end();
    }

    fn tab(commands: usize) -> SavedTab {
        SavedTab {
            title: "Build".into(),
            cwd: "/tmp".into(),
            history: (1..=commands)
                .map(|number| format!("echo {number}"))
                .collect(),
        }
    }

    #[test]
    fn keeps_only_the_latest_100_commands() {
        let saved = SavedArrangement::new("a".into(), "A".into(), 9, vec![tab(130), tab(3)]);
        assert_eq!(saved.tabs[0].history.len(), 100);
        assert_eq!(saved.tabs[0].history[0], "echo 31");
        assert_eq!(saved.tabs[0].history[99], "echo 130");
        assert_eq!(saved.tabs[1].history.len(), 3);
        assert_eq!(saved.active_index, 1);
    }

    #[test]
    fn state_survives_a_round_trip_and_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let folder = scratch("state");
        let path = folder.join("new folder").join(STATE_FILE);
        assert_eq!(
            storage::read::<TerminalPersistedState>(&path).unwrap(),
            Default::default()
        );

        let mut state = TerminalPersistedState::default();
        let first = state.save_arrangement("Work", 0, vec![tab(2)]);
        state.save_arrangement("Home", 0, vec![tab(1)]);
        let again = state.save_arrangement("Work", 1, vec![tab(2), tab(4)]);
        assert_eq!(first.id, again.id);
        assert_eq!(state.arrangements.len(), 2);
        state.auto_restore = false;
        storage::write(&path, &state).unwrap();
        assert_eq!(
            storage::read::<TerminalPersistedState>(&path).unwrap(),
            state
        );
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);

        fs::write(&path, "{ damaged").unwrap();
        assert_eq!(
            storage::read::<TerminalPersistedState>(&path).unwrap(),
            Default::default()
        );
        assert!(path.with_extension("damaged.json").exists());
        fs::remove_dir_all(folder).unwrap();
    }
}
