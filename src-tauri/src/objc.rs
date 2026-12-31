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
    fn class_getSuperclass(class: Object) -> Object;
    fn class_getMethodImplementation(class: Object, name: Selector) -> *const ();
    fn class_addMethod(
        class: Object,
        name: Selector,
        method: *const (),
        types: *const c_char,
    ) -> bool;
    pub fn objc_msgSend();
    /// For messages that give back something large.
    #[cfg(target_arch = "x86_64")]
    pub fn objc_msgSend_stret();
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

/// Teaches the class of an object a message. Does nothing if it has its own answer.
///
/// # Safety
/// `types` has to describe `method`, which takes the object and the selector first.
pub unsafe fn add_method(object: Object, message: &CStr, method: *const (), types: &CStr) {
    class_addMethod(
        send(object, c"class"),
        selector(message),
        method,
        types.as_ptr(),
    );
}

/// What the class above that of an object does with a message.
///
/// While something observes an object, macOS puts a class of its own in between. The
/// object itself still names the usual one, or a method from `add_method` would find
/// itself here, again and again.
///
/// # Safety
/// The object has to exist.
pub unsafe fn inherited(object: Object, message: Selector) -> *const () {
    class_getMethodImplementation(class_getSuperclass(send(object, c"class")), message)
}

/// Sends a message that takes nothing and gives back an object.
///
/// # Safety
/// The receiver has to understand it, and most of AppKit wants the main thread.
pub unsafe fn send(receiver: Object, message: &CStr) -> Object {
    let send: extern "C" fn(Object, Selector) -> Object = transmute(objc_msgSend as *const ());
    send(receiver, selector(message))
}
