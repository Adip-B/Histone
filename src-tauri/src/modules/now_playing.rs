//! System-wide Now Playing.
//!
//! macOS 15.4 and later refuse MediaRemote to third-party apps, so a helper
//! process reads it for us. Everything that knows which helper that is sits
//! behind [`MediaBridge`]; to bundle `mediaremote-adapter.pl` instead, add a
//! second implementation and return it from [`find_bridge`].
//!
//! macOS only reports the app that played last. [`Sessions`] remembers the
//! others, and a second thread asks about them every now and then, so that one
//! that is paused in the background doesn't seem to play forever. Each question
//! starts a program, so only those are asked whose answer matters right now.

use std::collections::HashMap;
use std::env;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Deserializer, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use super::ports::output_of;
use crate::guard::guarded;

const UPDATE_EVENT: &str = "now-playing:update";
const STATUS_EVENT: &str = "now-playing:status";

/// How often to look for the helper while it isn't installed.
const INSTALL_POLL: Duration = Duration::from_secs(3);
/// Pause before restarting a helper that stopped; doubles up to the maximum.
const RETRY_MIN: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(30);

/// How often to ask about apps that macOS doesn't report by itself.
const BACKGROUND_POLL: Duration = Duration::from_secs(2);
/// How long a paused app stays listed after its last change.
const STALE_MS: u64 = 15 * 60 * 1000;
/// How long a paused app's artwork stays in memory.
const ARTWORK_MS: u64 = 2 * 60 * 1000;
/// Players often stop for a moment between two tracks. An app that is back
/// within this time counts as having played all along.
const GAP_MS: u64 = 3000;
/// How long a script's effect takes to show.
const SCRIPT_DELAY: Duration = Duration::from_millis(300);

/// Stands in for apps without a bundle identifier.
const UNKNOWN_APP: &str = "unknown";
/// Apps to ask about once at launch. macOS only announces an app when something
/// changes, so those that were already playing or paused would be missing.
const COMMON_APPS: [&str; 15] = [
    "com.apple.Music",
    "com.apple.podcasts",
    "com.apple.TV",
    "com.apple.QuickTimePlayerX",
    "com.apple.Safari",
    "com.spotify.client",
    "com.google.Chrome",
    "org.mozilla.firefox",
    "company.thebrowser.Browser",
    "com.brave.Browser",
    "com.microsoft.edgemac",
    "com.tidal.desktop",
    "org.videolan.vlc",
    "com.colliderli.iina",
    "com.hnc.Discord",
];
/// Apps that can be told what to do by script, even in the background.
const SCRIPTABLE_APPS: [&str; 2] = ["com.apple.Music", "com.spotify.client"];

// ---------------------------------------------------------------------------
// What the frontend sees
// ---------------------------------------------------------------------------

/// What one app is playing. Without a title, it isn't.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NowPlayingState {
    #[serde(deserialize_with = "null_as_default")]
    pub playing: bool,
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    /// Seconds. Missing for live streams and some web players.
    pub duration: Option<f64>,
    /// Seconds, as measured at `timestamp` and not updated since.
    pub elapsed_time: Option<f64>,
    pub playback_rate: Option<f64>,
    /// Base64. Too large to go into every update, not least because WebKit keeps
    /// the text of recent events; the page asks for it with [`get_artwork`].
    #[serde(skip_serializing)]
    pub artwork_data: Option<Arc<str>>,
    #[serde(skip_serializing)]
    pub artwork_mime_type: Option<String>,
    pub bundle_identifier: Option<String>,
    /// ISO 8601, cut off to whole seconds.
    pub timestamp: Option<String>,
    #[serde(skip_serializing)]
    process_identifier: Option<u32>,

    // The rest is filled in here, not by the helper.
    /// Differs from picture to picture. Stays when `artwork_data` is let go.
    #[serde(skip_deserializing)]
    pub artwork_id: Option<String>,
    /// When it began to play, in Unix milliseconds. `None` while paused.
    #[serde(skip_deserializing)]
    pub started_playing_at: Option<u64>,
    /// When it last changed, in Unix milliseconds.
    #[serde(skip_deserializing)]
    pub last_updated_at: u64,
    /// Whether Histone's buttons can reach it.
    #[serde(skip_deserializing)]
    pub can_control: bool,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Artwork {
    id: String,
    /// Base64.
    data: Arc<str>,
    mime_type: Option<String>,
}

/// Every app that plays or recently did.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct NowPlayingSnapshot {
    /// The main player: the app that has been playing the longest.
    pub primary: Option<NowPlayingState>,
    /// The others, in the same order: playing first, then paused.
    pub secondary: Vec<NowPlayingState>,
}

/// Whether the helper works, and why not.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatus {
    pub available: bool,
    /// False when the helper has to be installed first.
    pub installed: bool,
    pub reason: Option<String>,
}

/// How much of this the page shows at the moment.
#[derive(Clone, Copy, Debug, Default, PartialEq, PartialOrd, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Watch {
    #[default]
    None,
    /// The main player only.
    Main,
    All,
}

impl BridgeStatus {
    fn ready() -> Self {
        Self {
            available: true,
            installed: true,
            reason: None,
        }
    }

    fn missing() -> Self {
        Self {
            available: false,
            installed: false,
            reason: Some("media-control is not installed".into()),
        }
    }

    fn stopped(reason: String) -> Self {
        Self {
            available: false,
            installed: true,
            reason: Some(reason),
        }
    }
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum MediaAction {
    TogglePlayPause,
    Next,
    Previous,
}

impl MediaAction {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "toggle-play-pause" => Some(Self::TogglePlayPause),
            "next" => Some(Self::Next),
            "previous" => Some(Self::Previous),
            _ => None,
        }
    }
}

/// A helper program that can use MediaRemote.
trait MediaBridge {
    /// Prints one `{"type":"data","payload":{…}}` line per change until killed,
    /// each with the full state. Must run as a single process, because
    /// quitting kills only that one.
    fn stream(&self) -> Command;
    /// Prints a list with the state of one app, whether or not it is the one
    /// that played last. The list is empty if the app has nothing to play.
    fn get(&self, app: &str, artwork: bool) -> Command;
    /// This and `seek` reach the app that played last.
    fn send(&self, action: MediaAction) -> Command;
    fn seek(&self, position: Duration) -> Command;
}

/// The `media-control` command line tool from Homebrew.
struct MediaControl {
    program: PathBuf,
}

impl MediaControl {
    fn find() -> Option<Self> {
        // Apps opened from the Finder don't get Homebrew's folders in PATH.
        let homebrew = ["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from);
        let path = env::var_os("PATH").unwrap_or_default();
        homebrew
            .into_iter()
            .chain(env::split_paths(&path))
            .map(|folder| folder.join("media-control"))
            .find(|program| is_executable(program))
            .map(|program| Self { program })
    }

    fn command<const N: usize>(&self, args: [&str; N]) -> Command {
        let mut command = Command::new(&self.program);
        command.args(args);
        command
    }
}

impl MediaBridge for MediaControl {
    fn stream(&self) -> Command {
        self.command(["stream", "--no-diff"])
    }

    fn get(&self, app: &str, artwork: bool) -> Command {
        let mut command = self.command(["get", &format!("--bundle-id={app}")]);
        if !artwork {
            command.arg("--no-artwork");
        }
        command
    }

    fn send(&self, action: MediaAction) -> Command {
        self.command([match action {
            MediaAction::TogglePlayPause => "toggle-play-pause",
            MediaAction::Next => "next-track",
            MediaAction::Previous => "previous-track",
        }])
    }

    fn seek(&self, position: Duration) -> Command {
        // Not in seconds: media-control strips leading zeros and then rejects
        // what is left of "0.5".
        self.command(["seek", "--micros", &position.as_micros().to_string()])
    }
}

fn find_bridge() -> Option<impl MediaBridge> {
    MediaControl::find()
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

/// Has macOS pass an instruction on to one app. The first time, it asks the
/// user whether Histone may do that.
fn tell(app: &str, instruction: &str) -> Command {
    let mut command = Command::new("/usr/bin/osascript");
    // Without the check, a player that has just quit would open again.
    command.arg("-e").arg(format!(
        "if application id \"{app}\" is running then tell application id \"{app}\" to {instruction}"
    ));
    command
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

#[derive(Default)]
struct Sessions {
    /// By bundle identifier.
    apps: HashMap<String, NowPlayingState>,
    /// The app that macOS reports and sends media keys to.
    active: Option<String>,
    /// For apps that stopped playing: since when they had played, and when
    /// they stopped.
    gaps: HashMap<String, (u64, u64)>,
}

impl Sessions {
    /// Takes in what macOS reports about the app that played last.
    fn receive(&mut self, now: NowPlayingState, at: u64) {
        let reported = now.bundle_identifier.clone();
        let has_title = now.title.as_ref().is_some_and(|title| !title.is_empty());
        if has_title {
            let app = reported.unwrap_or_else(|| UNKNOWN_APP.into());
            self.active = Some(app.clone());
            self.put(app, now, at);
        } else if let Some(app) = reported.or_else(|| self.active.take()) {
            // An empty report without a name is about the app before it.
            self.remove(&app, at);
        }
    }

    /// Adds an app that was there before Histone.
    fn discover(&mut self, app: &str, now: NowPlayingState, at: u64) {
        if !self.apps.contains_key(app) {
            self.put(app.into(), now, at);
        }
    }

    /// Takes in an answer about an app in the background. Returns whether
    /// anything is different.
    fn refresh(&mut self, app: &str, now: Option<NowPlayingState>, at: u64) -> bool {
        // The user may have dismissed it, or macOS reports it again by itself.
        let Some(known) = self.apps.get(app).filter(|_| !self.is_active(app)) else {
            return false;
        };
        let Some(mut now) = now else {
            self.remove(app, at);
            return true;
        };
        if now.artwork_data.is_none() && now.is_same_track(known) {
            now.artwork_data = known.artwork_data.clone();
            now.artwork_mime_type = known.artwork_mime_type.clone();
            now.artwork_id = known.artwork_id.clone();
        }
        now.bundle_identifier = known.bundle_identifier.clone();
        now.started_playing_at = known.started_playing_at;
        now.last_updated_at = known.last_updated_at;
        now.can_control = known.can_control;
        if now == *known {
            return false;
        }
        self.put(app.into(), now, at);
        true
    }

    fn put(&mut self, app: String, mut now: NowPlayingState, at: u64) {
        let started = self.apps.get(&app).and_then(|old| old.started_playing_at);
        now.started_playing_at = if now.playing {
            let resumed = self
                .gaps
                .remove(&app)
                .filter(|(_, stopped)| at < stopped + GAP_MS);
            started.or(resumed.map(|(started, _)| started)).or(Some(at))
        } else {
            self.remember_gap(&app, at);
            None
        };
        now.last_updated_at = at;
        now.bundle_identifier = Some(app.clone());
        self.apps.insert(app, now);
    }

    fn remove(&mut self, app: &str, at: u64) {
        self.remember_gap(app, at);
        self.apps.remove(app);
    }

    fn remember_gap(&mut self, app: &str, at: u64) {
        if let Some(started) = self.apps.get(app).and_then(|old| old.started_playing_at) {
            self.gaps.insert(app.into(), (started, at));
        }
    }

    /// Drops apps that have been paused for long. Not the one that macOS still
    /// reports, because the play key would start that one.
    fn prune(&mut self, at: u64) -> bool {
        let before = self.apps.len();
        let active = self.active.as_deref();
        self.apps.retain(|app, now| {
            now.playing || active == Some(app) || at < now.last_updated_at + STALE_MS
        });
        self.gaps.retain(|_, (_, stopped)| at < *stopped + GAP_MS);
        self.apps.len() != before
    }

    /// Lets go of the artwork of apps that have been paused for a while. The page
    /// keeps what it shows, and `get_artwork` can fetch it again.
    fn drop_artwork(&mut self, at: u64) {
        for now in self.apps.values_mut() {
            if !now.playing && at >= now.last_updated_at + ARTWORK_MS {
                now.artwork_data = None;
            }
        }
    }

    fn is_active(&self, app: &str) -> bool {
        self.active.as_deref() == Some(app)
    }

    /// The apps in the background that have to be asked. One that plays can stop
    /// without macOS saying so. A paused one only matters if it can be seen, as
    /// macOS does say when it starts to play.
    fn to_ask(&self, watch: Watch) -> Vec<String> {
        let shown = match watch {
            Watch::None => 0,
            Watch::Main => 1,
            Watch::All => usize::MAX,
        };
        self.in_order()
            .into_iter()
            .enumerate()
            .filter(|(place, (app, now))| !self.is_active(app) && (now.playing || *place < shown))
            .map(|(_, (app, _))| app.clone())
            .collect()
    }

    /// When there is something for `prune` or `drop_artwork` to do.
    fn next_cleanup(&self) -> Option<u64> {
        let paused = self.apps.iter().filter(|(_, now)| !now.playing);
        paused
            .flat_map(|(app, now)| {
                let artwork = now.artwork_data.is_some().then_some(ARTWORK_MS);
                let listing = (!self.is_active(app)).then_some(STALE_MS);
                [artwork, listing]
                    .into_iter()
                    .flatten()
                    .map(|time| now.last_updated_at + time)
            })
            .min()
    }

    /// Playing apps come first, the one that started first at the very top.
    /// Paused ones follow, the latest change first.
    fn in_order(&self) -> Vec<(&String, &NowPlayingState)> {
        let mut apps: Vec<_> = self.apps.iter().collect();
        apps.sort_by_key(|(app, now)| {
            let order = match now.started_playing_at {
                Some(started) => started,
                None => u64::MAX - now.last_updated_at,
            };
            (!now.playing, order, app.as_str())
        });
        apps
    }

    fn snapshot(&self) -> NowPlayingSnapshot {
        let mut apps = self
            .in_order()
            .into_iter()
            .map(|(app, now)| NowPlayingState {
                can_control: self.is_active(app) || SCRIPTABLE_APPS.contains(&app.as_str()),
                ..now.clone()
            });
        NowPlayingSnapshot {
            primary: apps.next(),
            secondary: apps.collect(),
        }
    }
}

impl NowPlayingState {
    fn is_same_track(&self, other: &Self) -> bool {
        (&self.title, &self.artist, &self.album) == (&other.title, &other.artist, &other.album)
    }

    fn artwork(&self) -> Option<Artwork> {
        Some(Artwork {
            id: self.artwork_id.clone()?,
            data: self.artwork_data.clone()?,
            mime_type: self.artwork_mime_type.clone(),
        })
    }
}

fn artwork_id(data: &str) -> String {
    let mut hasher = DefaultHasher::new();
    data.hash(&mut hasher);
    format!("{:016x}", hasher.finish())
}

fn unix_ms() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.unwrap_or_default().as_millis() as u64
}

// ---------------------------------------------------------------------------
// Managed state
// ---------------------------------------------------------------------------

pub struct NowPlaying {
    inner: Mutex<Inner>,
    /// Held while a snapshot is made and sent, so that an older one can't
    /// arrive after a newer one.
    sending: Mutex<()>,
    /// Wakes the thread that looks after the apps in the background.
    changed: Condvar,
}

struct Inner {
    sessions: Sessions,
    status: BridgeStatus,
    child: Option<Child>,
    quitting: bool,
    watch: Watch,
    /// More can be seen than a moment ago, so what is known may be old.
    is_outdated: bool,
}

impl NowPlaying {
    pub fn new() -> Self {
        let inner = Inner {
            sessions: Sessions::default(),
            status: match find_bridge() {
                Some(_) => BridgeStatus::ready(),
                None => BridgeStatus::missing(),
            },
            child: None,
            quitting: false,
            watch: Watch::None,
            is_outdated: false,
        };
        Self {
            inner: Mutex::new(inner),
            sending: Mutex::new(()),
            changed: Condvar::new(),
        }
    }

    /// Tells it how much can be seen from now on.
    pub fn watch(&self, watch: Watch) {
        let mut inner = self.lock();
        inner.is_outdated |= watch > inner.watch;
        inner.watch = watch;
        self.changed.notify_one();
    }

    /// Waits until the apps in the background have to be checked again. Without
    /// any, that is only when something changes.
    fn wait(&self) {
        let poll_at = Instant::now() + BACKGROUND_POLL;
        let mut inner = self.lock();
        while !std::mem::take(&mut inner.is_outdated) {
            let has_questions = !inner.sessions.to_ask(inner.watch).is_empty();
            let poll = has_questions.then(|| poll_at.saturating_duration_since(Instant::now()));
            let cleanup = inner.sessions.next_cleanup();
            let cleanup = cleanup.map(|at| Duration::from_millis(at.saturating_sub(unix_ms())));
            inner = match poll.into_iter().chain(cleanup).min() {
                Some(Duration::ZERO) => return,
                Some(left) => {
                    let result = self.changed.wait_timeout(inner, left);
                    result.unwrap_or_else(PoisonError::into_inner).0
                }
                None => {
                    let result = self.changed.wait(inner);
                    result.unwrap_or_else(PoisonError::into_inner)
                }
            };
        }
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Starts the helper, unless the app is already quitting.
    fn spawn(&self, helper: &Command) -> std::io::Result<Option<ChildStdout>> {
        // The lock is held across the spawn, so `shutdown` can't slip in
        // between and miss the new process.
        let mut inner = self.lock();
        if inner.quitting {
            return Ok(None);
        }
        let mut child = guarded(helper)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let output = child.stdout.take();
        inner.child = Some(child);
        Ok(output)
    }

    /// Stops the helper for good. Called when the app quits.
    pub fn shutdown(&self) {
        let mut inner = self.lock();
        inner.quitting = true;
        if let Some(mut child) = inner.child.take() {
            // Closes the guard's input first, which ends the helper.
            let _ = child.wait();
        }
    }
}

/// Follows the helper in the background for as long as the app runs.
pub fn start(app: &AppHandle) {
    let background = app.clone();
    // The app that macOS reports first played last, so the others count as
    // having started before it.
    let launched = unix_ms();
    thread::spawn(move || {
        find_common_apps(&background, launched);
        loop {
            background.state::<NowPlaying>().wait();
            check_background(&background);
        }
    });

    let app = app.clone();
    thread::spawn(move || {
        let mut retry = RETRY_MIN;
        loop {
            let Some(bridge) = find_bridge() else {
                publish_status(&app, BridgeStatus::missing());
                thread::sleep(INSTALL_POLL);
                continue;
            };

            let started = Instant::now();
            let Some(reason) = follow(&app, bridge.stream()) else {
                return;
            };
            publish_status(&app, BridgeStatus::stopped(reason));

            if started.elapsed() > RETRY_MAX {
                retry = RETRY_MIN;
            }
            thread::sleep(retry);
            retry = (retry * 2).min(RETRY_MAX);
        }
    });
}

/// Passes on updates until the helper stops, then says why it did. `None`
/// means the app is quitting.
fn follow(app: &AppHandle, helper: Command) -> Option<String> {
    let state = app.state::<NowPlaying>();
    let output = match state.spawn(&helper) {
        Ok(output) => output?,
        Err(error) => return Some(format!("media-control could not start: {error}")),
    };

    for line in BufReader::new(output).split(b'\n') {
        let Ok(line) = line else { break };
        if let Some(now) = parse_line(&line) {
            // Only a line of output proves that the helper works.
            publish_status(app, BridgeStatus::ready());
            state.lock().sessions.receive(now, unix_ms());
            publish_sessions(app);
        }
    }

    // Taken by `shutdown` if the app is quitting.
    let mut child = state.lock().child.take()?;
    Some(match child.wait() {
        Ok(status) => format!("media-control stopped ({status})"),
        Err(error) => format!("media-control stopped ({error})"),
    })
}

fn find_common_apps(app: &AppHandle, launched: u64) {
    let Some(bridge) = find_bridge() else { return };
    let state = app.state::<NowPlaying>();
    let list = output_of("/usr/bin/lsappinfo", &["list"]).unwrap_or_default();
    for id in COMMON_APPS.into_iter().filter(|id| may_run(id, &list)) {
        if let Some(Some(now)) = ask(bridge.get(id, true)) {
            state.lock().sessions.discover(id, now, launched);
            publish_sessions(app);
        }
    }
}

/// Whether an app is in the list from `lsappinfo`. If that has no apps at all,
/// something is wrong with it, and any app may run.
fn may_run(app: &str, list: &str) -> bool {
    !list.contains("bundleID=\"") || list.contains(&format!("bundleID=\"{app}\""))
}

/// Brings the apps up to date that the helper doesn't report by itself.
fn check_background(app: &AppHandle) {
    let state = app.state::<NowPlaying>();
    let (mut changed, background) = {
        let inner = &mut *state.lock();
        inner.sessions.drop_artwork(unix_ms());
        let changed = inner.sessions.prune(unix_ms());
        (changed, inner.sessions.to_ask(inner.watch))
    };
    if let Some(bridge) = find_bridge() {
        for id in background {
            changed |= check_app(&state, &bridge, &id);
        }
    }
    if changed {
        publish_sessions(app);
    }
}

fn check_app(state: &NowPlaying, bridge: &dyn MediaBridge, id: &str) -> bool {
    let Some(known) = state.lock().sessions.apps.get(id).cloned() else {
        return false;
    };
    let now = match ask(bridge.get(id, false)) {
        // Artwork is large, so it is only fetched when it can be new. It may
        // arrive a little after the track does.
        Some(Some(now))
            if !now.is_same_track(&known) || (now.playing && known.artwork_id.is_none()) =>
        {
            ask(bridge.get(id, true)).flatten()
        }
        Some(now) => now,
        // A helper that can't answer. At least notice when the app has quit.
        None if known.process_identifier.is_some_and(has_ended) => None,
        None => return false,
    };
    state.lock().sessions.refresh(id, now, unix_ms())
}

/// The outer `None` means there was no answer, the inner one that the app has
/// nothing to play.
fn ask(mut command: Command) -> Option<Option<NowPlayingState>> {
    let output = command
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    parse_list(&output.stdout)
}

fn has_ended(pid: u32) -> bool {
    let status = Command::new("/bin/ps")
        .args(["-p", &pid.to_string()])
        .stdout(Stdio::null())
        .status();
    status.is_ok_and(|status| !status.success())
}

fn publish_sessions(app: &AppHandle) {
    let state = app.state::<NowPlaying>();
    let _guard = state.sending.lock().unwrap_or_else(PoisonError::into_inner);
    let snapshot = state.lock().sessions.snapshot();
    state.changed.notify_one();
    let _ = app.emit(UPDATE_EVENT, snapshot);
}

/// Tells the frontend only when something changed.
fn publish_status(app: &AppHandle, status: BridgeStatus) {
    {
        let state = app.state::<NowPlaying>();
        let mut inner = state.lock();
        if inner.status == status {
            return;
        }
        inner.status = status.clone();
    }
    let _ = app.emit(STATUS_EVENT, status);
}

// ---------------------------------------------------------------------------
// Reading the helper's output
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct StreamLine {
    #[serde(rename = "type")]
    kind: String,
    payload: Payload,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    parent_application_bundle_identifier: Option<String>,
    #[serde(flatten)]
    now: NowPlayingState,
}

impl From<Payload> for NowPlayingState {
    fn from(payload: Payload) -> Self {
        let mut now = payload.now;
        // Safari and others play through a shared helper process; the parent
        // is the app the user knows.
        if let Some(parent) = payload.parent_application_bundle_identifier {
            now.bundle_identifier = Some(parent);
        }
        now.artwork_id = now.artwork_data.as_deref().map(artwork_id);
        now
    }
}

fn parse_line(line: &[u8]) -> Option<NowPlayingState> {
    let line: StreamLine = serde_json::from_slice(line).ok()?;
    (line.kind == "data").then(|| line.payload.into())
}

/// Reads the answer to a question about one app. Two entries mean that it plays
/// in two places, and then the one that can be heard counts.
fn parse_list(json: &[u8]) -> Option<Option<NowPlayingState>> {
    let list: Vec<Payload> = serde_json::from_slice(json).ok()?;
    let mut found: Vec<NowPlayingState> = list.into_iter().map(Into::into).collect();
    found.sort_by_key(|now| !now.playing);
    Some(found.into_iter().next())
}

fn null_as_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Ok(Option::deserialize(deserializer)?.unwrap_or_default())
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn get_now_playing(state: State<'_, NowPlaying>) -> NowPlayingSnapshot {
    state.lock().sessions.snapshot()
}

/// An app's current artwork, asked for again if it was let go.
#[tauri::command(async)]
pub fn get_artwork(state: State<'_, NowPlaying>, bundle_identifier: String) -> Option<Artwork> {
    let known = state
        .lock()
        .sessions
        .apps
        .get(&bundle_identifier)
        .cloned()?;
    known.artwork().or_else(|| {
        let bridge = find_bridge()?;
        ask(bridge.get(&bundle_identifier, true))
            .flatten()?
            .artwork()
    })
}

/// The page says how much of this it shows.
#[tauri::command]
pub fn now_playing_watch(state: State<'_, NowPlaying>, watch: Watch) {
    state.watch(watch);
}

#[tauri::command]
pub fn get_media_bridge_status(state: State<'_, NowPlaying>) -> BridgeStatus {
    state.lock().status.clone()
}

/// Takes a paused app off the list until it changes again.
#[tauri::command(async)]
pub fn media_dismiss(app: AppHandle, bundle_identifier: String) {
    let state = app.state::<NowPlaying>();
    let dismissed = state.lock().sessions.apps.remove(&bundle_identifier);
    if dismissed.is_some() {
        publish_sessions(&app);
    }
}

// The next two wait for a process, so they must stay off the main thread. Both
// are meant for the main player if no app is named.

#[tauri::command(async)]
pub fn media_command(
    app: AppHandle,
    action: String,
    bundle_identifier: Option<String>,
) -> Result<(), String> {
    let action =
        MediaAction::parse(&action).ok_or_else(|| format!("Unknown media action: {action}"))?;
    let instruction = match action {
        MediaAction::TogglePlayPause => "playpause",
        MediaAction::Next => "next track",
        MediaAction::Previous => "previous track",
    };
    control(&app, bundle_identifier, instruction, |bridge| {
        bridge.send(action)
    })
}

#[tauri::command(async)]
pub fn media_seek(
    app: AppHandle,
    position: f64,
    bundle_identifier: Option<String>,
) -> Result<(), String> {
    let position = parse_position(position)?;
    let instruction = format!("set player position to {}", position.as_secs_f64());
    control(&app, bundle_identifier, &instruction, |bridge| {
        bridge.seek(position)
    })
}

/// Brings an app from the list to the front.
#[tauri::command(async)]
pub fn media_open_app(
    state: State<'_, NowPlaying>,
    bundle_identifier: String,
) -> Result<(), String> {
    let snapshot = state.lock().sessions.snapshot();
    let is_listed = snapshot
        .primary
        .iter()
        .chain(&snapshot.secondary)
        .any(|session| session.bundle_identifier.as_ref() == Some(&bundle_identifier));
    if !is_listed {
        return Err("That app is no longer playing".into());
    }
    let mut command = Command::new("/usr/bin/open");
    command.args(["-b", &bundle_identifier]);
    run(command, "open")
}

fn parse_position(seconds: f64) -> Result<Duration, String> {
    Duration::try_from_secs_f64(seconds).map_err(|_| format!("Not a valid position: {seconds}"))
}

/// How to reach an app.
#[derive(Debug, PartialEq)]
enum Route {
    /// Through the helper, which only reaches the app that played last.
    Bridge,
    Script,
    /// The helper would control a different app instead.
    None,
}

fn route_to(app: &str, sessions: &Sessions) -> Route {
    if sessions.is_active(app) {
        Route::Bridge
    } else if SCRIPTABLE_APPS.contains(&app) {
        Route::Script
    } else {
        Route::None
    }
}

fn control(
    app: &AppHandle,
    id: Option<String>,
    instruction: &str,
    command: impl FnOnce(&dyn MediaBridge) -> Command,
) -> Result<(), String> {
    let state = app.state::<NowPlaying>();
    let bridge = find_bridge().ok_or("media-control is not installed")?;
    let (id, route) = {
        let sessions = &state.lock().sessions;
        let main = || sessions.snapshot().primary?.bundle_identifier;
        match id.or_else(main) {
            Some(id) => (id.clone(), route_to(&id, sessions)),
            None => return Err("Nothing is playing".into()),
        }
    };
    match route {
        Route::Bridge => run(command(&bridge), "media-control"),
        Route::Script => {
            run(tell(&id, instruction), "osascript")?;
            // macOS won't report what a background app does, so look.
            thread::sleep(SCRIPT_DELAY);
            if check_app(&state, &bridge, &id) {
                publish_sessions(app);
            }
            Ok(())
        }
        Route::None => Err("macOS only passes controls on to the app that played last".into()),
    }
}

fn run(mut command: Command, name: &str) -> Result<(), String> {
    let output = command
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("{name} could not start: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    Err(explain_failure(
        &String::from_utf8_lossy(&output.stderr),
        &format!("{name} failed ({})", output.status),
    ))
}

fn explain_failure(message: &str, otherwise: &str) -> String {
    // macOS's code for "the user said no".
    if message.contains("(-1743)") {
        "Allow this in System Settings > Privacy & Security > Automation > Histone".into()
    } else if message.trim().is_empty() {
        otherwise.into()
    } else {
        message.trim().into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn arguments(command: &Command) -> Vec<&str> {
        command.get_args().filter_map(|arg| arg.to_str()).collect()
    }

    #[test]
    fn reads_a_full_line() {
        let now = parse_line(
            br#"{"type":"data","diff":false,"payload":{"bundleIdentifier":"com.spotify.client",
            "playing":true,"title":"Holocene","artist":"Bon Iver","album":"Bon Iver","duration":337,
            "elapsedTime":12.5,"playbackRate":1,"artworkData":"AAAA","artworkMimeType":"image/jpeg",
            "timestamp":"2026-12-31T08:00:00Z","trackNumber":3,"supportedCommands":[{"id":2}]}}"#,
        )
        .unwrap();
        assert!(now.playing);
        assert_eq!(now.title.as_deref(), Some("Holocene"));
        assert_eq!(now.duration, Some(337.0));
        assert_eq!(now.elapsed_time, Some(12.5));
        assert_eq!(now.bundle_identifier.as_deref(), Some("com.spotify.client"));
    }

    #[test]
    fn empty_payload_means_nothing_is_playing() {
        let now = parse_line(br#"{"type":"data","diff":false,"payload":{}}"#);
        assert_eq!(now, Some(NowPlayingState::default()));
    }

    #[test]
    fn accepts_null_values() {
        let now = parse_line(
            br#"{"type":"data","payload":{"playing":null,"title":"A","duration":null}}"#,
        )
        .unwrap();
        assert!(!now.playing);
        assert_eq!(now.duration, None);
    }

    #[test]
    fn prefers_the_parent_app() {
        let now = parse_line(
            br#"{"type":"data","payload":{"bundleIdentifier":"com.apple.WebKit.GPU",
            "parentApplicationBundleIdentifier":"com.apple.Safari","playing":true,"title":"A"}}"#,
        )
        .unwrap();
        assert_eq!(now.bundle_identifier.as_deref(), Some("com.apple.Safari"));
    }

    #[test]
    fn skips_lines_it_does_not_understand() {
        assert_eq!(parse_line(b"not json"), None);
        assert_eq!(parse_line(br#"{"type":"other","payload":{}}"#), None);
    }

    #[test]
    fn sends_camel_case_to_the_frontend() {
        let json = serde_json::to_value(NowPlayingState::default()).unwrap();
        for key in [
            "playing",
            "title",
            "artist",
            "album",
            "duration",
            "elapsedTime",
            "playbackRate",
            "artworkId",
            "bundleIdentifier",
            "timestamp",
            "startedPlayingAt",
            "lastUpdatedAt",
            "canControl",
        ] {
            assert!(json.get(key).is_some(), "{key} is missing");
        }
    }

    #[test]
    fn uses_the_names_and_units_media_control_expects() {
        let bridge = MediaControl {
            program: "media-control".into(),
        };
        let send = |name| {
            let command = bridge.send(MediaAction::parse(name).unwrap());
            arguments(&command).join(" ")
        };
        assert_eq!(send("toggle-play-pause"), "toggle-play-pause");
        assert_eq!(send("next"), "next-track");
        assert_eq!(send("previous"), "previous-track");
        assert_eq!(MediaAction::parse("stop"), None);

        let seek = bridge.seek(Duration::from_secs_f64(0.5));
        assert_eq!(arguments(&seek), ["seek", "--micros", "500000"]);
        assert_eq!(arguments(&bridge.stream()), ["stream", "--no-diff"]);
        assert_eq!(
            arguments(&bridge.get("com.a", false)),
            ["get", "--bundle-id=com.a", "--no-artwork"]
        );
    }

    #[test]
    fn rejects_impossible_positions() {
        for position in [-1.0, f64::NAN, f64::INFINITY] {
            assert!(parse_position(position).is_err());
        }
    }

    const MUSIC: &str = "com.apple.Music";
    const CHROME: &str = "com.google.Chrome";
    const SPOTIFY: &str = "com.spotify.client";
    const VLC: &str = "org.videolan.vlc";

    fn report(app: &str, playing: bool) -> NowPlayingState {
        NowPlayingState {
            playing,
            title: Some("A".into()),
            bundle_identifier: Some(app.into()),
            ..Default::default()
        }
    }

    /// The apps in order, the main player first.
    fn order(sessions: &Sessions) -> Vec<String> {
        let NowPlayingSnapshot { primary, secondary } = sessions.snapshot();
        primary
            .into_iter()
            .chain(secondary)
            .filter_map(|now| now.bundle_identifier)
            .collect()
    }

    #[test]
    fn the_app_that_started_first_is_the_main_player() {
        let mut sessions = Sessions::default();
        sessions.receive(report(CHROME, true), 1000);
        sessions.receive(report(MUSIC, true), 2000);
        sessions.receive(report(VLC, true), 3000);
        assert_eq!(order(&sessions), [CHROME, MUSIC, VLC]);

        // Another report about a playing app doesn't make it start again.
        sessions.receive(report(CHROME, true), 4000);
        assert_eq!(order(&sessions), [CHROME, MUSIC, VLC]);

        // The next one moves up as soon as the first one pauses.
        sessions.receive(report(CHROME, false), 5000);
        assert_eq!(order(&sessions), [MUSIC, VLC, CHROME]);
        assert_eq!(sessions.apps[CHROME].started_playing_at, None);

        // After a real pause, it starts at the back.
        sessions.receive(report(CHROME, true), 5000 + GAP_MS);
        assert_eq!(order(&sessions), [MUSIC, VLC, CHROME]);
    }

    #[test]
    fn paused_apps_are_sorted_by_their_last_change() {
        let mut sessions = Sessions::default();
        sessions.receive(report(MUSIC, false), 1000);
        sessions.receive(report(CHROME, false), 2000);
        assert_eq!(order(&sessions), [CHROME, MUSIC]);
        sessions.receive(report(VLC, true), 500);
        assert_eq!(order(&sessions), [VLC, CHROME, MUSIC]);
    }

    #[test]
    fn a_short_gap_between_tracks_keeps_the_place() {
        let mut sessions = Sessions::default();
        sessions.receive(report(MUSIC, true), 1000);
        sessions.receive(report(CHROME, true), 2000);
        for gap in [report(MUSIC, false), NowPlayingState::default()] {
            sessions.receive(report(MUSIC, true), 9000);
            sessions.receive(gap, 9000);
            assert_eq!(order(&sessions)[0], CHROME);
            sessions.receive(report(MUSIC, true), 9500);
            assert_eq!(order(&sessions), [MUSIC, CHROME]);
            assert_eq!(sessions.apps[MUSIC].started_playing_at, Some(1000));
        }
    }

    #[test]
    fn an_empty_report_removes_the_app_before_it() {
        let mut sessions = Sessions::default();
        sessions.receive(report(MUSIC, true), 1000);
        sessions.receive(report(CHROME, true), 2000);
        sessions.receive(NowPlayingState::default(), 3000);
        assert_eq!(order(&sessions), [MUSIC]);
        // Nothing was reported since, so there is nothing more to remove.
        sessions.receive(NowPlayingState::default(), 4000);
        assert_eq!(order(&sessions), [MUSIC]);
    }

    #[test]
    fn notices_changes_in_the_background() {
        let mut sessions = Sessions::default();
        let with_artwork = NowPlayingState {
            artwork_data: Some("AAAA".into()),
            ..report(MUSIC, true)
        };
        sessions.receive(with_artwork, 1000);
        sessions.receive(report(CHROME, true), 2000);

        assert!(!sessions.refresh(MUSIC, Some(report(MUSIC, true)), 3000));
        assert_eq!(sessions.apps[MUSIC].last_updated_at, 1000);

        assert!(sessions.refresh(MUSIC, Some(report(MUSIC, false)), 4000));
        assert_eq!(order(&sessions), [CHROME, MUSIC]);
        assert_eq!(sessions.apps[MUSIC].artwork_data.as_deref(), Some("AAAA"));

        // An answer that is late says nothing about the active app.
        assert!(!sessions.refresh(CHROME, None, 5000));
        assert!(sessions.refresh(MUSIC, None, 5000));
        assert_eq!(order(&sessions), [CHROME]);
        assert!(!sessions.refresh(MUSIC, Some(report(MUSIC, true)), 6000));
    }

    #[test]
    fn apps_from_before_the_launch_started_earlier() {
        let mut sessions = Sessions::default();
        sessions.receive(report(CHROME, true), 1050);
        sessions.discover(CHROME, report(CHROME, false), 1000);
        sessions.discover(VLC, report(VLC, true), 1000);
        sessions.discover(MUSIC, report(MUSIC, false), 1000);
        assert_eq!(order(&sessions), [VLC, CHROME, MUSIC]);
    }

    #[test]
    fn only_asks_about_apps_that_matter() {
        let mut sessions = Sessions::default();
        // Chrome is paused, Spotify plays in the background, Music played last.
        sessions.receive(report(CHROME, true), 1000);
        sessions.receive(report(CHROME, false), 2000);
        sessions.receive(report(SPOTIFY, true), 3000);
        sessions.receive(report(MUSIC, true), 4000);
        assert_eq!(sessions.to_ask(Watch::None), [SPOTIFY]);
        assert_eq!(sessions.to_ask(Watch::Main), [SPOTIFY]);
        assert_eq!(sessions.to_ask(Watch::All), [SPOTIFY, CHROME]);

        // With everything paused, the last one to change is the main player.
        sessions.receive(report(MUSIC, false), 5000);
        sessions.refresh(SPOTIFY, Some(report(SPOTIFY, false)), 6000);
        assert_eq!(order(&sessions), [SPOTIFY, MUSIC, CHROME]);
        assert!(sessions.to_ask(Watch::None).is_empty());
        assert_eq!(sessions.to_ask(Watch::Main), [SPOTIFY]);
        assert_eq!(sessions.to_ask(Watch::All), [SPOTIFY, CHROME]);
    }

    #[test]
    fn knows_when_there_is_something_to_clean_up() {
        let mut sessions = Sessions::default();
        assert_eq!(sessions.next_cleanup(), None);
        sessions.receive(picture(CHROME, true, "AAAA"), 1000);
        assert_eq!(sessions.next_cleanup(), None);
        sessions.receive(picture(CHROME, false, "AAAA"), 2000);
        assert_eq!(sessions.next_cleanup(), Some(2000 + ARTWORK_MS));
        sessions.drop_artwork(2000 + ARTWORK_MS);
        // macOS still reports it, so it stays.
        assert_eq!(sessions.next_cleanup(), None);

        sessions.receive(report(MUSIC, true), 3000);
        assert_eq!(sessions.next_cleanup(), Some(2000 + STALE_MS));
        assert!(sessions.prune(2000 + STALE_MS));
        assert_eq!(sessions.next_cleanup(), None);
    }

    #[test]
    fn rests_until_somebody_looks() {
        let state = NowPlaying::new();
        let mut sessions = Sessions::default();
        sessions.receive(report(CHROME, false), unix_ms());
        sessions.receive(report(MUSIC, true), unix_ms());
        state.lock().sessions = sessions;

        let (sender, checks) = std::sync::mpsc::channel();
        thread::scope(|scope| {
            scope.spawn(|| {
                for _ in 0..2 {
                    state.wait();
                    sender.send(Instant::now()).unwrap();
                }
            });
            // Nobody would see the answer.
            let long = BACKGROUND_POLL + Duration::from_millis(300);
            assert!(checks.recv_timeout(long).is_err());

            let start = Instant::now();
            state.watch(Watch::All);
            let first = checks.recv_timeout(long).unwrap();
            assert!(first - start < Duration::from_millis(500));
            let second = checks.recv_timeout(long).unwrap();
            assert!(second - first >= BACKGROUND_POLL);
        });
    }

    #[test]
    fn finds_running_apps_in_the_list() {
        let list = " 2) \"Music\" ASN:0x0-0x1b01b:\n    bundleID=\"com.apple.Music\"\n";
        assert!(may_run(MUSIC, list));
        assert!(!may_run(CHROME, list));
        assert!(may_run(CHROME, ""));
    }

    #[test]
    fn drops_apps_that_were_paused_long_ago() {
        let mut sessions = Sessions::default();
        sessions.receive(report(VLC, true), 1000);
        sessions.receive(report(MUSIC, false), 1000);
        sessions.receive(report(CHROME, false), 1000);
        assert!(!sessions.prune(1000 + STALE_MS - 1));
        assert!(sessions.prune(1000 + STALE_MS));
        // Playing, and the one the play key would start.
        assert_eq!(order(&sessions), [VLC, CHROME]);
    }

    fn picture(app: &str, playing: bool, data: &str) -> NowPlayingState {
        let line = format!(
            r#"{{"type":"data","payload":{{"bundleIdentifier":"{app}","playing":{playing},
            "title":"A","artworkData":"{data}","artworkMimeType":"image/png"}}}}"#
        );
        parse_line(line.as_bytes()).unwrap()
    }

    #[test]
    fn names_artwork_in_updates_instead_of_sending_it() {
        let mut sessions = Sessions::default();
        sessions.receive(picture(MUSIC, true, "AAAA"), 1000);
        let json = serde_json::to_string(&sessions.snapshot()).unwrap();
        assert!(!json.contains("AAAA"), "{json}");

        let artwork = sessions.apps[MUSIC].artwork().unwrap();
        assert!(json.contains(&artwork.id));
        let json = serde_json::to_value(&artwork).unwrap();
        assert_eq!(json["data"], "AAAA");
        assert_eq!(json["mimeType"], "image/png");

        assert_eq!(artwork.id, picture(VLC, false, "AAAA").artwork_id.unwrap());
        assert_ne!(artwork.id, picture(MUSIC, true, "BBBB").artwork_id.unwrap());
        assert_eq!(report(MUSIC, true).artwork(), None);
    }

    #[test]
    fn lets_go_of_artwork_after_a_long_pause() {
        let mut sessions = Sessions::default();
        sessions.receive(picture(VLC, true, "AAAA"), 1000);
        sessions.receive(picture(MUSIC, false, "BBBB"), 1000);
        sessions.receive(picture(CHROME, false, "CCCC"), 1000);
        let id = sessions.apps[MUSIC].artwork_id.clone();

        sessions.drop_artwork(1000 + ARTWORK_MS - 1);
        assert!(sessions.apps[MUSIC].artwork().is_some());
        sessions.drop_artwork(1000 + ARTWORK_MS);
        assert!(sessions.apps[MUSIC].artwork().is_none());
        assert!(sessions.apps[CHROME].artwork().is_none());
        assert!(sessions.apps[VLC].artwork().is_some());

        // The page sees no difference, now or when the app is asked again.
        assert_eq!(sessions.apps[MUSIC].title.as_deref(), Some("A"));
        assert!(id.is_some());
        assert_eq!(sessions.apps[MUSIC].artwork_id, id);
        let answer = NowPlayingState {
            artwork_data: None,
            artwork_id: None,
            artwork_mime_type: None,
            ..picture(MUSIC, false, "BBBB")
        };
        assert!(!sessions.refresh(MUSIC, Some(answer), 200_000));
        assert_eq!(sessions.apps[MUSIC].artwork_id, id);

        // Playing again brings it back.
        sessions.receive(picture(MUSIC, true, "BBBB"), 300_000);
        assert!(sessions.apps[MUSIC].artwork().is_some());
        assert_eq!(sessions.apps[MUSIC].artwork_id, id);
    }

    #[test]
    fn never_controls_a_different_app() {
        let mut sessions = Sessions::default();
        sessions.receive(report(CHROME, true), 1000);
        sessions.receive(report(MUSIC, true), 2000);
        sessions.receive(report(VLC, true), 3000);
        assert_eq!(route_to(VLC, &sessions), Route::Bridge);
        assert_eq!(route_to(MUSIC, &sessions), Route::Script);
        assert_eq!(route_to(CHROME, &sessions), Route::None);

        let NowPlayingSnapshot { primary, secondary } = sessions.snapshot();
        assert!(!primary.unwrap().can_control);
        assert!(secondary.iter().all(|now| now.can_control));
    }

    #[test]
    fn reads_the_answer_about_one_app() {
        assert_eq!(parse_list(b"[]"), Some(None));
        assert_eq!(parse_list(b"oops"), None);
        let now = parse_list(br#"[{"title":"A","playing":false},{"title":"B","playing":true}]"#);
        assert_eq!(now.unwrap().unwrap().title.as_deref(), Some("B"));
    }

    #[test]
    fn explains_a_refused_script() {
        let refused = "execution error: Not authorized to send Apple events to Music. (-1743)";
        assert!(explain_failure(refused, "").contains("Automation"));
        assert_eq!(explain_failure(" \n", "it failed"), "it failed");
    }
}
