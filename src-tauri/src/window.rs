//! Opens the window where it was, and as large as it was.
//!
//! macOS does that by itself for a window with a name: it keeps the frame in the app's
//! preferences, and moves it if the screen it was on is gone.

use std::ffi::{c_char, CStr};
use std::mem::transmute;

use tauri::{App, Manager};

use crate::objc::{class, objc_msgSend, selector, Object, Selector};

const NAME: &CStr = c"main";

/// Call during setup, before the window has been drawn.
pub fn start(app: &App) {
    let window = app.get_webview_window("main");
    let Some(window) = window.and_then(|window| window.ns_window().ok()) else {
        return;
    };
    // SAFETY: On the main thread, with the documented signatures.
    unsafe {
        let text: extern "C" fn(Object, Selector, *const c_char) -> Object =
            transmute(objc_msgSend as *const ());
        let name = text(
            class(c"NSString"),
            selector(c"stringWithUTF8String:"),
            NAME.as_ptr(),
        );
        let set: extern "C" fn(Object, Selector, Object) -> bool =
            transmute(objc_msgSend as *const ());
        // The first time there is none, and the window stays as `tauri.conf.json` says.
        set(window, selector(c"setFrameUsingName:"), name);
        set(window, selector(c"setFrameAutosaveName:"), name);
    }
}
