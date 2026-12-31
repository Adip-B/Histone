//! Notifications from macOS, for when Histone isn't the app in front.

use std::ffi::CString;
use std::mem::transmute;
use std::sync::atomic::{AtomicU32, Ordering};

use block2::{Block, RcBlock};
use tauri::AppHandle;

use crate::objc::{class, objc_msgSend, selector, send, Object, Selector};

/// From <UserNotifications/UNUserNotificationCenter.h>: a sound, and a banner.
const OPTIONS: usize = 1 << 1 | 1 << 2;

#[link(name = "UserNotifications", kind = "framework")]
extern "C" {}

/// Shows a notification. The first time, macOS asks the user whether Histone may.
/// macOS itself leaves it out while Histone is in front, and brings Histone there on a
/// click.
#[tauri::command]
pub fn notify(app: AppHandle, title: String, text: String) -> Result<(), String> {
    app.run_on_main_thread(move || show(&title, &text))
        .map_err(|error| error.to_string())
}

fn show(title: &str, text: &str) {
    // SAFETY: On the main thread, with the documented signatures. Messages to nothing
    // give back nothing.
    unsafe {
        let bundle = send(class(c"NSBundle"), c"mainBundle");
        // Without an app around it, as with `tauri dev`, there is no center to ask.
        if send(bundle, c"bundleIdentifier").is_null() {
            return;
        }
        let center = send(
            class(c"UNUserNotificationCenter"),
            c"currentNotificationCenter",
        );
        let request = request(title, text);
        if center.is_null() || request.is_null() {
            return;
        }
        // The block outlives this function, and the request with it.
        let request = send(request, c"retain") as usize;
        let center_address = center as usize;
        let answered = RcBlock::new(move |is_allowed: i8, _: Object| {
            let request = request as Object;
            if is_allowed != 0 {
                let add: extern "C" fn(Object, Selector, Object, Object) =
                    transmute(objc_msgSend as *const ());
                add(
                    center_address as Object,
                    selector(c"addNotificationRequest:withCompletionHandler:"),
                    request,
                    std::ptr::null_mut(),
                );
            }
            send(request, c"release");
        });
        let ask: extern "C" fn(Object, Selector, usize, &Block<dyn Fn(i8, Object)>) =
            transmute(objc_msgSend as *const ());
        ask(
            center,
            selector(c"requestAuthorizationWithOptions:completionHandler:"),
            OPTIONS,
            &answered,
        );
    }
}

/// # Safety
/// Only on the main thread.
unsafe fn request(title: &str, text: &str) -> Object {
    static LAST: AtomicU32 = AtomicU32::new(0);
    let set: extern "C" fn(Object, Selector, Object) = transmute(objc_msgSend as *const ());
    let content = send(class(c"UNMutableNotificationContent"), c"new");
    set(content, selector(c"setTitle:"), string(title));
    set(content, selector(c"setBody:"), string(text));
    set(
        content,
        selector(c"setSound:"),
        send(class(c"UNNotificationSound"), c"defaultSound"),
    );
    let number = LAST.fetch_add(1, Ordering::Relaxed);
    let make: extern "C" fn(Object, Selector, Object, Object, Object) -> Object =
        transmute(objc_msgSend as *const ());
    let request = make(
        class(c"UNNotificationRequest"),
        selector(c"requestWithIdentifier:content:trigger:"),
        string(&format!("histone-{number}")),
        content,
        std::ptr::null_mut(),
    );
    send(content, c"release");
    request
}

/// # Safety
/// Needs an autorelease pool, which the main thread always has.
unsafe fn string(text: &str) -> Object {
    let text = CString::new(text.replace('\0', "")).unwrap_or_default();
    let make: extern "C" fn(Object, Selector, *const std::ffi::c_char) -> Object =
        transmute(objc_msgSend as *const ());
    make(
        class(c"NSString"),
        selector(c"stringWithUTF8String:"),
        text.as_ptr(),
    )
}
