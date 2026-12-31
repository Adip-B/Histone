//! `.histone.json`: the servers of a project, to start all of them with one click.
//!
//! ```json
//! {
//!   "name": "Shop",
//!   "tabs": [
//!     { "name": "web", "folder": "web", "command": "npm run dev" },
//!     { "name": "api", "folder": "api", "command": "node server.js",
//!       "split": [{ "folder": "api", "command": "npm test -- --watch" }] }
//!   ]
//! }
//! ```
//!
//! Folders are seen from the file. As such a file can come with a project from anywhere,
//! nothing in it runs before the user has agreed to exactly this text. That is
//! remembered in `presets.json` in the app's data folder.

use std::env;
use std::fs::{self, File};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::AppHandle;

use super::storage::{self, describe};

const FILE: &str = ".histone.json";
const KNOWN_FILE: &str = "presets.json";
/// Longer ones are something else.
const LONGEST_FILE: u64 = 64 * 1024;
const MOST_TABS: usize = 20;
const MOST_PANES: usize = 4;
const LONGEST_NAME: usize = 60;

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Written {
    name: String,
    tabs: Vec<WrittenTab>,
}

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WrittenTab {
    name: String,
    folder: String,
    command: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    split: Vec<WrittenPane>,
}

#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WrittenPane {
    folder: String,
    command: String,
}

/// What the page gets to know about a file.
#[derive(Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preset {
    path: String,
    /// Where the file is.
    folder: String,
    name: String,
    /// To give back to `presets_agree`.
    text: String,
    /// The user has already agreed to run what is in it.
    is_agreed: bool,
    tabs: Vec<PresetTab>,
    /// Why it can't be started.
    problem: Option<String>,
}

/// With whole paths.
#[derive(Debug, PartialEq, Serialize)]
pub struct PresetTab {
    name: String,
    panes: Vec<PresetPane>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct PresetPane {
    folder: String,
    command: String,
}

/// A file the user has agreed to, as it was at that time.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Known {
    path: String,
    text: String,
}

/// Held while the list of known files is in use.
static KNOWN: Mutex<()> = Mutex::new(());

/// The files for these folders, which may also be further up, and those that were
/// started before.
#[tauri::command(async)]
pub fn presets_find(app: AppHandle, folders: Vec<String>) -> Result<Vec<Preset>, String> {
    let known = {
        let _guard = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
        storage::read::<Vec<Known>>(&storage::path(&app, KNOWN_FILE)?)?
    };
    let home = env::var_os("HOME").map(PathBuf::from);
    let mut paths: Vec<PathBuf> = Vec::new();
    let here = folders
        .iter()
        .filter_map(|folder| search(Path::new(folder), home.as_deref()));
    let before = known.iter().map(|known| PathBuf::from(&known.path));
    for path in here.chain(before) {
        if !paths.contains(&path) && path.is_file() {
            paths.push(path);
        }
    }
    Ok(paths.iter().map(|path| read(path, &known)).collect())
}

/// From now on, this file starts without a question, until it is changed.
#[tauri::command(async)]
pub fn presets_agree(app: AppHandle, path: String, text: String) -> Result<(), String> {
    change_known(&app, |known| {
        known.retain(|other| other.path != path);
        known.insert(0, Known { path, text });
    })
}

/// Takes a file off the list. It stays where it is.
#[tauri::command(async)]
pub fn presets_forget(app: AppHandle, path: String) -> Result<(), String> {
    change_known(&app, |known| known.retain(|other| other.path != path))
}

/// Writes a new file. One that is there already is only replaced if `replace` says so.
#[tauri::command(async)]
pub fn presets_write(
    app: AppHandle,
    folder: String,
    name: String,
    tabs: Vec<WrittenTab>,
    replace: bool,
) -> Result<Preset, String> {
    let path = Path::new(&folder).join(FILE);
    let text = serde_json::to_string_pretty(&Written { name, tabs }).map_err(describe)? + "\n";
    let mut options = File::options();
    options.write(true);
    if replace {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    options
        .open(&path)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .map_err(|error| match error.kind() {
            ErrorKind::AlreadyExists => "exists".to_owned(),
            _ => format!("Could not write {FILE}: {error}"),
        })?;
    let path = path.to_string_lossy().into_owned();
    // Everything in it comes from the user's own tabs.
    presets_agree(app, path.clone(), text.clone())?;
    let known = Known { path, text };
    Ok(read(Path::new(&known.path), std::slice::from_ref(&known)))
}

fn change_known(app: &AppHandle, change: impl FnOnce(&mut Vec<Known>)) -> Result<(), String> {
    let _guard = KNOWN.lock().unwrap_or_else(PoisonError::into_inner);
    let path = storage::path(app, KNOWN_FILE)?;
    let mut known = storage::read(&path)?;
    change(&mut known);
    storage::write(&path, &known)
}

/// In this folder or the nearest one above it. Not further up than the home folder.
fn search(folder: &Path, home: Option<&Path>) -> Option<PathBuf> {
    for folder in folder.ancestors() {
        let path = folder.join(FILE);
        if path.is_file() {
            return Some(path);
        }
        if Some(folder) == home {
            break;
        }
    }
    None
}

fn read(path: &Path, known: &[Known]) -> Preset {
    let folder = path.parent().unwrap_or(Path::new("/"));
    let own_name = folder.file_name().unwrap_or_default().to_string_lossy();
    let mut preset = Preset {
        path: path.to_string_lossy().into_owned(),
        folder: folder.to_string_lossy().into_owned(),
        name: own_name.into_owned(),
        ..Default::default()
    };
    match read_text(path).and_then(|text| {
        let written: Written = serde_json::from_str(&text).map_err(describe)?;
        preset.text = text;
        if !written.name.trim().is_empty() {
            preset.name = written.name.trim().chars().take(LONGEST_NAME).collect();
        }
        tabs_of(written.tabs, folder)
    }) {
        Ok(tabs) => preset.tabs = tabs,
        Err(problem) => preset.problem = Some(problem),
    }
    preset.is_agreed = known
        .iter()
        .any(|known| known.path == preset.path && known.text == preset.text);
    preset
}

fn read_text(path: &Path) -> Result<String, String> {
    let mut text = String::new();
    let mut file = File::open(path).map_err(describe)?.take(LONGEST_FILE + 1);
    file.read_to_string(&mut text).map_err(describe)?;
    if text.len() as u64 > LONGEST_FILE {
        return Err("The file is too long".into());
    }
    Ok(text)
}

fn tabs_of(written: Vec<WrittenTab>, folder: &Path) -> Result<Vec<PresetTab>, String> {
    if written.is_empty() {
        return Err("It has no \"tabs\"".into());
    }
    if written.len() > MOST_TABS || written.iter().any(|tab| tab.split.len() >= MOST_PANES) {
        return Err(format!(
            "It has more than {MOST_TABS} tabs, or a tab with more than {MOST_PANES} parts"
        ));
    }
    let pane = |place: String, command: String| -> Result<PresetPane, String> {
        let full = match (place.strip_prefix("~/"), env::var_os("HOME")) {
            (Some(rest), Some(home)) => Path::new(&home).join(rest),
            _ => folder.join(&place),
        };
        let full = fs::canonicalize(&full)
            .ok()
            .filter(|full| full.is_dir())
            .ok_or_else(|| format!("There is no folder {place:?}"))?;
        Ok(PresetPane {
            folder: full.to_string_lossy().into_owned(),
            command: command.trim().into(),
        })
    };
    written
        .into_iter()
        .map(|tab| {
            let mut panes = vec![pane(tab.folder, tab.command)?];
            for other in tab.split {
                panes.push(pane(other.folder, other.command)?);
            }
            Ok(PresetTab {
                name: tab.name.trim().chars().take(LONGEST_NAME).collect(),
                panes,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let folder = env::temp_dir().join(format!("histone-presets-{}-{name}", std::process::id()));
        fs::create_dir_all(folder.join("web/src")).unwrap();
        fs::create_dir_all(folder.join("api")).unwrap();
        folder.canonicalize().unwrap()
    }

    #[test]
    fn reads_the_tabs_with_whole_paths() {
        let folder = scratch("read");
        let text = r#"{ "name": " Shop ", "later": 1, "tabs": [
            { "name": "web", "folder": "web", "command": "npm run dev" },
            { "folder": "./api", "command": "node a.js", "split": [{ "command": "ls" }] }
        ] }"#;
        let path = folder.join(FILE);
        fs::write(&path, text).unwrap();
        // Also from a folder further down, but not from above the home folder.
        assert_eq!(search(&folder.join("web/src"), None), Some(path.clone()));
        let home = folder.join("web");
        assert_eq!(search(&folder.join("web/src"), Some(&home)), None);

        let preset = read(&path, &[]);
        assert_eq!(preset.problem, None);
        assert_eq!(preset.name, "Shop");
        assert_eq!(preset.tabs[0].name, "web");
        let places: Vec<_> = preset
            .tabs
            .iter()
            .flat_map(|tab| &tab.panes)
            .map(|pane| (pane.folder.clone(), pane.command.as_str()))
            .collect();
        let at = |place: &str| folder.join(place).to_str().unwrap().to_owned();
        assert_eq!(
            places,
            [
                (at("web"), "npm run dev"),
                (at("api"), "node a.js"),
                (folder.to_str().unwrap().to_owned(), "ls"),
            ]
        );
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn asks_again_after_every_change() {
        let folder = scratch("agree");
        let path = folder.join(FILE);
        let text = r#"{ "tabs": [{ "command": "ls" }] }"#;
        fs::write(&path, text).unwrap();
        let known = [Known {
            path: path.to_str().unwrap().into(),
            text: text.into(),
        }];
        assert!(!read(&path, &[]).is_agreed);
        assert!(read(&path, &known).is_agreed);
        assert!(read(&path, &known).name.starts_with("histone-presets-"));

        fs::write(&path, text.replace("ls", "rm -r .")).unwrap();
        assert!(!read(&path, &known).is_agreed);
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn says_what_is_wrong() {
        let folder = scratch("wrong");
        let path = folder.join(FILE);
        let problem = |text: &str| {
            fs::write(&path, text).unwrap();
            read(&path, &[]).problem.unwrap_or_default()
        };
        assert!(problem("{ tabs").contains("line 1"));
        assert!(problem("{}").contains("no \"tabs\""));
        assert!(problem(r#"{ "tabs": [{ "folder": "gone" }] }"#).contains("\"gone\""));
        assert!(problem(&" ".repeat(70_000)).contains("too long"));
        assert_eq!(problem(r#"{ "tabs": [{}] }"#), "");
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn writes_what_it_can_read() {
        let written = Written {
            name: "Shop".into(),
            tabs: vec![WrittenTab {
                name: "web".into(),
                folder: "web".into(),
                command: "npm run dev".into(),
                split: Vec::new(),
            }],
        };
        let text = serde_json::to_string_pretty(&written).unwrap();
        assert!(!text.contains("split"));
        assert_eq!(serde_json::from_str::<Written>(&text).unwrap(), written);
    }
}
