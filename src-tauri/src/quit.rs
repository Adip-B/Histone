//! Lets the page save the open terminals before the app quits, and asks the user first
//! if something still runs in one.
//!
//! ⌘Q, the menu and the Dock all go to macOS, which asks only the app's delegate
//! whether now is a good time. The one Tauri sets up has no answer to that, so this
//! gives it one. Without a question, that is "in a moment" and not "no": macOS would
//! take a "no" as the app refusing to quit. Either way, the page calls `quit` when it
//! is done.

use std::ffi::c_char;
use std::mem::transmute;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

use crate::modules::terminal::Terminals;
use crate::objc::{class, objc_msgSend, selector, send, Object, Selector};
use crate::show_window;

/// Carries what is running.
const QUIT_EVENT: &str = "terminal:quit";
/// The app quits after this long even if the page doesn't answer. The page itself takes
/// less.
const PATIENCE: Duration = Duration::from_secs(3);

/// From <AppKit/NSApplication.h>.
const TERMINATE_CANCEL: usize = 0;
const TERMINATE_NOW: usize = 1;
const TERMINATE_LATER: usize = 2;
/// `kAEQuitReason`, which only comes with a logout, restart or shutdown.
const QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

type ShouldTerminate = extern "C" fn(Object, Selector, Object) -> usize;

#[link(name = "objc")]
extern "C" {
    fn object_getClass(object: Object) -> Object;
    fn class_addMethod(
        class: Object,
        name: Selector,
        method: ShouldTerminate,
        types: *const c_char,
    ) -> bool;
}

static APP: OnceLock<AppHandle> = OnceLock::new();
/// Whether macOS has been told "in a moment" and waits for the app.
static IS_AWAITED: AtomicBool = AtomicBool::new(false);

/// Call once, on the main thread, when the app is up.
pub fn start(app: &AppHandle) {
    if APP.set(app.clone()).is_err() {
        return;
    }
    // SAFETY: These are the documented signatures, and the type string describes
    // `ShouldTerminate`: an unsigned number from self, the selector and an object.
    unsafe {
        let application = send(class(c"NSApplication"), c"sharedApplication");
        let delegate = send(application, c"delegate");
        if delegate.is_null() {
            return;
        }
        class_addMethod(
            object_getClass(delegate),
            selector(c"applicationShouldTerminate:"),
            should_terminate,
            c"Q@:@".as_ptr(),
        );
    }
}

extern "C" fn should_terminate(_: Object, _: Selector, _: Object) -> usize {
    let Some(app) = APP.get() else {
        return TERMINATE_NOW;
    };
    let terminals = app.state::<Terminals>();
    if terminals.is_empty() {
        return TERMINATE_NOW;
    }
    // Whoever turns off their Mac has already been asked by macOS.
    let running = if is_session_ending() {
        Vec::new()
    } else {
        terminals.running()
    };
    let has_question = !running.is_empty();
    if app.emit(QUIT_EVENT, running).is_err() {
        return TERMINATE_NOW;
    }
    if has_question {
        show_window(app);
        return TERMINATE_CANCEL;
    }
    IS_AWAITED.store(true, Ordering::Relaxed);
    thread::spawn(|| {
        thread::sleep(PATIENCE);
        let _ = app.run_on_main_thread(|| {
            answer();
        });
    });
    TERMINATE_LATER
}

/// Tells macOS that the app can quit now, if it waits for that. Only on the main thread.
fn answer() -> bool {
    if !IS_AWAITED.swap(false, Ordering::Relaxed) {
        return false;
    }
    // SAFETY: The documented signature. It takes a yes or no and gives back nothing.
    unsafe {
        let application = send(class(c"NSApplication"), c"sharedApplication");
        let reply: extern "C" fn(Object, Selector, bool) = transmute(objc_msgSend as *const ());
        reply(
            application,
            selector(c"replyToApplicationShouldTerminate:"),
            true,
        );
    }
    true
}

fn is_session_ending() -> bool {
    // SAFETY: Called on the main thread. Messages to nothing give back nothing.
    unsafe {
        let manager = send(class(c"NSAppleEventManager"), c"sharedAppleEventManager");
        let event = send(manager, c"currentAppleEvent");
        let read: extern "C" fn(Object, Selector, u32) -> Object =
            transmute(objc_msgSend as *const ());
        !read(
            event,
            selector(c"attributeDescriptorForKeyword:"),
            QUIT_REASON,
        )
        .is_null()
    }
}

/// Once the page is done. Doesn't ask again.
#[tauri::command]
pub fn quit(app: AppHandle) {
    if !answer() {
        app.exit(0);
    }
}
