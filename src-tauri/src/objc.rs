//! The few calls into AppKit that Tauri has no function for.
//!
//! A message with arguments needs its own signature: turn `objc_msgSend` into a function
//! of that type, as its documentation says.

use std::ffi::{c_char, c_void, CStr};
use std::mem::transmute;

pub type Object = *mut c_void;
pub type Selector = *const c_void;

#[link(name = "objc")]
extern "C" {
    fn objc_getClass(name: *const c_char) -> Object;
    fn sel_registerName(name: *const c_char) -> Selector;
    pub fn objc_msgSend();
}

/// Nothing if there is no such class.
pub fn class(name: &CStr) -> Object {
    // SAFETY: It only reads the name.
    unsafe { objc_getClass(name.as_ptr()) }
}

pub fn selector(name: &CStr) -> Selector {
    // SAFETY: It copies the name.
    unsafe { sel_registerName(name.as_ptr()) }
}

/// Sends a message that takes nothing and gives back an object.
///
/// # Safety
/// The receiver has to understand it, and most of AppKit wants the main thread.
pub unsafe fn send(receiver: Object, message: &CStr) -> Object {
    let send: extern "C" fn(Object, Selector) -> Object = transmute(objc_msgSend as *const ());
    send(receiver, selector(message))
}
