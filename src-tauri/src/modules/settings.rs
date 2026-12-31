//! How the app looks and what its sidebar shows.
//!
//! Kept in `settings.json` in the app's data folder. The page applies every change
//! at once; this file only checks and stores, passes the theme on to macOS, which draws
//! the window's blur, menus and buttons, and the size on to the web view.

use std::ops::RangeInclusive;
use std::path::Path;
use std::sync::{Mutex, PoisonError};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State, Theme};

use super::storage;
use crate::visor;

const FILE: &str = "settings.json";

const THEMES: [&str; 3] = ["auto", "light", "dark"];
const ACCENTS: [&str; 7] = [
    "graphite", "blue", "indigo", "emerald", "amber", "mono", "custom",
];
const DENSITIES: [&str; 2] = ["comfortable", "compact"];
/// The one that was shown last, another one each time, or one that stands still.
const HOME_PICTURES: [&str; 3] = ["last", "new", "still"];
const CURSORS: [&str; 3] = ["block", "bar", "underline"];
/// The page adds modules that are missing here, and skips those it doesn't know.
const MODULES: [&str; 5] = [HOME, "now-playing", "terminal", "system", "network-probe"];
const HOME: &str = "home";
/// The size of the Terminal's text, in percent.
const ZOOM: RangeInclusive<u16> = 70..=200;
/// The size of everything, in percent. The window's buttons keep theirs and need room.
const INTERFACE_ZOOM: RangeInclusive<u16> = 90..=150;
/// The Mac's own fonts, a different one for the Terminal.
const SYSTEM_FONT: &str = "system";
const LONGEST_NAME: usize = 40;
/// Takes the first editor that is installed.
const ANY_EDITOR: &str = "auto";

/// Fields that a file from an older version lacks get their default.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    theme: String,
    accent_color: String,
    /// In degrees, for the accent "custom".
    custom_hue: u16,
    ui_density: String,
    interface_zoom: u16,
    /// "system" or the name of a font. The page decides what to do if it is missing.
    font: String,
    /// For the greeting on Home. Empty for none.
    user_name: String,
    home_picture: String,
    compact_sidebar: bool,
    /// The Terminal's tabs down the side instead of across the top.
    vertical_tabs: bool,
    terminal_zoom: u16,
    cursor_style: String,
    cursor_blink: bool,
    /// The Terminal draws with the graphics chip.
    gpu_drawing: bool,
    /// In what servers print: requests answered with 304 are left out, and those
    /// answered with an error stand out.
    hide_not_modified: bool,
    mark_errors: bool,
    /// macOS says so when a command that took long ends in the background.
    notify_when_done: bool,
    /// "auto" or the name of one that `editors_list` gives.
    editor: String,
    /// Such as "Alt+Backquote". Empty for none.
    visor_shortcut: String,
    /// Album art drawn with characters, and in shades of the accent.
    ascii_artwork: bool,
    tint_artwork: bool,
    module_order: Vec<String>,
    hidden_modules: Vec<String>,
    default_module: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            theme: THEMES[0].into(),
            accent_color: ACCENTS[0].into(),
            custom_hue: 200,
            ui_density: DENSITIES[0].into(),
            interface_zoom: 100,
            font: SYSTEM_FONT.into(),
            user_name: String::new(),
            home_picture: HOME_PICTURES[0].into(),
            compact_sidebar: false,
            vertical_tabs: false,
            terminal_zoom: 100,
            cursor_style: CURSORS[0].into(),
            cursor_blink: true,
            gpu_drawing: true,
            hide_not_modified: false,
            mark_errors: true,
            notify_when_done: true,
            editor: ANY_EDITOR.into(),
            visor_shortcut: "Alt+Backquote".into(),
            ascii_artwork: false,
            tint_artwork: false,
            module_order: MODULES.map(Into::into).into(),
            hidden_modules: Vec::new(),
            default_module: MODULES[0].into(),
        }
    }
}

impl AppSettings {
    /// Replaces values that this version doesn't know, and drops repeated modules.
    fn checked(mut self) -> Self {
        let check = |value: &mut String, known: &[&str]| {
            if !known.contains(&value.as_str()) {
                *value = known[0].into();
            }
        };
        check(&mut self.theme, &THEMES);
        check(&mut self.accent_color, &ACCENTS);
        check(&mut self.ui_density, &DENSITIES);
        check(&mut self.home_picture, &HOME_PICTURES);
        check(&mut self.cursor_style, &CURSORS);
        self.custom_hue %= 360;
        self.terminal_zoom = self.terminal_zoom.clamp(*ZOOM.start(), *ZOOM.end());
        self.interface_zoom = self
            .interface_zoom
            .clamp(*INTERFACE_ZOOM.start(), *INTERFACE_ZOOM.end());
        // It becomes part of a style, so nothing that means something there.
        let is_plain = |letter: char| letter.is_alphanumeric() || " -_".contains(letter);
        if self.font.is_empty() || !self.font.chars().all(is_plain) {
            self.font = SYSTEM_FONT.into();
        }
        if self.editor.is_empty() || !self.editor.chars().all(is_plain) {
            self.editor = ANY_EDITOR.into();
        }
        self.user_name = self.user_name.trim().chars().take(LONGEST_NAME).collect();
        drop_repeated(&mut self.module_order);
        drop_repeated(&mut self.hidden_modules);
        self.with_home()
    }

    /// Files from before there was a Home page don't name it. It belongs at the top,
    /// and takes over as the first page from Now Playing, which was that by default.
    fn with_home(mut self) -> Self {
        if !self.module_order.iter().any(|id| id == HOME) {
            self.module_order.insert(0, HOME.into());
            if self.default_module == "now-playing" {
                self.default_module = HOME.into();
            }
        }
        self
    }

    /// `None` follows the system.
    fn native_theme(&self) -> Option<Theme> {
        match self.theme.as_str() {
            "light" => Some(Theme::Light),
            "dark" => Some(Theme::Dark),
            _ => None,
        }
    }
}

fn drop_repeated(modules: &mut Vec<String>) {
    let mut seen = Vec::new();
    modules.retain(|id| {
        let is_new = !seen.contains(id);
        seen.push(id.clone());
        is_new
    });
}

/// Held while the file is in use.
#[derive(Default)]
pub struct Settings(Mutex<()>);

impl Settings {
    fn read(&self, path: &Path) -> Result<AppSettings, String> {
        let _guard = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        storage::read::<AppSettings>(path).map(AppSettings::checked)
    }

    fn write(&self, path: &Path, settings: AppSettings) -> Result<AppSettings, String> {
        let _guard = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        storage::write(path, &settings)?;
        Ok(settings)
    }
}

/// Before the window shows, so that it never appears in the wrong theme or size.
pub fn start(app: &AppHandle, settings: &Settings) {
    let saved = storage::path(app, FILE).and_then(|path| settings.read(&path));
    // The shortcut has to work even if there is nothing saved yet.
    show(app, &saved.unwrap_or_default());
}

/// What the page can't do by itself.
fn show(app: &AppHandle, settings: &AppSettings) {
    app.set_theme(settings.native_theme());
    visor::set_shortcut(app, &settings.visor_shortcut);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_zoom(f64::from(settings.interface_zoom) / 100.0);
    }
}

fn save(app: &AppHandle, state: &Settings, new: AppSettings) -> Result<AppSettings, String> {
    let new = new.checked();
    // Shows even if it can't be saved.
    show(app, &new);
    state.write(&storage::path(app, FILE)?, new)
}

#[tauri::command(async)]
pub fn settings_load(app: AppHandle, state: State<'_, Settings>) -> Result<AppSettings, String> {
    state.read(&storage::path(&app, FILE)?)
}

#[tauri::command(async)]
pub fn settings_save(
    app: AppHandle,
    state: State<'_, Settings>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    save(&app, &state, settings)
}

#[tauri::command(async)]
pub fn settings_reset(app: AppHandle, state: State<'_, Settings>) -> Result<AppSettings, String> {
    save(&app, &state, AppSettings::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{env, fs};

    fn parse(json: serde_json::Value) -> AppSettings {
        serde_json::from_value::<AppSettings>(json)
            .unwrap()
            .checked()
    }

    #[test]
    fn has_the_agreed_defaults() {
        assert_eq!(
            serde_json::to_value(AppSettings::default()).unwrap(),
            json!({
                "theme": "auto",
                "accentColor": "graphite",
                "customHue": 200,
                "uiDensity": "comfortable",
                "interfaceZoom": 100,
                "font": "system",
                "userName": "",
                "homePicture": "last",
                "compactSidebar": false,
                "verticalTabs": false,
                "terminalZoom": 100,
                "cursorStyle": "block",
                "cursorBlink": true,
                "gpuDrawing": true,
                "hideNotModified": false,
                "markErrors": true,
                "notifyWhenDone": true,
                "editor": "auto",
                "visorShortcut": "Alt+Backquote",
                "asciiArtwork": false,
                "tintArtwork": false,
                "moduleOrder": ["home", "now-playing", "terminal", "system", "network-probe"],
                "hiddenModules": [],
                "defaultModule": "home",
            })
        );
        assert_eq!(parse(json!({})), AppSettings::default());
    }

    #[test]
    fn fills_in_what_an_older_file_lacks() {
        let settings = parse(json!({ "theme": "dark", "fontSize": 12 }));
        let expected = AppSettings {
            theme: "dark".into(),
            ..Default::default()
        };
        assert_eq!(settings, expected);
    }

    #[test]
    fn keeps_the_text_readable() {
        let zoom = |percent: u16| parse(json!({ "terminalZoom": percent })).terminal_zoom;
        assert_eq!([0, 70, 110, 200, 9000].map(zoom), [70, 70, 110, 200, 200]);
        let zoom = |percent: u16| parse(json!({ "interfaceZoom": percent })).interface_zoom;
        assert_eq!([0, 90, 110, 9000].map(zoom), [90, 90, 110, 150]);
    }

    #[test]
    fn replaces_unknown_values() {
        let settings = parse(json!({
            "theme": "sepia",
            "accentColor": "emerald",
            "uiDensity": "",
            "moduleOrder": ["system", "system", "from-the-future"],
        }));
        assert_eq!(settings.theme, "auto");
        assert_eq!(settings.accent_color, "emerald");
        assert_eq!(settings.ui_density, "comfortable");
        assert_eq!(settings.module_order, ["home", "system", "from-the-future"]);
    }

    #[test]
    fn keeps_styles_and_names_harmless() {
        let font = |name: &str| parse(json!({ "font": name })).font;
        assert_eq!(font("JetBrains Mono"), "JetBrains Mono");
        for name in ["", "x; color: red", "\"", "url(a)"] {
            assert_eq!(font(name), "system", "{name}");
        }
        let name = |name: &str| parse(json!({ "userName": name })).user_name;
        assert_eq!(name("  Zoë "), "Zoë");
        assert_eq!(name(&"é".repeat(99)).chars().count(), LONGEST_NAME);
        assert_eq!(parse(json!({ "customHue": 725 })).custom_hue, 5);
    }

    #[test]
    fn puts_home_first_in_an_older_file() {
        let old = |default: &str| {
            parse(json!({ "moduleOrder": ["terminal", "now-playing"], "defaultModule": default }))
        };
        assert_eq!(
            old("now-playing").module_order,
            ["home", "terminal", "now-playing"]
        );
        assert_eq!(old("now-playing").default_module, "home");
        assert_eq!(old("system").default_module, "system");
    }

    #[test]
    fn leaves_home_where_it_was_put() {
        let order = json!(["terminal", "home", "now-playing"]);
        let settings = parse(json!({ "moduleOrder": order, "defaultModule": "now-playing" }));
        assert_eq!(json!(settings.module_order), order);
        assert_eq!(settings.default_module, "now-playing");
    }

    #[test]
    fn tells_macos_the_theme() {
        let theme = |theme: &str| parse(json!({ "theme": theme })).native_theme();
        assert_eq!(theme("auto"), None);
        assert_eq!(theme("light"), Some(Theme::Light));
        assert_eq!(theme("dark"), Some(Theme::Dark));
    }

    #[test]
    fn survives_a_restart() {
        let folder = env::temp_dir().join(format!("histone-settings-{}", std::process::id()));
        let path = folder.join("new folder").join(FILE);
        let changed = parse(json!({
            "accentColor": "custom",
            "customHue": 20,
            "font": "Menlo",
            "userName": "Zoë",
            "homePicture": "still",
            "cursorStyle": "bar",
            "cursorBlink": false,
            "gpuDrawing": false,
            "hideNotModified": true,
            "markErrors": false,
            "notifyWhenDone": false,
            "editor": "VS Code",
            "visorShortcut": "",
            "interfaceZoom": 120,
            "compactSidebar": true,
            "verticalTabs": true,
            "terminalZoom": 120,
            "moduleOrder": ["terminal", "home", "now-playing"],
            "hiddenModules": ["system"],
            "defaultModule": "terminal",
        }));
        Settings::default().write(&path, changed.clone()).unwrap();
        assert_eq!(Settings::default().read(&path).unwrap(), changed);
        fs::remove_dir_all(folder).unwrap();
    }
}
