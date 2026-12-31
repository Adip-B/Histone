//! The visor: a shortcut that works in every app makes Histone's window slide down from
//! the top of the screen, and up again.
//!
//! It is the same window as always, because its page holds the terminals. So its old
//! place is kept, and `leave` gives it back however the visor ends: with the shortcut,
//! by turning to another app, by closing or hiding the window, with a click on the Dock
//! icon, or because Histone has to ask something.

use std::cell::Cell;
use std::ffi::CStr;
use std::mem::transmute;
use std::sync::{Mutex, PoisonError};
use std::thread;
use std::time::Duration;

use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Emitter, Wry};
use tauri_plugin_global_shortcut::{Builder, GlobalShortcutExt, ShortcutState};

use crate::objc::{add_method, class, inherited, objc_msgSend, selector, send, Object, Selector};
use crate::{show_window, window};

const DOWN_EVENT: &str = "visor:down";
const UP_EVENT: &str = "visor:up";
const SECONDS: f64 = 0.16;
/// Of the screen, until the user makes it higher or lower.
const HEIGHT: f64 = 0.5;
/// So long after the window, the app knows as well that it isn't in front. Hiding it
/// takes as long.
const SETTLE: f64 = 0.06;

/// From <AppKit/NSWindow.h>.
const FULL_SCREEN: usize = 1 << 14;
const MOVE_TO_ACTIVE_SPACE: usize = 1 << 1;
const WITH_FULL_SCREEN: usize = 1 << 7;
const BESIDE_FULL_SCREEN: usize = 1 << 8;
/// The yellow and the green button.
const OTHER_BUTTONS: [usize; 2] = [1, 2];

#[derive(Clone, Copy, Debug, Default, PartialEq)]
#[repr(C)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// How the window was before.
#[derive(Clone, Copy)]
struct Before {
    frame: Rect,
    behavior: usize,
    was_visible: bool,
    /// Histone itself was in front.
    was_active: bool,
    /// The process of the app that was in front.
    front: i32,
}

/// What becomes of the window once it has slid up.
#[derive(Debug, PartialEq)]
enum After {
    /// Back in its place, in front as before.
    Stay,
    /// Back in its place, behind the app that is in front now.
    Behind,
    /// The same, but the app that was in front has to get the keyboard first.
    HandBack,
    /// Out of sight until Histone is opened again.
    Hide,
}

impl Before {
    fn after(&self, is_active: bool) -> After {
        match (self.was_visible, is_active) {
            (false, _) => After::Hide,
            (true, false) => After::Behind,
            (true, true) if self.was_active => After::Stay,
            (true, true) => After::HandBack,
        }
    }
}

// AppKit is only for the main thread, and so is this.
thread_local! {
    /// Set as long as the window is a visor.
    static BEFORE: Cell<Option<Before>> = const { Cell::new(None) };
    /// On its way up.
    static IS_LEAVING: Cell<bool> = const { Cell::new(false) };
    /// Counts the visors, so that what was planned for one doesn't end the next.
    static TURN: Cell<u32> = const { Cell::new(0) };
    static SHARE: Cell<f64> = const { Cell::new(HEIGHT) };
}

/// The shortcut in use, and why it doesn't work, if it doesn't.
static SHORTCUT: Mutex<(String, Option<String>)> = Mutex::new((String::new(), None));

pub fn plugin() -> TauriPlugin<Wry> {
    Builder::new()
        .with_handler(|app, _, event| {
            if event.state == ShortcutState::Pressed {
                visor_toggle(app.clone());
            }
        })
        .build()
}

/// Such as "Alt+Backquote". Nothing turns it off.
pub fn set_shortcut(app: &AppHandle, shortcut: &str) {
    let mut current = SHORTCUT.lock().unwrap_or_else(PoisonError::into_inner);
    if current.0 == shortcut {
        return;
    }
    let shortcuts = app.global_shortcut();
    let _ = shortcuts.unregister_all();
    let result = if shortcut.is_empty() {
        // Without it, the visor would have lost its way out.
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || leave(&handle));
        Ok(())
    } else {
        shortcuts.register(shortcut)
    };
    let problem = result.err().map(|error| error.to_string());
    *current = (shortcut.into(), problem);
}

/// Why the shortcut in the settings doesn't work, if it doesn't.
#[tauri::command(async)]
pub fn visor_problem() -> Option<String> {
    let current = SHORTCUT.lock().unwrap_or_else(PoisonError::into_inner);
    current.1.clone()
}

#[tauri::command(async)]
pub fn visor_toggle(app: AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if BEFORE.get().is_some() {
            slide_up(&handle);
        } else {
            slide_down(&handle);
        }
    });
}

/// Turns the visor back into the window it was, and leaves that in front.
#[tauri::command(async)]
pub fn visor_leave(app: AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        leave(&handle);
        show_window(&handle);
    });
}

/// The window is no visor any more, at once and wherever it was. It has its old place,
/// but isn't shown or hidden. Does nothing if there is no visor.
pub fn leave(app: &AppHandle) {
    let Some(before) = BEFORE.take() else {
        return;
    };
    IS_LEAVING.set(false);
    TURN.set(TURN.get() + 1);
    if let Some(window) = window::handle(app) {
        // SAFETY: On the main thread, with the documented signatures.
        unsafe {
            set_number(window, c"setCollectionBehavior:", before.behavior);
            show_buttons(window, true);
            // Ends the slide, which would go on moving it.
            glide(window, before.frame, 0.0);
            place(window, before.frame);
            window::keep_frame(window, true);
        }
    }
    let _ = app.emit(UP_EVENT, ());
}

/// The red button closes the visor, and Histone with it. Says whether there was one.
pub fn close(app: &AppHandle) -> bool {
    let Some(before) = BEFORE.get() else {
        return false;
    };
    BEFORE.set(Some(Before {
        was_visible: false,
        ..before
    }));
    slide_up(app);
    true
}

/// The visor goes when the user turns to another app, or hides or minimizes it.
pub fn lost_focus(app: &AppHandle) {
    if BEFORE.get().is_none() {
        return;
    }
    // The window hears of it before the app does.
    later(app, SETTLE, |app| {
        let Some(window) = window::handle(app) else {
            return;
        };
        // SAFETY: On the main thread, with the documented signatures.
        let (is_active, is_seen) = unsafe {
            let application = application();
            (
                ask(application, c"isActive"),
                ask(window, c"isVisible") && !ask(application, c"isHidden"),
            )
        };
        if !is_seen {
            leave(app);
        } else if !is_active {
            slide_up(app);
        }
    });
}

/// Runs it on the main thread, unless this visor has ended by then.
fn later(app: &AppHandle, seconds: f64, run: fn(&AppHandle)) {
    let turn = TURN.get();
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_secs_f64(seconds));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if TURN.get() == turn && BEFORE.get().is_some() {
                run(&handle);
            }
        });
    });
}

fn slide_down(app: &AppHandle) {
    let Some(window) = window::handle(app) else {
        return;
    };
    // SAFETY: On the main thread, with the documented signatures.
    unsafe {
        let number: extern "C" fn(Object, Selector) -> usize = transmute(objc_msgSend as *const ());
        let application = application();
        let was_active = ask(application, c"isActive");
        if number(window, selector(c"styleMask")) & FULL_SCREEN != 0 {
            // It can't leave its own space. So it only comes and goes.
            if was_active {
                let _ = app.hide();
            } else {
                show_window(app);
            }
            return;
        }
        // The screen of the app in front, below the menu bar and beside the Dock.
        let screen = send(class(c"NSScreen"), c"mainScreen");
        if screen.is_null() {
            return;
        }
        let room = rect(screen, c"visibleFrame");
        let (above, below) = places(room, SHARE.get());

        let behavior = number(window, selector(c"collectionBehavior"));
        BEFORE.set(Some(Before {
            frame: rect(window, c"frame"),
            behavior,
            was_visible: ask(window, c"isVisible") && !ask(application, c"isHidden"),
            was_active,
            front: process(send(workspace(), c"frontmostApplication")),
        }));
        TURN.set(TURN.get() + 1);
        window::keep_frame(window, false);
        allow_any_place(window);
        set_number(
            window,
            c"setCollectionBehavior:",
            behavior & !WITH_FULL_SCREEN | MOVE_TO_ACTIVE_SPACE | BESIDE_FULL_SCREEN,
        );
        show_buttons(window, false);
        give(window, c"orderOut:", std::ptr::null_mut());
        place(window, above);
        let _ = app.emit(DOWN_EVENT, ());
        show_window(app);
        glide(window, below, SECONDS);
    }
}

fn slide_up(app: &AppHandle) {
    let Some(window) = window::handle(app).filter(|_| !IS_LEAVING.get()) else {
        return;
    };
    IS_LEAVING.set(true);
    // SAFETY: On the main thread, with the documented signatures.
    unsafe {
        let frame = rect(window, c"frame");
        let screen = send(window, c"screen");
        if !screen.is_null() {
            let room = rect(screen, c"visibleFrame");
            // For the next time, if the user has changed its height.
            SHARE.set((frame.height / room.height).clamp(0.2, 1.0));
        }
        let above = Rect {
            y: frame.y + frame.height,
            ..frame
        };
        glide(window, above, SECONDS);
    }
    later(app, SECONDS + 0.02, put_back);
}

/// Gives the window its old place while nobody can see it.
fn put_back(app: &AppHandle) {
    let (Some(before), Some(window)) = (BEFORE.get(), window::handle(app)) else {
        return;
    };
    // SAFETY: On the main thread, with the documented signatures.
    unsafe {
        let application = application();
        match before.after(ask(application, c"isActive")) {
            After::Stay => leave(app),
            // First to the back, so that it doesn't flash up over the other windows.
            After::Behind => {
                give(window, c"orderBack:", std::ptr::null_mut());
                leave(app);
            }
            After::HandBack => {
                give(window, c"orderBack:", std::ptr::null_mut());
                leave(app);
                activate(before.front);
            }
            // If it moved before macOS has hidden it, that would show it again.
            After::Hide => {
                let _ = app.hide();
                later(app, SETTLE, leave);
            }
        }
    }
}

/// Out of sight above the room there is, and at the top of it.
fn places(room: Rect, share: f64) -> (Rect, Rect) {
    let height = (room.height * share).round();
    let below = Rect {
        y: room.y + room.height - height,
        height,
        ..room
    };
    let above = Rect {
        y: room.y + room.height,
        ..below
    };
    (above, below)
}

// ---------------------------------------------------------------------------
// AppKit
// ---------------------------------------------------------------------------

/// macOS moves windows with a title bar back below the menu bar. Not while the visor
/// slides.
unsafe fn allow_any_place(window: Object) {
    type Constrain = extern "C" fn(Object, Selector, Rect, Object) -> Rect;

    const NAME: &CStr = c"constrainFrameRect:toScreen:";
    const TYPES: &CStr = c"{CGRect={CGPoint=dd}{CGSize=dd}}@:{CGRect={CGPoint=dd}{CGSize=dd}}@";

    extern "C" fn constrain(window: Object, name: Selector, frame: Rect, screen: Object) -> Rect {
        if BEFORE.get().is_some() {
            return frame;
        }
        // SAFETY: What the class of the window would have done without this method,
        // which has the same signature.
        unsafe {
            let usual: Constrain = transmute(inherited(window, name));
            usual(window, name, frame, screen)
        }
    }
    let method: Constrain = constrain;
    add_method(window, NAME, method as *const (), TYPES);
}

unsafe fn workspace() -> Object {
    send(class(c"NSWorkspace"), c"sharedWorkspace")
}

/// Of an NSRunningApplication. Without one, no process has this number.
unsafe fn process(app: Object) -> i32 {
    if app.is_null() {
        return -1;
    }
    let read: extern "C" fn(Object, Selector) -> i32 = transmute(objc_msgSend as *const ());
    read(app, selector(c"processIdentifier"))
}

/// Puts another app in front, if it is still there.
unsafe fn activate(process: i32) {
    let find: extern "C" fn(Object, Selector, i32) -> Object = transmute(objc_msgSend as *const ());
    let name = selector(c"runningApplicationWithProcessIdentifier:");
    let other = find(class(c"NSRunningApplication"), name, process);
    if other.is_null() {
        return;
    }
    // Since macOS 14, an app only gets to the front if the one in front agrees.
    let yields = c"yieldActivationToApplication:";
    let understands: extern "C" fn(Object, Selector, Selector) -> bool =
        transmute(objc_msgSend as *const ());
    if understands(
        application(),
        selector(c"respondsToSelector:"),
        selector(yields),
    ) {
        give(application(), yields, other);
    }
    let activate: extern "C" fn(Object, Selector, usize) -> bool =
        transmute(objc_msgSend as *const ());
    activate(other, selector(c"activateWithOptions:"), 0);
}

unsafe fn application() -> Object {
    send(class(c"NSApplication"), c"sharedApplication")
}

unsafe fn ask(receiver: Object, message: &CStr) -> bool {
    let ask: extern "C" fn(Object, Selector) -> bool = transmute(objc_msgSend as *const ());
    ask(receiver, selector(message))
}

unsafe fn give(receiver: Object, message: &CStr, object: Object) {
    let give: extern "C" fn(Object, Selector, Object) = transmute(objc_msgSend as *const ());
    give(receiver, selector(message), object);
}

unsafe fn set_number(receiver: Object, message: &CStr, number: usize) {
    let set: extern "C" fn(Object, Selector, usize) = transmute(objc_msgSend as *const ());
    set(receiver, selector(message), number);
}

unsafe fn rect(receiver: Object, message: &CStr) -> Rect {
    // On Intel, what is too large for the registers comes back another way.
    #[cfg(target_arch = "x86_64")]
    use crate::objc::objc_msgSend_stret as message_send;
    #[cfg(not(target_arch = "x86_64"))]
    use objc_msgSend as message_send;
    let read: extern "C" fn(Object, Selector) -> Rect = transmute(message_send as *const ());
    read(receiver, selector(message))
}

unsafe fn place(window: Object, frame: Rect) {
    let set: extern "C" fn(Object, Selector, Rect, bool) = transmute(objc_msgSend as *const ());
    set(window, selector(c"setFrame:display:"), frame, true);
}

/// In the visor there is only the red one: it can't be minimized or fill the screen.
unsafe fn show_buttons(window: Object, is_wanted: bool) {
    let button: extern "C" fn(Object, Selector, usize) -> Object =
        transmute(objc_msgSend as *const ());
    let hide: extern "C" fn(Object, Selector, bool) = transmute(objc_msgSend as *const ());
    for kind in OTHER_BUTTONS {
        let button = button(window, selector(c"standardWindowButton:"), kind);
        hide(button, selector(c"setHidden:"), !is_wanted);
    }
}

/// Moves it there without drawing its content again.
unsafe fn glide(window: Object, frame: Rect, seconds: f64) {
    let context = class(c"NSAnimationContext");
    send(context, c"beginGrouping");
    let set: extern "C" fn(Object, Selector, f64) = transmute(objc_msgSend as *const ());
    let is_calm = ask(workspace(), c"accessibilityDisplayShouldReduceMotion");
    set(
        send(context, c"currentContext"),
        selector(c"setDuration:"),
        if is_calm { 0.0 } else { seconds },
    );
    place(send(window, c"animator"), frame);
    send(context, c"endGrouping");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn starts_right_above_the_place_it_slides_to() {
        // A second screen to the left, with a menu bar and a Dock.
        let room = Rect {
            x: -1470.0,
            y: 116.0,
            width: 1470.0,
            height: 807.0,
        };
        let (above, below) = places(room, HEIGHT);
        assert_eq!(
            (below.x, below.width, below.height),
            (-1470.0, 1470.0, 404.0)
        );
        assert_eq!(below.y + below.height, 923.0);
        assert_eq!(above.y, 923.0);
        assert_eq!(above.height, below.height);
        assert_eq!(places(room, 1.0).1, room);
    }

    #[test]
    fn leaves_the_window_as_it_was() {
        let after = |was_visible, was_active, is_active| {
            let before = Before {
                frame: Rect::default(),
                behavior: 0,
                was_visible,
                was_active,
                front: 0,
            };
            before.after(is_active)
        };
        // Called over another app, and sent away with the shortcut.
        assert_eq!(after(true, false, true), After::HandBack);
        // The user went on to another app.
        assert_eq!(after(true, false, false), After::Behind);
        assert_eq!(after(true, true, false), After::Behind);
        // Tried out from the settings: there is no other app to go back to.
        assert_eq!(after(true, true, true), After::Stay);
        // Histone was hidden before, or its red button was pressed.
        assert_eq!(after(false, false, true), After::Hide);
        assert_eq!(after(false, true, false), After::Hide);
    }
}
