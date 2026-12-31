//! Files that a terminal names, such as `src/main.js:42` in an error, and the editor
//! that shows them.

use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// How an editor's own command wants to hear about a place in a file.
#[derive(Clone, Copy)]
enum Style {
    /// `-g file:line:column`
    Goto,
    /// `file:line:column`
    Place,
    /// `--line line file`
    Line,
}

/// By the name that Settings shows, with the command inside the app. "Automatic" takes
/// the first one that is installed.
const EDITORS: [(&str, &str, Style); 8] = [
    (
        "VS Code",
        "Visual Studio Code.app/Contents/Resources/app/bin/code",
        Style::Goto,
    ),
    (
        "Cursor",
        "Cursor.app/Contents/Resources/app/bin/cursor",
        Style::Goto,
    ),
    (
        "Windsurf",
        "Windsurf.app/Contents/Resources/app/bin/windsurf",
        Style::Goto,
    ),
    (
        "VSCodium",
        "VSCodium.app/Contents/Resources/app/bin/codium",
        Style::Goto,
    ),
    ("Zed", "Zed.app/Contents/MacOS/cli", Style::Place),
    (
        "Sublime Text",
        "Sublime Text.app/Contents/SharedSupport/bin/subl",
        Style::Place,
    ),
    (
        "Xcode",
        "Xcode.app/Contents/Developer/usr/bin/xed",
        Style::Line,
    ),
    // Shows the file, but knows no lines.
    ("TextEdit", "", Style::Place),
];
/// So many names are looked up at once. A line doesn't have more.
const NAMES: usize = 20;

/// Whether these names are files, seen from `folder`. Gives back where they are.
#[tauri::command(async)]
pub fn files_find(folder: String, names: Vec<String>) -> Vec<Option<String>> {
    let home = env::var_os("HOME").map(PathBuf::from);
    names
        .iter()
        .take(NAMES)
        .map(|name| find(Path::new(&folder), home.as_deref(), name))
        .collect()
}

fn find(folder: &Path, home: Option<&Path>, name: &str) -> Option<String> {
    let path = match name.strip_prefix("~/") {
        Some(rest) => home?.join(rest),
        None => folder.join(name),
    };
    // Tidies up "./" and "../".
    let path = path.canonicalize().ok()?;
    path.is_file()
        .then(|| path.to_str().map(String::from))
        .flatten()
}

/// The editors on this Mac.
#[tauri::command(async)]
pub fn editors_list() -> Vec<&'static str> {
    EDITORS
        .iter()
        .filter(|(_, tool, _)| tool.is_empty() || installed(tool).is_some())
        .map(|(name, ..)| *name)
        .collect()
}

/// Shows a file in the editor of that name, or the first one there is. It is never
/// started, even if it is a program.
#[tauri::command(async)]
pub fn file_open(path: String, line: u32, column: u32, editor: String) -> Result<(), String> {
    let path = Path::new(&path);
    if !path.is_absolute() || !path.is_file() {
        return Err("The file isn't there any more".into());
    }
    let wanted = EDITORS.iter().filter(|(name, ..)| *name == editor);
    let found = wanted
        .chain(&EDITORS)
        .find_map(|(_, tool, style)| Some((installed(tool)?, *style)))
        .filter(|_| editor != "TextEdit");
    let mut command = match found {
        Some((tool, style)) => {
            let mut command = Command::new(tool);
            command.args(arguments(path, line, column, style));
            command
        }
        None => {
            let mut command = Command::new("/usr/bin/open");
            command.arg("-e").arg(path);
            command
        }
    };
    let status = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err("The editor didn't take the file".into())
    }
}

fn installed(tool: &str) -> Option<PathBuf> {
    let own = env::var_os("HOME").map(|home| Path::new(&home).join("Applications"));
    [Some(PathBuf::from("/Applications")), own]
        .into_iter()
        .flatten()
        .map(|folder| folder.join(tool))
        .find(|path| !tool.is_empty() && path.is_file())
}

fn arguments(path: &Path, line: u32, column: u32, style: Style) -> Vec<String> {
    let file = path.to_string_lossy().into_owned();
    let place = match (line, column) {
        (0, _) => file.clone(),
        (line, 0) => format!("{file}:{line}"),
        (line, column) => format!("{file}:{line}:{column}"),
    };
    match style {
        Style::Goto => vec!["-g".into(), place],
        Style::Place => vec![place],
        Style::Line => vec!["--line".into(), line.max(1).to_string(), file],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn finds_files_seen_from_the_folder() {
        let folder = env::temp_dir().join(format!("histone-files-{}", std::process::id()));
        fs::create_dir_all(folder.join("src")).unwrap();
        let folder = folder.canonicalize().unwrap();
        let file = folder.join("src/caf\u{e9}.js");
        fs::write(&file, "").unwrap();
        let expected = Some(file.to_str().unwrap().to_owned());

        let look = |name: &str| find(&folder.join("src"), Some(&folder), name);
        for name in ["café.js", "./café.js", "../src/café.js", "~/src/café.js"] {
            assert_eq!(look(name), expected, "{name}");
        }
        assert_eq!(look(file.to_str().unwrap()), expected);
        for name in ["", ".", "missing.js", "~/src", "~/missing"] {
            assert_eq!(look(name), None, "{name}");
        }
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn tells_editors_the_place() {
        let told = |line, column, style| arguments(Path::new("/a b.js"), line, column, style);
        assert_eq!(told(4, 2, Style::Goto), ["-g", "/a b.js:4:2"]);
        assert_eq!(told(4, 0, Style::Place), ["/a b.js:4"]);
        assert_eq!(told(0, 9, Style::Place), ["/a b.js"]);
        assert_eq!(told(0, 0, Style::Line), ["--line", "1", "/a b.js"]);
    }

    #[test]
    fn opens_nothing_that_is_no_file() {
        for path in ["", "relative.js", "/", "/missing.js", "-a"] {
            assert!(file_open(path.into(), 1, 1, String::new()).is_err());
        }
    }
}
