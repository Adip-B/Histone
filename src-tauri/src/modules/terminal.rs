//! Interactive login shells, each on its own pseudo-terminal.
//!
//! A session has three threads: one reads what the shell prints, one passes it
//! on to the page, and one writes what the user types. None of them holds the
//! session list while it waits, so a stuck program can't block the others.
//!
//! Shells belong to the app and not to the page: if the page starts over, they go on,
//! and it takes them up again with `terminal_attach`.
//!
//! Events only say that there is output; the page then collects it with
//! `terminal_read`. Tauri sends events as scripts, and WebKit holds on to recent
//! ones, so output inside them would take up memory long after it was drawn.
//!
//! Tab arrangements and each tab's recent commands are kept in
//! `terminal_state.json` in the app's data folder, and what was on their screens
//! next to it, in one file per tab.

use std::collections::HashMap;
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, Sender, SyncSender};
use std::sync::{Arc, Mutex, MutexGuard, Once, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State};

use super::ports::{output_of, split_word};
use super::storage::{self, describe};
use output::Output;

mod output;

const DATA_EVENT: &str = "terminal:data";
const EXIT_EVENT: &str = "terminal:exit";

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
/// What was on the screens of saved tabs, as text with colors.
const SCREENS_FOLDER: &str = "screens";
/// Holds what a zsh reads when it starts in a tab.
const SHELL_FOLDER: &str = "shell";
const ZSHENV: &str = include_str!("terminal.zshenv");
/// Characters of a command that a question shows.
const RUNNING_LIMIT: usize = 60;

extern "C" {
    fn killpg(group: i32, signal: i32) -> i32;
}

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
    output: Arc<Output>,
}

impl TerminalSession {
    /// Ends the shell: a hangup first, as when any terminal closes, and a hard
    /// kill if it is still there 200 ms later.
    fn end(self) {
        let Self {
            master,
            mut child,
            input,
            output,
            ..
        } = self;
        // Lets go of the terminal first, which also releases the threads. A
        // process can't finish exiting while its last output waits for a
        // reader, so `wait` might never return otherwise.
        drop((master, input));
        output.close();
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
        let foreground = self.foreground();
        foreground.is_some() && foreground == self.pid && !hidden
    }

    /// The process group that has the keyboard: the shell's own at the prompt.
    fn foreground(&self) -> Option<u32> {
        self.master
            .process_group_leader()
            .and_then(|pid| u32::try_from(pid).ok())
    }

    /// Reaches the program in the foreground with everything it started, but never
    /// the shell. False if there is none.
    fn signal(&self, signal: i32) -> bool {
        let group = self.foreground().filter(|group| Some(*group) != self.pid);
        let Some(group) = group.and_then(|group| i32::try_from(group).ok()) else {
            return false;
        };
        // SAFETY: Two numbers. The group is one of this terminal and above 1.
        group > 1 && unsafe { killpg(group, signal) } == 0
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

    pub fn is_empty(&self) -> bool {
        self.lock().is_empty()
    }

    /// What runs in the terminals, in front of the prompt or behind it.
    pub fn running(&self) -> Vec<Running> {
        let mut shells: Vec<_> = self
            .lock()
            .iter()
            .filter_map(|(id, session)| Some((*id, session.pid?, session.foreground())))
            .collect();
        if shells.is_empty() {
            return Vec::new();
        }
        shells.sort_unstable();
        let columns = ["-axww", "-o", "pid=,ppid=,pgid=,args="];
        find_running(&output_of("/bin/ps", &columns).unwrap_or_default(), &shells)
    }

    /// The page starts over. Its shells wait for the new one.
    pub fn detach(&self) {
        for session in self.lock().values() {
            session.output.detach();
        }
    }

    /// Ends every shell. Called when the app quits.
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
// Running programs
// ---------------------------------------------------------------------------

/// A program that would end with its terminal.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Running {
    /// The terminal it runs in.
    id: u32,
    command: String,
}

/// Reads `ps -o pid=,ppid=,pgid=,args=`. `shells` lists each terminal with its
/// shell and the process group in the foreground. A pipeline counts as one.
fn find_running(output: &str, shells: &[(u32, u32, Option<u32>)]) -> Vec<Running> {
    let processes: Vec<(u32, u32, u32, &str)> = output
        .lines()
        .filter_map(|line| {
            let (pid, rest) = split_word(line)?;
            let (parent, rest) = split_word(rest)?;
            let (group, command) = split_word(rest)?;
            Some((
                pid.parse().ok()?,
                parent.parse().ok()?,
                group.parse().ok()?,
                command,
            ))
        })
        .collect();

    let mut running = Vec::new();
    for &(id, shell, foreground) in shells {
        let mut groups = Vec::new();
        for &(pid, parent, group, command) in &processes {
            // The leader of the foreground may have lost the shell as its parent.
            let is_job = parent == shell || Some(pid) == foreground;
            if !is_job || group == shell || groups.contains(&group) {
                continue;
            }
            if Some(group) != foreground && is_helper(command) {
                continue;
            }
            groups.push(group);
            running.push(Running {
                id,
                command: shorten(command),
            });
        }
    }
    running
}

/// Prompt themes keep copies of the shell and small services in the background.
fn is_helper(command: &str) -> bool {
    let program = shorten(command);
    let name = program.split(' ').next().unwrap_or_default();
    ["zsh", "-zsh", "bash", "-bash", "fish", "-fish"].contains(&name)
        || name.starts_with("gitstatusd")
}

/// Leaves out where the program is, and the end of long commands.
fn shorten(command: &str) -> String {
    let (path, arguments) = command.split_at(command.find(' ').unwrap_or(command.len()));
    let name = path.rsplit('/').next().unwrap_or(path);
    let text = format!("{name}{arguments}");
    match text.char_indices().nth(RUNNING_LIMIT) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text,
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

/// Gives a new zsh the tab's commands, so that the arrow keys find them before
/// those of other tabs, and has it say where its prompts are.
///
/// zsh looks for its files in ZDOTDIR. There it finds Histone's `.zshenv`, which
/// hands over to the user's own files and reads the commands at the first prompt.
fn set_up_zsh(
    shell: &mut CommandBuilder,
    folder: &Path,
    id: u32,
    history: &[String],
) -> io::Result<()> {
    static CLEAN: Once = Once::new();
    // Shells that never got to a prompt leave their file behind.
    CLEAN.call_once(|| drop(fs::remove_dir_all(folder)));

    let commands = folder.join(format!("history-{id}"));
    storage::replace(&folder.join(".zshenv"), ZSHENV.as_bytes())?;
    if !history.is_empty() {
        storage::replace(&commands, &zsh_history(history))?;
        shell.env("HISTONE_HISTORY", commands);
    }
    if let Some(own) = env::var_os("ZDOTDIR") {
        shell.env("HISTONE_ZDOTDIR", own);
    }
    shell.env("ZDOTDIR", folder);
    Ok(())
}

/// Commands the way zsh keeps them in a file: a backslash before each line break
/// inside a command, and bytes that zsh uses itself behind a marker.
fn zsh_history(commands: &[String]) -> Vec<u8> {
    const MARKER: u8 = 0x83;
    let mut file = Vec::new();
    for command in commands {
        for byte in command.bytes() {
            match byte {
                b'\n' => file.extend(b"\\\n"),
                0 | MARKER..=0xa2 => file.extend([MARKER, byte ^ 32]),
                _ => file.push(byte),
            }
        }
        // Or it would seem to go on in the next line.
        if command.trim_end_matches(' ').ends_with('\\') {
            file.push(b' ');
        }
        file.push(b'\n');
    }
    file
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
fn pass_on(app: &AppHandle, id: u32, printed: Receiver<Vec<u8>>, output: &Output) {
    let mut next = Instant::now();
    while let Ok(mut batch) = printed.recv() {
        collect(&mut batch, &printed, next);
        if !output.add(&batch) {
            break;
        }
        let _ = app.emit(DATA_EVENT, Signal { id });
        next = Instant::now() + BATCH_TIME;
    }
    output.finish();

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
    /// The file with what was on its screen. Empty if there was nothing.
    pub screen: String,
    /// The shell that runs in it, for a page that starts over. Numbers begin again
    /// with every launch, so it says nothing after that.
    pub session: Option<u32>,
    /// Its place in the arrangement's `groups`, if it belongs to one.
    pub group: Option<usize>,
    /// The other shells, if the tab is split.
    pub split: Vec<SavedPane>,
    /// One below the other instead of side by side.
    pub stacked: bool,
    /// How much of the tab each shell gets, the first one included.
    pub shares: Vec<f64>,
}

/// Like the fields of [`SavedTab`] with the same names.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedPane {
    pub cwd: String,
    pub history: Vec<String>,
    pub screen: String,
    pub session: Option<u32>,
}

/// Tabs that belong together, in the order of the tab bar.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedGroup {
    pub name: String,
    pub collapsed: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SavedArrangement {
    pub id: String,
    pub name: String,
    pub active_index: usize,
    pub tabs: Vec<SavedTab>,
    pub groups: Vec<SavedGroup>,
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
    fn new(
        id: String,
        name: String,
        active_index: usize,
        mut tabs: Vec<SavedTab>,
        groups: Vec<SavedGroup>,
    ) -> Self {
        for tab in &mut tabs {
            let others = tab.split.iter_mut().map(|pane| &mut pane.history);
            for history in others.chain([&mut tab.history]) {
                let excess = history.len().saturating_sub(HISTORY_LIMIT);
                history.drain(..excess);
            }
        }
        Self {
            id,
            name,
            active_index: active_index.min(tabs.len().saturating_sub(1)),
            tabs,
            groups,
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
        groups: Vec<SavedGroup>,
    ) -> SavedArrangement {
        let existing = self
            .arrangements
            .iter_mut()
            .find(|saved| saved.name == name);
        let id = match &existing {
            Some(saved) => saved.id.clone(),
            None => format!("{:x}", since_1970().as_nanos()),
        };
        let arrangement = SavedArrangement::new(id, name.to_owned(), active_index, tabs, groups);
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
    forget_screens(&storage::path(app, SCREENS_FOLDER)?, &state);
    Ok(result)
}

/// Removes the screens that no saved tab has any more.
fn forget_screens(folder: &Path, state: &TerminalPersistedState) {
    let saved: Vec<_> = state
        .arrangements
        .iter()
        .chain(&state.last_session)
        .flat_map(|arrangement| &arrangement.tabs)
        .flat_map(|tab| {
            let others = tab.split.iter().map(|pane| &pane.screen);
            others.chain([&tab.screen])
        })
        .map(OsStr::new)
        .collect();
    for file in fs::read_dir(folder).into_iter().flatten().flatten() {
        if !saved.contains(&file.file_name().as_os_str()) {
            let _ = fs::remove_file(file.path());
        }
    }
}

/// The file of a screen. Its name comes from the page, so it can't be a path.
fn screen_file(app: &AppHandle, screen: &str) -> Result<PathBuf, String> {
    if screen.is_empty() || !screen.bytes().all(|byte| byte.is_ascii_alphanumeric()) {
        return Err(format!("{screen:?} is not a screen"));
    }
    Ok(storage::path(app, SCREENS_FOLDER)?.join(screen))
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
    history: Vec<String>,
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
    let id = terminals.last_id.fetch_add(1, Ordering::Relaxed) + 1;
    // Names the tab until the shell sets a title of its own.
    let name = Path::new(&shell).file_name().unwrap_or_default();
    let mut command = login_shell(&shell, &folder);
    if name == "zsh" {
        // Not worth going without a shell for.
        let _ = storage::path(&app, SHELL_FOLDER)
            .map(|folder| set_up_zsh(&mut command, &folder, id, &history));
    }
    let child = pty.slave.spawn_command(command).map_err(describe)?;

    let (input, typed) = mpsc::channel();
    let (print, printed) = mpsc::sync_channel(QUEUED_READS);
    let output = Arc::new(Output::new());
    let _ = print.send(format!("\x1b]0;{}\x07", name.to_string_lossy()).into_bytes());

    terminals.lock().insert(
        id,
        TerminalSession {
            pid: child.process_id(),
            master: pty.master,
            child,
            input,
            output: output.clone(),
        },
    );
    thread::spawn(move || read_output(reader, print));
    thread::spawn(move || write_input(writer, typed));
    thread::spawn(move || pass_on(&app, id, printed, &output));
    Ok(id)
}

/// The shells that run, for a page that starts over. The oldest one comes first.
#[tauri::command]
pub fn terminal_sessions(terminals: State<'_, Terminals>) -> Vec<u32> {
    let mut ids: Vec<_> = terminals.lock().keys().copied().collect();
    ids.sort_unstable();
    ids
}

/// Takes up a shell again. Gives back what draws its screen.
#[tauri::command]
pub fn terminal_attach(terminals: State<'_, Terminals>, id: u32) -> Result<Response, String> {
    with(&terminals, id, |session| {
        Ok(Response::new(session.output.attach()))
    })
}

/// Tells the program in front to end: "interrupt" like Ctrl+C, "end", or "force".
/// False if nothing but the shell runs.
#[tauri::command]
pub fn terminal_signal(
    terminals: State<'_, Terminals>,
    id: u32,
    signal: String,
) -> Result<bool, String> {
    let number = match signal.as_str() {
        "interrupt" => 2,
        "end" => 15,
        "force" => 9,
        _ => return Err(format!("{signal:?} is not a signal")),
    };
    with(&terminals, id, |session| Ok(session.signal(number)))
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
    let output = sessions.get(&id).map(|session| session.output.take());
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
pub fn terminal_running(terminals: State<'_, Terminals>) -> Vec<Running> {
    terminals.running()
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
    groups: Vec<SavedGroup>,
) -> Result<SavedArrangement, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("The arrangement needs a name".into());
    }
    change_state(&app, |state| {
        state.save_arrangement(name, active_index, tabs, groups)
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
    groups: Vec<SavedGroup>,
    auto_restore: Option<bool>,
) -> Result<(), String> {
    change_state(&app, |state| {
        state.last_session = Some(SavedArrangement::new(
            "last-session".into(),
            "Last session".into(),
            active_index,
            tabs,
            groups,
        ));
        if let Some(auto_restore) = auto_restore {
            state.auto_restore = auto_restore;
        }
    })
}

/// Keeps what is on a tab's screen, in place of `screen` if that is given. Gives
/// back its name for [`SavedTab`]. Unless one is saved with it, it is removed again.
#[tauri::command(async)]
pub fn terminal_save_screen(
    app: AppHandle,
    terminals: State<'_, Terminals>,
    screen: Option<String>,
    text: String,
) -> Result<String, String> {
    let screen = screen.unwrap_or_else(|| format!("{:x}", since_1970().as_nanos()));
    let _guard = terminals
        .state_file
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    storage::replace(&screen_file(&app, &screen)?, text.as_bytes()).map_err(describe)?;
    Ok(screen)
}

#[tauri::command(async)]
pub fn terminal_load_screen(app: AppHandle, screen: String) -> Result<Response, String> {
    let text = fs::read(screen_file(&app, &screen)?).map_err(describe)?;
    Ok(Response::new(text))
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
            output: Arc::new(Output::new()),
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
    fn a_new_shell_knows_the_commands_of_its_tab() {
        let home = scratch("history");
        let own = "echo from-another-tab\n";
        fs::write(home.join(".zsh_history"), own).unwrap();
        fs::write(home.join(".zshenv"), "OWN=file\n").unwrap();
        fs::write(home.join(".zshrc"), "PS1='[%D{ready}]'\n").unwrap();
        let history = [
            "for i in 1\ndo echo $i\ndone",
            "echo caf\u{e9} \u{1f3b5} \u{4c3}",
            "echo \\",
            "npm run dev",
        ]
        .map(String::from);

        let pty = native_pty_system().openpty(size(200, 27)).unwrap();
        let mut command = login_shell(&"/bin/zsh".into(), &home);
        command.env("HOME", &home);
        command.env_remove("HISTFILE");
        set_up_zsh(&mut command, &home.join("shell"), 7, &history).unwrap();
        let mut child = pty.slave.spawn_command(command).unwrap();
        // The output ends with the shell only if nothing else holds this side.
        drop(pty.slave);
        let mut stop = child.clone_killer();
        let (finished, is_finished) = mpsc::channel::<()>();
        thread::spawn(move || {
            let limit = Duration::from_secs(20);
            if is_finished.recv_timeout(limit) == Err(mpsc::RecvTimeoutError::Timeout) {
                let _ = stop.kill();
            }
        });
        let mut reader = pty.master.try_clone_reader().unwrap();
        let mut writer = pty.master.take_writer().unwrap();
        let mut press = |keys: &str, answer: &str| {
            writer.write_all(keys.as_bytes()).unwrap();
            let shown = read_until(&mut reader, answer);
            assert!(shown.contains(answer), "{answer:?} not in {shown:?}");
            shown
        };

        // Each prompt and the start of each command are marked.
        press("", "\x1b]133;A\x07");
        press("", "[ready]");
        press("\x1b[A", "npm run dev");
        let shown = press(
            "\x15fc -ln -9 >list; echo $OWN ${ZDOTDIR-none} $HISTFILE >own; echo do''ne\r",
            "\x1b]133;D;0;duration=",
        );
        assert!(shown.contains("\x1b]133;C;cmdline_url=fc -ln -9 >list; echo $OWN"));
        assert!(shown.contains("done"));
        // How it ended, and how long it took.
        let shown = press("(sleep 0.3; echo 50%; exit 7)\r", "\x1b]133;D;7;duration=");
        assert!(shown.contains("cmdline_url=(sleep 0.3; echo 50%25; exit 7)\x07"));
        // Return alone is no command.
        press("\r\rexit\r", "cmdline_url=exit");
        // It can't finish while its last output waits for a reader.
        let mut rest = Vec::new();
        let _ = reader.read_to_end(&mut rest);
        assert!(!String::from_utf8_lossy(&rest).contains("133;D"));
        child.wait().unwrap();
        drop(finished);

        let read = |file: &str| fs::read_to_string(home.join(file)).unwrap();
        // Line breaks are shown as \n.
        let expected = format!("{own}{}\n", history.join("\0").replace('\n', "\\n"));
        assert_eq!(read("list"), expected.replace('\0', "\n"));
        let shared = home.join(".zsh_history");
        assert_eq!(read("own"), format!("file none {}\n", shared.display()));
        // Only what was run here is added to the history that tabs share.
        let shared = read(".zsh_history");
        assert!(shared.starts_with(&format!("{own}fc -ln")), "{shared:?}");
        assert!(!shared.contains("npm run dev"));
        assert!(!home.join("shell/history-7").exists());
        fs::remove_dir_all(home).unwrap();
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
    fn signals_reach_the_program_and_never_the_shell() {
        // Only interactive shells give each command a group of its own.
        let script = "zsh -fic 'sleep 30 | sleep 30; echo the-end; read'; read";
        let (session, mut reader) = open(script, &home());
        let reading = thread::spawn(move || read_until(&mut reader, "the-end"));
        let start = Instant::now();
        while !reading.is_finished() && start.elapsed() < Duration::from_secs(10) {
            // Not Ctrl+C, after which a shell leaves out the rest of the line.
            session.signal(15);
            thread::sleep(Duration::from_millis(50));
        }
        assert!(start.elapsed() < Duration::from_secs(10));
        assert!(reading.join().unwrap().contains("the-end"));
        assert!(is_running(session.pid.unwrap()));
        session.end();
    }

    #[test]
    fn leaves_a_shell_at_its_prompt_alone() {
        let (session, mut reader) = open("echo ready; read", &home());
        read_until(&mut reader, "ready");
        for signal in [2, 15, 9] {
            assert!(!session.signal(signal));
        }
        assert!(is_running(session.pid.unwrap()));
        drop(reader);
        session.end();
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
            ..Default::default()
        }
    }

    #[test]
    fn keeps_only_the_latest_100_commands() {
        let saved = SavedArrangement::new(
            "a".into(),
            "A".into(),
            9,
            vec![tab(130), tab(3)],
            Vec::new(),
        );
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
        let first = state.save_arrangement("Work", 0, vec![tab(2)], Vec::new());
        state.save_arrangement("Home", 0, vec![tab(1)], Vec::new());
        let grouped = SavedTab {
            group: Some(0),
            ..tab(4)
        };
        let servers = SavedGroup {
            name: "Servers".into(),
            collapsed: true,
        };
        let again = state.save_arrangement("Work", 1, vec![tab(2), grouped], vec![servers]);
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

    #[test]
    fn keeps_only_the_screens_of_saved_tabs() {
        let folder = scratch("screens");
        for screen in ["1a", "2b", "3c", "4d", "5e", "1a.new"] {
            fs::write(folder.join(screen), "text").unwrap();
        }
        let with_screen = |screen: &str| SavedTab {
            screen: screen.into(),
            ..tab(1)
        };
        let mut state = TerminalPersistedState::default();
        state.save_arrangement("Work", 0, vec![with_screen("1a"), tab(1)], Vec::new());
        let pane = SavedPane {
            screen: "4d".into(),
            ..Default::default()
        };
        let split = SavedTab {
            split: vec![pane],
            ..with_screen("3c")
        };
        let tabs = vec![split];
        state.last_session = Some(SavedArrangement::new(
            "a".into(),
            "A".into(),
            0,
            tabs,
            Vec::new(),
        ));

        forget_screens(&folder, &state);
        let mut left: Vec<_> = fs::read_dir(&folder)
            .unwrap()
            .map(|file| file.unwrap().file_name())
            .collect();
        left.sort();
        assert_eq!(left, ["1a", "3c", "4d"]);
        forget_screens(&folder.join("missing"), &state);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn reads_a_file_from_before_there_were_groups() {
        let json = r#"{"arrangements":[{"id":"1","name":"Work","active_index":0,
            "tabs":[{"title":"","cwd":"/tmp","history":["ls"]}],"updated_at":5}]}"#;
        let state: TerminalPersistedState = serde_json::from_str(json).unwrap();
        assert_eq!(state.arrangements[0].tabs[0].group, None);
        assert!(state.arrangements[0].tabs[0].split.is_empty());
        assert_eq!(state.arrangements[0].tabs[0].screen, "");
        assert!(state.arrangements[0].groups.is_empty());
    }

    #[test]
    fn finds_what_runs_in_each_terminal() {
        let output = "\
            100     1   100 /bin/zsh -l
            200     1   200 /bin/zsh -l
            300     1   300 /bin/zsh -l
            400     1   400 /bin/zsh -l
            201   200   201 /opt/homebrew/bin/python3 -m http.server 2000
            202   201   201 /usr/bin/helper
            301   300   301 /usr/bin/yes
            302   300   301 /usr/bin/head -5
            303   300   303 node server.js
            304   300   304 /bin/zsh -l
            305   300   305 /opt/gitstatusd-darwin-arm64 -G v1
            401   400   401 bash build.sh
            900     1   900 /sbin/launchd";
        let shells = [
            (1, 100, Some(100)),
            (2, 200, Some(201)),
            (3, 300, Some(301)),
            (4, 400, Some(401)),
        ];
        let found: Vec<_> = find_running(output, &shells)
            .into_iter()
            .map(|running| (running.id, running.command))
            .collect();
        assert_eq!(
            found,
            [
                (2, "python3 -m http.server 2000".to_owned()),
                (3, "yes".to_owned()),
                (3, "node server.js".to_owned()),
                (4, "bash build.sh".to_owned()),
            ]
        );
    }

    #[test]
    fn shortens_long_commands() {
        assert_eq!(shorten("/usr/bin/yes"), "yes");
        let long = shorten(&format!("/bin/echo {}", "é".repeat(200)));
        assert_eq!(long.chars().count(), RUNNING_LIMIT + 1);
        assert!(long.ends_with('…'));
    }
}
