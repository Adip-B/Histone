//! Asks before the app quits while something still runs in the Terminal.
//!
//! ⌘Q, the menu and the Dock all go to macOS, which asks only the app's delegate
//! whether now is a good time. The one Tauri sets up has no answer to that, so this
//! gives it one: not yet, if there is something to lose. The page then asks the
//! user, and calls `quit` after a yes.

use std::ffi::{c_char, c_void, CStr};
use std::mem::transmute;
use std::sync::OnceLock;

use tauri::{AppHandle, Emitter, Manager};

use crate::modules::terminal::Terminals;
use crate::show_window;

/// Carries what is running.
const QUIT_EVENT: &str = "terminal:quit";

/// From <AppKit/NSApplication.h>.
const TERMINATE_CANCEL: usize = 0;
const TERMINATE_NOW: usize = 1;
/// `kAEQuitReason`, which only comes with a logout, restart or shutdown.
const QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

type Object = *mut c_void;
type Selector = *const c_void;
type ShouldTerminate = extern "C" fn(Object, Selector, Object) -> usize;

#[link(name = "objc")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> Object;
    fn object_getClass(object: Object) -> Object;
    fn sel_registerName(name: *const c_char) -> Selector;
    fn class_addMethod(
        class: Object,
        name: Selector,
        method: ShouldTerminate,
        types: *const c_char,
    ) -> bool;
    fn objc_msgSend();
}

static APP: OnceLock<AppHandle> = OnceLock::new();

/// Call once, on the main thread, when the app is up.
pub fn start(app: &AppHandle) {
    if APP.set(app.clone()).is_err() {
        return;
    }
    // SAFETY: These are the documented signatures, and the type string describes
    // `ShouldTerminate`: an unsigned number from self, the selector and an object.
    unsafe {
        let application = send(
            objc_getClass(c"NSApplication".as_ptr()),
            c"sharedApplication",
        );
        let delegate = send(application, c"delegate");
        if delegate.is_null() {
            return;
        }
        class_addMethod(
            object_getClass(delegate),
            sel_registerName(c"applicationShouldTerminate:".as_ptr()),
            should_terminate,
            c"Q@:@".as_ptr(),
        );
    }
}

extern "C" fn should_terminate(_: Object, _: Selector, _: Object) -> usize {
    let Some(app) = APP.get() else {
        return TERMINATE_NOW;
    };
    // Whoever turns off their Mac has already been asked by macOS.
    if is_session_ending() {
        return TERMINATE_NOW;
    }
    let running = app.state::<Terminals>().running();
    if running.is_empty() || app.emit(QUIT_EVENT, running).is_err() {
        return TERMINATE_NOW;
    }
    show_window(app);
    TERMINATE_CANCEL
}

fn is_session_ending() -> bool {
    // SAFETY: Called on the main thread. Messages to nothing give back nothing.
    unsafe {
        let manager = send(
            objc_getClass(c"NSAppleEventManager".as_ptr()),
            c"sharedAppleEventManager",
        );
        let event = send(manager, c"currentAppleEvent");
        let read: extern "C" fn(Object, Selector, u32) -> Object =
            transmute(objc_msgSend as *const ());
        let name = sel_registerName(c"attributeDescriptorForKeyword:".as_ptr());
        !read(event, name, QUIT_REASON).is_null()
    }
}

/// Sends a message that takes nothing and gives back an object.
unsafe fn send(receiver: Object, message: &CStr) -> Object {
    let send: extern "C" fn(Object, Selector) -> Object = transmute(objc_msgSend as *const ());
    send(receiver, sel_registerName(message.as_ptr()))
}

/// After the user said yes. Doesn't ask again.
#[tauri::command]
pub fn quit(app: AppHandle) {
    app.exit(0);
}
