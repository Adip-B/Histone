//! Opens the window where it was, and as large as it was.
//!
//! macOS does that by itself for a window with a name: it keeps the frame in the app's
//! preferences, and moves it if the screen it was on is gone.

use std::ffi::{c_char, CStr};
use std::mem::transmute;

use tauri::{App, AppHandle, Manager};

use crate::objc::{class, objc_msgSend, selector, send, Object, Selector};

const NAME: &CStr = c"main";
/// What WebKit calls its limit of 60 pictures a second.
const LIMIT: &CStr = c"PreferPageRenderingUpdatesNear60FPSEnabled";

/// Call during setup, before the window has been drawn.
pub fn start(app: &App) {
    if let Some(window) = handle(app.handle()) {
        // SAFETY: On the main thread, with the documented signatures.
        unsafe {
            // The first time there is none, and the window stays as `tauri.conf.json` says.
            let set: extern "C" fn(Object, Selector, Object) -> bool =
                transmute(objc_msgSend as *const ());
            set(window, selector(c"setFrameUsingName:"), string(NAME));
            keep_frame(window, true);
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        // SAFETY: Tauri runs it on the main thread with a WKWebView.
        let _ = window.with_webview(|webview| unsafe { draw_at_full_speed(webview.inner()) });
    }
}

/// The window as AppKit knows it. Only for the main thread.
pub fn handle(app: &AppHandle) -> Option<Object> {
    app.get_webview_window("main")?.ns_window().ok()
}

/// Whether macOS remembers where the window is.
///
/// # Safety
/// Needs the main thread and a window.
pub unsafe fn keep_frame(window: Object, is_wanted: bool) {
    let set: extern "C" fn(Object, Selector, Object) -> bool = transmute(objc_msgSend as *const ());
    let name = if is_wanted { NAME } else { c"" };
    set(window, selector(c"setFrameAutosaveName:"), string(name));
}

/// Screens with 120 Hz get as many pictures of the page, for smooth scrolling. There is
/// no public way to ask for that, so nothing happens if WebKit has changed.
///
/// # Safety
/// Needs the main thread and a WKWebView.
unsafe fn draw_at_full_speed(webview: Object) {
    let understands: extern "C" fn(Object, Selector, Selector) -> bool =
        transmute(objc_msgSend as *const ());
    let responds = selector(c"respondsToSelector:");
    let preferences = send(send(webview, c"configuration"), c"preferences");
    let class = class(c"WKPreferences");
    let set_enabled = selector(c"_setEnabled:forFeature:");
    if !understands(class, responds, selector(c"_features"))
        || !understands(preferences, responds, set_enabled)
    {
        return;
    }
    let features = send(class, c"_features");
    let count: extern "C" fn(Object, Selector) -> usize = transmute(objc_msgSend as *const ());
    let at: extern "C" fn(Object, Selector, usize) -> Object = transmute(objc_msgSend as *const ());
    let is_equal: extern "C" fn(Object, Selector, Object) -> bool =
        transmute(objc_msgSend as *const ());
    let limit = string(LIMIT);
    for index in 0..count(features, selector(c"count")) {
        let feature = at(features, selector(c"objectAtIndex:"), index);
        if is_equal(limit, selector(c"isEqualToString:"), send(feature, c"key")) {
            let set: extern "C" fn(Object, Selector, bool, Object) =
                transmute(objc_msgSend as *const ());
            set(preferences, set_enabled, false, feature);
            return;
        }
    }
}

/// # Safety
/// Needs an autorelease pool, which the main thread always has.
unsafe fn string(text: &CStr) -> Object {
    let make: extern "C" fn(Object, Selector, *const c_char) -> Object =
        transmute(objc_msgSend as *const ());
    make(
        class(c"NSString"),
        selector(c"stringWithUTF8String:"),
        text.as_ptr(),
    )
}
