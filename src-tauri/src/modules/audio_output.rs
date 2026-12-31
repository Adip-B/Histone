//! The speakers and headphones sound can go to, and which one it goes to.
//!
//! This is the output of the whole Mac, the same as in Control Center. CoreAudio is
//! part of macOS and has a C interface, so it takes no other library.

use std::ffi::{c_char, c_void, CStr};
use std::mem::size_of;
use std::ptr::null;
use std::sync::OnceLock;

use serde::Serialize;
use tauri::{AppHandle, Emitter};

/// Sent without a payload when a device comes, goes or is chosen, here or elsewhere.
const CHANGED: &str = "audio-output:changed";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutput {
    id: u32,
    name: String,
    is_current: bool,
}

/* ------------------------------------------------------------- CoreAudio */

#[repr(C)]
struct Address {
    selector: u32,
    scope: u32,
    element: u32,
}

type Listener = extern "C" fn(u32, u32, *const Address, *mut c_void) -> i32;

#[link(name = "CoreAudio", kind = "framework")]
extern "C" {
    fn AudioObjectGetPropertyDataSize(
        object: u32,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
    ) -> i32;
    fn AudioObjectGetPropertyData(
        object: u32,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: *mut u32,
        data: *mut c_void,
    ) -> i32;
    fn AudioObjectSetPropertyData(
        object: u32,
        address: *const Address,
        qualifier_size: u32,
        qualifier: *const c_void,
        size: u32,
        data: *const c_void,
    ) -> i32;
    fn AudioObjectAddPropertyListener(
        object: u32,
        address: *const Address,
        listener: Listener,
        data: *mut c_void,
    ) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringGetCString(
        string: *const c_void,
        buffer: *mut c_char,
        size: isize,
        encoding: u32,
    ) -> u8;
    fn CFRelease(object: *const c_void);
}

/// The object that stands for the Mac's audio as a whole.
const SYSTEM: u32 = 1;
const UTF8: u32 = 0x0800_0100;

const DEVICES: Address = everywhere(b"dev#");
const CURRENT: Address = everywhere(b"dOut");
const NAME: Address = everywhere(b"lnam");
/// Whether sound can be sent to it. Says no for microphones and for devices that
/// apps create for themselves.
const CAN_BE_CURRENT: Address = Address {
    selector: u32::from_be_bytes(*b"dflt"),
    scope: u32::from_be_bytes(*b"outp"),
    element: 0,
};

const fn everywhere(selector: &[u8; 4]) -> Address {
    Address {
        selector: u32::from_be_bytes(*selector),
        scope: u32::from_be_bytes(*b"glob"),
        element: 0,
    }
}

/// A property that is a single number.
fn number(object: u32, address: &Address) -> Option<u32> {
    let mut value = 0u32;
    let mut size = size_of::<u32>() as u32;
    // SAFETY: `size` is the room at `value`, and CoreAudio writes no more than that.
    let status = unsafe {
        AudioObjectGetPropertyData(
            object,
            address,
            0,
            null(),
            &mut size,
            (&raw mut value).cast(),
        )
    };
    (status == 0).then_some(value)
}

fn devices() -> Option<Vec<u32>> {
    let mut size = 0u32;
    // SAFETY: only writes the size.
    let status = unsafe { AudioObjectGetPropertyDataSize(SYSTEM, &DEVICES, 0, null(), &mut size) };
    if status != 0 {
        return None;
    }
    let mut ids = vec![0u32; size as usize / size_of::<u32>()];
    size = (ids.len() * size_of::<u32>()) as u32;
    // SAFETY: as in `number`. If devices came in between, those that fit are written.
    let status = unsafe {
        AudioObjectGetPropertyData(
            SYSTEM,
            &DEVICES,
            0,
            null(),
            &mut size,
            ids.as_mut_ptr().cast(),
        )
    };
    ids.truncate(size as usize / size_of::<u32>());
    (status == 0).then_some(ids)
}

fn name(device: u32) -> Option<String> {
    let mut string: *const c_void = null();
    let mut size = size_of::<*const c_void>() as u32;
    // SAFETY: the property is a CFString, which is ours to release.
    let status = unsafe {
        AudioObjectGetPropertyData(
            device,
            &NAME,
            0,
            null(),
            &mut size,
            (&raw mut string).cast(),
        )
    };
    if status != 0 || string.is_null() {
        return None;
    }
    let mut text: [c_char; 256] = [0; 256];
    // SAFETY: writes at most `text.len()` bytes and ends them with a zero if it succeeds.
    unsafe {
        let is_read = CFStringGetCString(string, text.as_mut_ptr(), text.len() as isize, UTF8) != 0;
        CFRelease(string);
        is_read.then(|| CStr::from_ptr(text.as_ptr()).to_string_lossy().into_owned())
    }
}

/* -------------------------------------------------------------- Commands */

/// Tells the page about changes, so that it never has to ask again and again.
pub fn start(app: &AppHandle) {
    static APP: OnceLock<AppHandle> = OnceLock::new();

    extern "C" fn changed(_: u32, _: u32, _: *const Address, _: *mut c_void) -> i32 {
        if let Some(app) = APP.get() {
            let _ = app.emit(CHANGED, ());
        }
        0
    }

    if APP.set(app.clone()).is_ok() {
        for address in [&DEVICES, &CURRENT] {
            // SAFETY: `changed` lives as long as the app and uses none of its arguments.
            // Without it, the list is still right whenever the page asks for it.
            unsafe {
                AudioObjectAddPropertyListener(SYSTEM, address, changed, std::ptr::null_mut())
            };
        }
    }
}

#[tauri::command(async)]
pub fn audio_outputs() -> Result<Vec<AudioOutput>, String> {
    let current = number(SYSTEM, &CURRENT);
    let mut outputs: Vec<_> = devices()
        .ok_or("macOS did not say which speakers there are")?
        .into_iter()
        .filter(|&id| number(id, &CAN_BE_CURRENT) == Some(1))
        .filter_map(|id| {
            Some(AudioOutput {
                id,
                name: name(id)?,
                is_current: Some(id) == current,
            })
        })
        .collect();
    outputs.sort_by_key(|output| output.name.to_lowercase());
    Ok(outputs)
}

#[tauri::command(async)]
pub fn audio_set_output(id: u32) -> Result<(), String> {
    // It may have been unplugged since the list was drawn.
    if !audio_outputs()?.iter().any(|output| output.id == id) {
        return Err("That speaker is no longer connected".into());
    }
    // SAFETY: the property is one number, and that is what is passed.
    let status = unsafe {
        AudioObjectSetPropertyData(
            SYSTEM,
            &CURRENT,
            0,
            null(),
            size_of::<u32>() as u32,
            (&raw const id).cast(),
        )
    };
    match status {
        0 => Ok(()),
        _ => Err(format!("macOS could not switch the speaker ({status})")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Only reads, so that running the tests never moves anyone's sound.
    #[test]
    fn lists_what_this_mac_has() {
        let outputs = audio_outputs().unwrap();
        assert!(outputs.iter().filter(|output| output.is_current).count() <= 1);
        assert!(outputs.iter().all(|output| !output.name.is_empty()));
    }

    #[test]
    fn refuses_a_device_that_is_not_there() {
        assert!(audio_set_output(0).is_err());
        assert!(audio_set_output(u32::MAX).is_err());
    }
}
