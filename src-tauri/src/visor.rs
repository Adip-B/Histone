//! The visor: a shortcut that works in every app makes Histone's window slide down from
//! the top of the screen, and up again.
//!
//! It is the same window as always, because its page holds the terminals. So its old
//! place is kept and given back to it when the visor goes.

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

/// From <AppKit/NSWindow.h>.
const FULL_SCREEN: usize = 1 << 14;
const MOVE_TO_ACTIVE_SPACE: usize = 1 << 1;
const BESIDE_FULL_SCREEN: usize = 1 << 8;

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
}

// AppKit is only for the main thread, and so is this.
thread_local! {
    static BEFORE: Cell<Option<Before>> = const { Cell::new(None) };
    /// On its way up.
    static IS_LEAVING: Cell<bool> = const { Cell::new(false) };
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

/// The visor goes when the user turns to another app.
pub fn lost_focus(app: &AppHandle) {
    // SAFETY: Window events come on the main thread.
    let is_active = unsafe { ask(application(), c"isActive") };
    if BEFORE.get().is_some() && !is_active {
        slide_up(app);
    }
}

fn slide_down(app: &AppHandle) {
    let Some(window) = window::handle(app) else {
        return;
    };
    // SAFETY: On the main thread, with the documented signatures.
    unsafe {
        let number: extern "C" fn(Object, Selector) -> usize = transmute(objc_msgSend as *const ());
        if number(window, selector(c"styleMask")) & FULL_SCREEN != 0 {
            // It can't leave its own space. So it only comes and goes.
            if ask(application(), c"isActive") {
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
        let is_hidden = ask(application(), c"isHidden");
        BEFORE.set(Some(Before {
            frame: rect(window, c"frame"),
            behavior,
            was_visible: ask(window, c"isVisible") && !is_hidden,
        }));
        window::keep_frame(window, false);
        allow_any_place(window);
        set_number(
            window,
            c"setCollectionBehavior:",
            behavior | MOVE_TO_ACTIVE_SPACE | BESIDE_FULL_SCREEN,
        );
        give(window, c"orderOut:", std::ptr::null_mut());
        place(window, above);
        let _ = app.emit(DOWN_EVENT, ());
        show_window(app);
        glide(window, below);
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
        glide(window, above);
    }
    let handle = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_secs_f64(SECONDS + 0.02));
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || put_back(&app));
    });
}

/// Gives the window its old place while nobody can see it.
fn put_back(app: &AppHandle) {
    IS_LEAVING.set(false);
    let (Some(before), Some(window)) = (BEFORE.take(), window::handle(app)) else {
        return;
    };
    // Also hands the keyboard back to the app that had it.
    let _ = app.hide();
    // SAFETY: On the main thread, with the documented signatures.
    unsafe {
        set_number(window, c"setCollectionBehavior:", before.behavior);
        place(window, before.frame);
        window::keep_frame(window, true);
        if before.was_visible {
            send(application(), c"unhideWithoutActivation");
        }
    }
    let _ = app.emit(UP_EVENT, ());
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

/// Moves it there without drawing its content again.
unsafe fn glide(window: Object, frame: Rect) {
    let context = class(c"NSAnimationContext");
    send(context, c"beginGrouping");
    let set: extern "C" fn(Object, Selector, f64) = transmute(objc_msgSend as *const ());
    let workspace = send(class(c"NSWorkspace"), c"sharedWorkspace");
    let is_calm = ask(workspace, c"accessibilityDisplayShouldReduceMotion");
    set(
        send(context, c"currentContext"),
        selector(c"setDuration:"),
        if is_calm { 0.0 } else { SECONDS },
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
}
