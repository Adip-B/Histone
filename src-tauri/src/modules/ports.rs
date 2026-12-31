//! Open network ports: who holds them, ending the owner, and its system log.
//!
//! Everything comes from tools that are part of macOS. Without administrator
//! rights, `lsof` only reports processes of the user who runs Histone.

use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use super::terminal::{current_folder, Terminals};
use crate::guard::guarded;

const LOG_EVENT: &str = "ports:log";

/// Longest command line passed on, in characters.
const COMMAND_LIMIT: usize = 1000;
/// A busy process can log thousands of lines a second, so lines are collected
/// for this long, and at most this many bytes of them, before they are sent.
const LOG_PAUSE: Duration = Duration::from_millis(100);
const LOG_BYTES: usize = 64 * 1024;

// ---------------------------------------------------------------------------
// What the frontend sees
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortEntry {
    pub port: u16,
    /// "TCP" or "UDP".
    pub protocol: String,
    /// "IPv4" or "IPv6".
    pub ip_version: String,
    /// `*` means every network this Mac is on.
    pub bind_address: String,
    /// One of the names in [`kind_of`].
    pub kind: String,
    pub pid: u32,
    pub app_name: String,
    /// The full command line, cut off if it is very long.
    pub command: String,
    /// Such as "4m" or "2h 15m".
    pub uptime: String,
    pub uptime_seconds: u64,
    /// The Histone terminal it was started in, if any.
    pub terminal_tab_id: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: u32,
    pub app_name: String,
    pub command: String,
    pub cwd: Option<String>,
}

#[derive(Clone, Serialize)]
struct LogLine {
    pid: u32,
    /// Several lines at once if they arrived together.
    line: String,
}

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct Socket {
    pid: u32,
    port: u16,
    protocol: String,
    ip_version: String,
    address: String,
}

/// Reads `lsof -F`: one field per line, named by its first letter.
fn parse_sockets(output: &str) -> Vec<Socket> {
    let mut sockets: Vec<Socket> = Vec::new();
    let (mut pid, mut ip_version, mut protocol) = (0, "", "");
    for line in output.lines() {
        let Some((field, value)) = line.split_at_checked(1) else {
            continue;
        };
        match field {
            "p" => pid = value.parse().unwrap_or(0),
            "t" => ip_version = value,
            "P" => protocol = value,
            "n" => {
                let Some((address, port)) = parse_address(value) else {
                    continue;
                };
                add_socket(
                    &mut sockets,
                    Socket {
                        pid,
                        port,
                        protocol: protocol.into(),
                        ip_version: ip_version.into(),
                        address: address.into(),
                    },
                );
            }
            _ => {}
        }
    }
    sockets
}

/// `None` for sockets that wait for nobody: those without a port, and those
/// that are one end of a connection.
fn parse_address(name: &str) -> Option<(&str, u16)> {
    if name.contains("->") {
        return None;
    }
    let (address, port) = name.rsplit_once(':')?;
    let address = address.trim_start_matches('[').trim_end_matches(']');
    Some((address, port.parse().ok()?))
}

/// Programs often open a port once for IPv4 and once for IPv6. Those count as
/// one, shown with the address that lets in the most.
fn add_socket(sockets: &mut Vec<Socket>, new: Socket) {
    let openness = |socket: &Socket| (socket.address == "*", socket.ip_version == "IPv4");
    let known = sockets.iter_mut().find(|known| {
        (known.pid, known.port, &known.protocol) == (new.pid, new.port, &new.protocol)
    });
    match known {
        Some(known) if openness(&new) > openness(known) => *known = new,
        Some(_) => {}
        None => sockets.push(new),
    }
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

#[derive(Debug, PartialEq)]
struct Process {
    parent: u32,
    uptime_seconds: u64,
    /// Where the program is, or its bare name.
    path: String,
}

/// Reads `ps -o pid=,ppid=,etime=,comm=`. The path comes last because it can
/// contain spaces.
fn parse_processes(output: &str) -> HashMap<u32, Process> {
    output
        .lines()
        .filter_map(|line| {
            let (pid, rest) = split_word(line)?;
            let (parent, rest) = split_word(rest)?;
            let (uptime, path) = split_word(rest)?;
            let process = Process {
                parent: parent.parse().ok()?,
                uptime_seconds: parse_uptime(uptime)?,
                path: path.into(),
            };
            Some((pid.parse().ok()?, process))
        })
        .collect()
}

/// Reads `ps -o pid=,args=`.
fn parse_commands(output: &str) -> HashMap<u32, String> {
    output
        .lines()
        .filter_map(|line| {
            let (pid, command) = split_word(line)?;
            Some((pid.parse().ok()?, shorten(command)))
        })
        .collect()
}

pub fn split_word(text: &str) -> Option<(&str, &str)> {
    let (word, rest) = text.trim_start().split_once(char::is_whitespace)?;
    Some((word, rest.trim()))
}

fn shorten(command: &str) -> String {
    match command.char_indices().nth(COMMAND_LIMIT) {
        Some((end, _)) => format!("{}…", &command[..end]),
        None => command.into(),
    }
}

/// Reads `[[dd-]hh:]mm:ss`.
fn parse_uptime(etime: &str) -> Option<u64> {
    let (days, time) = match etime.split_once('-') {
        Some((days, time)) => (days.parse::<u64>().ok()?, time),
        None => (0, etime),
    };
    let mut seconds = 0;
    for part in time.split(':') {
        seconds = seconds * 60 + part.parse::<u64>().ok()?;
    }
    Some(days * 24 * 60 * 60 + seconds)
}

/// The two largest units, such as "3d 4h".
pub fn describe_uptime(seconds: u64) -> String {
    let (minutes, hours, days) = (seconds / 60, seconds / 3600, seconds / 86400);
    let (first, second) = match (days, hours, minutes) {
        (0, 0, 0) => return format!("{seconds}s"),
        (0, 0, _) => return format!("{minutes}m"),
        (0, _, _) => (format!("{hours}h"), (minutes % 60, 'm')),
        _ => (format!("{days}d"), (hours % 24, 'h')),
    };
    match second {
        (0, _) => first,
        (count, unit) => format!("{first} {count}{unit}"),
    }
}

/// The app a program belongs to, or the program's own name. Helpers sit inside
/// their app, so the outermost `.app` is the one the user knows.
fn app_name(path: &str) -> String {
    let mut parts = path.split('/');
    let app = parts.find_map(|part| part.strip_suffix(".app"));
    let name = app.unwrap_or_else(|| path.rsplit('/').next().unwrap_or(path));
    // Login shells start with a dash.
    name.trim_start_matches('-').into()
}

/// A best guess from the program first and the port second.
fn kind_of(port: u16, protocol: &str, path: &str) -> &'static str {
    const SYSTEM: [&str; 4] = ["/System/", "/usr/libexec/", "/usr/sbin/", "/sbin/"];
    const DATABASES: [&str; 6] = [
        "postgres",
        "mysqld",
        "mariadbd",
        "redis-server",
        "valkey-server",
        "mongod",
    ];
    const DEV: [&str; 13] = [
        "node",
        "bun",
        "deno",
        "vite",
        "next",
        "next-server",
        "python",
        "cargo",
        "ruby",
        "php",
        "java",
        "uvicorn",
        "gunicorn",
    ];

    let program = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    // "python3.15" is "python", and "node (vite)" is "node".
    let family = program
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_end_matches(|letter: char| letter.is_ascii_digit() || letter == '.');
    let tcp = protocol == "TCP";

    // Including tunnels, which `ssh` itself listens for.
    if program.starts_with("ssh") || (tcp && port == 22) {
        return "SSH";
    }
    match port {
        80 if tcp => return "HTTP",
        443 => return "HTTPS",
        // Bonjour, which finds printers and other devices nearby.
        5353 => return "System",
        _ => {}
    }
    if DATABASES.contains(&program.as_str()) {
        return "Database";
    }
    if DEV.contains(&family) || path.contains("/target/debug/") || path.contains("/target/release/")
    {
        return "Dev Server";
    }
    if SYSTEM.iter().any(|folder| path.starts_with(folder)) {
        return "System";
    }
    match port {
        3306 | 5432 | 6379 | 27017 if tcp => "Database",
        3000 | 3001 | 4200 | 4321 | 5173 | 5174 | 8000 | 8080 | 8888 if tcp => "Dev Server",
        _ => "Service",
    }
}

/// The terminal among whose descendants `pid` is.
fn terminal_of(
    mut pid: u32,
    processes: &HashMap<u32, Process>,
    shells: &HashMap<u32, u32>,
) -> Option<u32> {
    // The limit only matters if a process ID is reused while `ps` runs, which
    // could make a circle.
    for _ in 0..64 {
        if let Some(terminal) = shells.get(&pid) {
            return Some(*terminal);
        }
        pid = processes.get(&pid)?.parent;
    }
    None
}

/// Runs one of macOS's own tools. Its exit code is no help: `lsof` also reports
/// a failure when there is simply nothing to list.
pub fn output_of(program: &str, args: &[&str]) -> Result<String, String> {
    let output = Command::new(program)
        .args(args)
        // Otherwise accented letters are spelled out as codes.
        .env("LC_ALL", "en_US.UTF-8")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .map_err(|error| format!("{program} could not start: {error}"))?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// `shells` maps the process ID of each terminal's shell to that terminal.
fn find_ports(shells: &HashMap<u32, u32>) -> Result<Vec<PortEntry>, String> {
    let sockets = parse_sockets(&output_of(
        "/usr/sbin/lsof",
        &["-nP", "-iTCP", "-sTCP:LISTEN", "-iUDP", "-FpPtn"],
    )?);
    if sockets.is_empty() {
        return Ok(Vec::new());
    }
    let processes = parse_processes(&output_of(
        "/bin/ps",
        &["-axww", "-o", "pid=,ppid=,etime=,comm="],
    )?);
    let pids: Vec<_> = sockets
        .iter()
        .map(|socket| socket.pid.to_string())
        .collect();
    let commands = parse_commands(&output_of(
        "/bin/ps",
        &["-ww", "-o", "pid=,args=", "-p", &pids.join(",")],
    )?);

    let mut ports: Vec<_> = sockets
        .into_iter()
        .filter_map(|socket| {
            // Gone if it ended since `lsof` ran.
            let process = processes.get(&socket.pid)?;
            Some(PortEntry {
                kind: kind_of(socket.port, &socket.protocol, &process.path).into(),
                app_name: app_name(&process.path),
                command: commands.get(&socket.pid).cloned().unwrap_or_default(),
                uptime: describe_uptime(process.uptime_seconds),
                uptime_seconds: process.uptime_seconds,
                terminal_tab_id: terminal_of(socket.pid, &processes, shells),
                port: socket.port,
                protocol: socket.protocol,
                ip_version: socket.ip_version,
                bind_address: socket.address,
                pid: socket.pid,
            })
        })
        .collect();
    // What the user started comes before what macOS runs.
    ports.sort_by(|a, b| {
        let key = |entry: &PortEntry| (entry.kind == "System", entry.port, entry.pid);
        key(a)
            .cmp(&key(b))
            .then_with(|| a.protocol.cmp(&b.protocol))
    });
    Ok(ports)
}

fn describe_process(pid: u32) -> Result<ProcessInfo, String> {
    let id = pid.to_string();
    let path = output_of("/bin/ps", &["-ww", "-o", "comm=", "-p", &id])?;
    let command = output_of("/bin/ps", &["-ww", "-o", "args=", "-p", &id])?;
    if path.trim().is_empty() {
        return Err("This process has ended".into());
    }
    Ok(ProcessInfo {
        pid,
        app_name: app_name(path.trim()),
        command: shorten(command.trim()),
        cwd: current_folder(pid),
    })
}

// ---------------------------------------------------------------------------
// Ending a process
// ---------------------------------------------------------------------------

/// SIGTERM lets a program clean up and save first, SIGKILL doesn't.
pub fn end_process(pid: u32, force: bool) -> Result<(), String> {
    // To `kill`, 0 means Histone and everything it started.
    if pid <= 1 {
        return Err(format!("Process {pid} can't be stopped"));
    }
    let output = Command::new("/bin/kill")
        .args([if force { "-KILL" } else { "-TERM" }, &pid.to_string()])
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("kill could not start: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    explain_failure(&String::from_utf8_lossy(&output.stderr))
}

fn explain_failure(message: &str) -> Result<(), String> {
    if message.contains("No such process") {
        // Already gone is what the user wanted.
        Ok(())
    } else if message.contains("not permitted") {
        Err("Permission denied: this process belongs to macOS or to another user".into())
    } else {
        Err(format!("Could not stop it: {}", message.trim()))
    }
}

// ---------------------------------------------------------------------------
// Log
// ---------------------------------------------------------------------------

/// The one process log that is being followed.
#[derive(Default)]
pub struct Ports {
    log: Mutex<Option<Child>>,
}

impl Ports {
    fn lock(&self) -> MutexGuard<'_, Option<Child>> {
        self.log.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Stops following. Called when the log is closed, when the page reloads and
    /// when the app quits.
    pub fn shutdown(&self) {
        stop(&mut self.lock());
    }
}

fn stop(log: &mut Option<Child>) {
    if let Some(mut child) = log.take() {
        // Closes the guard's input first, which ends the helper.
        let _ = child.wait();
    }
}

/// Starts `log stream` for one process. Its errors arrive as lines, too.
fn follow_log(pid: u32) -> io::Result<(Child, impl Read)> {
    let (output, input) = io::pipe()?;
    let mut log = Command::new("/usr/bin/log");
    log.args(["stream", "--style", "compact", "--predicate"])
        .arg(format!("processID == {pid}"));
    let child = guarded(&log)
        .stdin(Stdio::piped())
        .stdout(input.try_clone()?)
        .stderr(input)
        .spawn()?;
    Ok((child, output))
}

/// Hands lines to `send` until the log is closed.
fn pass_on(output: impl Read, mut send: impl FnMut(String)) {
    let mut reader = BufReader::with_capacity(LOG_BYTES, output);
    loop {
        let mut bytes = Vec::new();
        match reader.read_until(b'\n', &mut bytes) {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        while bytes.len() < LOG_BYTES && reader.buffer().contains(&b'\n') {
            if reader.read_until(b'\n', &mut bytes).is_err() {
                return;
            }
        }
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<_> = text.lines().filter(|line| !is_heading(line)).collect();
        if !lines.is_empty() {
            send(lines.join("\n"));
        }
        thread::sleep(LOG_PAUSE);
    }
}

/// What `log` prints about itself before the first line.
fn is_heading(line: &str) -> bool {
    line.starts_with("Filtering the log data using") || line.starts_with("Timestamp  ")
}

// ---------------------------------------------------------------------------
// Commands. All wait for other processes, so they stay off the main thread.
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub fn ports_list(terminals: State<'_, Terminals>) -> Result<Vec<PortEntry>, String> {
    find_ports(&terminals.shells())
}

#[tauri::command(async)]
pub fn ports_kill(pid: u32, force: bool) -> Result<(), String> {
    end_process(pid, force)
}

#[tauri::command(async)]
pub fn ports_stream_logs(
    app: AppHandle,
    ports: State<'_, Ports>,
    pid: u32,
) -> Result<ProcessInfo, String> {
    let mut log = ports.lock();
    stop(&mut log);
    let info = describe_process(pid)?;
    let (child, output) =
        follow_log(pid).map_err(|error| format!("The log could not be opened: {error}"))?;
    *log = Some(child);
    thread::spawn(move || {
        pass_on(output, |line| {
            let _ = app.emit(LOG_EVENT, LogLine { pid, line });
        });
    });
    Ok(info)
}

#[tauri::command(async)]
pub fn ports_stop_logs(ports: State<'_, Ports>) {
    ports.shutdown();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::os::unix::process::ExitStatusExt;

    #[test]
    fn reads_listening_sockets_only() {
        let sockets = parse_sockets(
            "p736\nf11\ntIPv4\nPTCP\nn*:61765\nf12\ntIPv6\nPTCP\nn*:61765\n\
             p1020\nf57\ntIPv6\nPUDP\nn[2401::1]:61986->[2404::200a]:443\nf60\ntIPv4\nPUDP\nn*:*\n\
             f61\ntIPv6\nPUDP\nn[::1]:5353\n",
        );
        let found: Vec<_> = sockets
            .iter()
            .map(|s| (s.pid, s.port, &*s.protocol, &*s.ip_version, &*s.address))
            .collect();
        assert_eq!(
            found,
            [
                (736, 61765, "TCP", "IPv4", "*"),
                (1020, 5353, "UDP", "IPv6", "::1"),
            ]
        );
    }

    #[test]
    fn merges_to_the_most_open_address() {
        let sockets = parse_sockets(
            "p5\nf1\ntIPv4\nPTCP\nn127.0.0.1:3000\nf2\ntIPv6\nPTCP\nn*:3000\n\
             f3\ntIPv4\nPUDP\nn*:3000\n",
        );
        assert_eq!(sockets.len(), 2);
        assert_eq!(sockets[0].address, "*");
        assert_eq!(sockets[0].ip_version, "IPv6");
    }

    #[test]
    fn reads_processes_whose_path_has_spaces() {
        let processes = parse_processes(
            " 1020   675 07-19:35:23 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome\n\
             \x20 77 1 00:09 node\n",
        );
        assert_eq!(processes[&1020].parent, 675);
        assert_eq!(processes[&77].uptime_seconds, 9);
        assert!(processes[&1020].path.ends_with("MacOS/Google Chrome"));
    }

    #[test]
    fn uptime() {
        for (etime, seconds, text) in [
            ("00:09", 9, "9s"),
            ("18:04", 1084, "18m"),
            ("01:00:30", 3630, "1h"),
            ("03:40:00", 13200, "3h 40m"),
            ("03-04:05:06", 273906, "3d 4h"),
        ] {
            assert_eq!(parse_uptime(etime), Some(seconds));
            assert_eq!(describe_uptime(seconds), text);
        }
        assert_eq!(parse_uptime("soon"), None);
    }

    #[test]
    fn names_the_app_a_helper_belongs_to() {
        for (path, name) in [
            (
                "/Applications/Google Chrome.app/Contents/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper",
                "Google Chrome",
            ),
            ("/opt/homebrew/bin/node", "node"),
            ("-zsh", "zsh"),
        ] {
            assert_eq!(app_name(path), name);
        }
    }

    #[test]
    fn kinds() {
        for (port, protocol, path, kind) in [
            (4999, "TCP", "node", "Dev Server"),
            (
                2000,
                "TCP",
                "/opt/x/Python.app/Contents/MacOS/Python",
                "Dev Server",
            ),
            (9000, "TCP", "/opt/homebrew/bin/python3.15", "Dev Server"),
            (9000, "TCP", "/Users/me/app/target/debug/app", "Dev Server"),
            (5173, "TCP", "/Users/me/server", "Dev Server"),
            (80, "TCP", "/usr/sbin/httpd", "HTTP"),
            (443, "TCP", "/opt/homebrew/bin/nginx", "HTTPS"),
            (5433, "TCP", "/opt/homebrew/bin/postgres", "Database"),
            (6379, "TCP", "/Users/me/server", "Database"),
            (22, "TCP", "/usr/sbin/sshd", "SSH"),
            (5432, "TCP", "/usr/bin/ssh", "SSH"),
            (9000, "TCP", "/usr/bin/nc", "Service"),
            (5353, "UDP", "/Applications/Google Chrome.app/x", "System"),
            // AirPlay takes a port that many web servers want.
            (
                5000,
                "TCP",
                "/System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter",
                "System",
            ),
            (61830, "TCP", "/Users/me/claude", "Service"),
        ] {
            assert_eq!(kind_of(port, protocol, path), kind, "{path} on {port}");
        }
    }

    #[test]
    fn finds_the_terminal_of_a_descendant() {
        let processes = parse_processes("10 1 00:01 zsh\n11 10 00:01 npm\n12 11 00:01 node\n");
        let shells = HashMap::from([(10, 7)]);
        assert_eq!(terminal_of(12, &processes, &shells), Some(7));
        assert_eq!(terminal_of(1, &processes, &shells), None);
    }

    #[test]
    fn cuts_long_commands_between_characters() {
        let long = "é".repeat(COMMAND_LIMIT + 5);
        assert_eq!(shorten(&long).chars().count(), COMMAND_LIMIT + 1);
        assert_eq!(shorten("node server.js"), "node server.js");
    }

    #[test]
    fn finds_a_real_port_in_a_real_terminal() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let pid = std::process::id();
        let ports = find_ports(&HashMap::from([(pid, 3)])).unwrap();
        let entry = ports
            .iter()
            .find(|entry| entry.port == port && entry.pid == pid)
            .expect("the port should be listed");
        assert_eq!(entry.protocol, "TCP");
        assert_eq!(entry.ip_version, "IPv4");
        assert_eq!(entry.bind_address, "127.0.0.1");
        assert_eq!(entry.terminal_tab_id, Some(3));
        assert!(entry.command.contains("histone"));
    }

    #[test]
    fn ends_a_process_softly_or_by_force() {
        for (force, signal) in [(false, 15), (true, 9)] {
            let mut child = Command::new("/bin/sleep").arg("1000").spawn().unwrap();
            end_process(child.id(), force).unwrap();
            assert_eq!(child.wait().unwrap().signal(), Some(signal));
            // Now that it is gone, there is nothing left to complain about.
            assert_eq!(end_process(child.id(), force), Ok(()));
        }
        assert!(end_process(0, false).is_err());
    }

    #[test]
    fn explains_missing_permission() {
        let error = explain_failure("kill: 88: Operation not permitted\n").unwrap_err();
        assert!(error.starts_with("Permission denied"));
    }

    #[test]
    fn collects_lines_and_drops_the_heading() {
        let output = "Filtering the log data using \"x\"\nTimestamp               Ty Process\n\
                      one\ntwo\n";
        let mut sent = Vec::new();
        pass_on(output.as_bytes(), |line| sent.push(line));
        // The first read may already contain everything.
        assert_eq!(sent.join("\n"), "one\ntwo");
    }

    #[test]
    fn log_helper_stops_when_asked() {
        let (child, output) = follow_log(std::process::id()).unwrap();
        let mut log = Some(child);
        stop(&mut log);
        // Ends only once nobody can write to it any more.
        pass_on(output, |_| {});
        assert!(log.is_none());
    }
}
