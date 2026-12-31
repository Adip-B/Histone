//! How busy the graphics chip is.
//!
//! macOS keeps that in the registry of its drivers, where Activity Monitor finds it too.
//! IOKit has a C interface and is part of macOS, so it takes no other library.

use std::ffi::{c_char, c_void, CStr};
use std::ptr::null;

use serde::Serialize;

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub name: String,
    /// `None` for chips that don't say, such as those of Intel.
    pub core_count: Option<i64>,
    pub usage_percent: i64,
    /// Of the Mac's memory, as these chips have none of their own.
    pub memory_bytes: Option<i64>,
}

type Ref = *const c_void;

#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOServiceMatching(name: *const c_char) -> Ref;
    fn IOServiceGetMatchingServices(port: u32, matching: Ref, services: *mut u32) -> i32;
    fn IOIteratorNext(iterator: u32) -> u32;
    fn IOObjectRelease(object: u32) -> i32;
    fn IORegistryEntryCreateCFProperty(entry: u32, key: Ref, allocator: Ref, options: u32) -> Ref;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithCString(allocator: Ref, text: *const c_char, encoding: u32) -> Ref;
    fn CFStringGetCString(string: Ref, buffer: *mut c_char, size: isize, encoding: u32) -> u8;
    fn CFDictionaryGetValue(dictionary: Ref, key: Ref) -> Ref;
    fn CFNumberGetValue(number: Ref, kind: isize, value: *mut c_void) -> u8;
    fn CFGetTypeID(object: Ref) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFNumberGetTypeID() -> usize;
    fn CFDictionaryGetTypeID() -> usize;
    fn CFRelease(object: Ref);
}

const UTF8: u32 = 0x0800_0100;
const INT64: isize = 4;

/// Something from CoreFoundation that is ours to release.
struct Owned(Ref);

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: made only from what isn't null and belongs to us.
        unsafe { CFRelease(self.0) }
    }
}

impl Owned {
    fn new(object: Ref) -> Option<Self> {
        (!object.is_null()).then_some(Self(object))
    }

    fn text(text: &CStr) -> Option<Self> {
        // SAFETY: it copies the text.
        Self::new(unsafe { CFStringCreateWithCString(null(), text.as_ptr(), UTF8) })
    }

    fn to_text(&self) -> Option<String> {
        let mut text: [c_char; 128] = [0; 128];
        // SAFETY: the type is checked first. It writes at most `text.len()` bytes and ends
        // them with a zero if it succeeds.
        unsafe {
            let is_read = CFGetTypeID(self.0) == CFStringGetTypeID()
                && CFStringGetCString(self.0, text.as_mut_ptr(), text.len() as isize, UTF8) != 0;
            is_read.then(|| CStr::from_ptr(text.as_ptr()).to_string_lossy().into_owned())
        }
    }

    /// The number under `key`, if this is a dictionary that has one there.
    fn number_at(&self, key: &CStr) -> Option<i64> {
        let key = Self::text(key)?;
        // SAFETY: the type is checked first. The value belongs to the dictionary.
        unsafe {
            if CFGetTypeID(self.0) != CFDictionaryGetTypeID() {
                return None;
            }
            to_number(CFDictionaryGetValue(self.0, key.0))
        }
    }
}

/// # Safety
/// `object` is null or belongs to CoreFoundation and still exists.
unsafe fn to_number(object: Ref) -> Option<i64> {
    if object.is_null() || CFGetTypeID(object) != CFNumberGetTypeID() {
        return None;
    }
    let mut value = 0i64;
    (CFNumberGetValue(object, INT64, (&raw mut value).cast()) != 0).then_some(value)
}

/// A driver in the registry.
struct Driver(u32);

impl Drop for Driver {
    fn drop(&mut self) {
        // SAFETY: it came from the iterator, which left it to us.
        unsafe { IOObjectRelease(self.0) };
    }
}

impl Driver {
    fn property(&self, key: &CStr) -> Option<Owned> {
        let key = Owned::text(key)?;
        // SAFETY: gives back a copy, or null.
        Owned::new(unsafe { IORegistryEntryCreateCFProperty(self.0, key.0, null(), 0) })
    }

    fn all() -> Vec<Self> {
        let mut services = 0;
        // SAFETY: the matching dictionary is used up by the call, whatever comes of it.
        let status = unsafe {
            IOServiceGetMatchingServices(
                0,
                IOServiceMatching(c"IOAccelerator".as_ptr()),
                &mut services,
            )
        };
        if status != 0 {
            return Vec::new();
        }
        let services = Driver(services);
        // SAFETY: zero is the end.
        std::iter::from_fn(|| Some(unsafe { IOIteratorNext(services.0) }).filter(|&id| id != 0))
            .map(Driver)
            .collect()
    }
}

/// Finds the drivers once, as they stay the same, and asks them each time.
#[derive(Default)]
pub struct Gpus(Option<Vec<Driver>>);

impl Gpus {
    /// The busiest one, as some Macs have two. `None` in a virtual machine without any.
    pub fn read(&mut self) -> Option<Gpu> {
        let drivers = self.0.get_or_insert_with(Driver::all);
        drivers
            .iter()
            .filter_map(read)
            .max_by_key(|gpu| gpu.usage_percent)
    }
}

fn read(driver: &Driver) -> Option<Gpu> {
    let now = driver.property(c"PerformanceStatistics")?;
    let usage = now.number_at(c"Device Utilization %")?;
    Some(Gpu {
        name: driver
            .property(c"model")
            .and_then(|name| name.to_text())
            .unwrap_or_else(|| "GPU".into()),
        // SAFETY: just made, and released only afterwards.
        core_count: driver
            .property(c"gpu-core-count")
            .and_then(|count| unsafe { to_number(count.0) }),
        usage_percent: usage.clamp(0, 100),
        memory_bytes: now.number_at(c"In use system memory"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn describes_this_mac() {
        let mut gpus = Gpus::default();
        // Macs that run tests in the cloud may have none.
        let Some(gpu) = gpus.read() else { return };
        assert!(!gpu.name.is_empty());
        assert!((0..=100).contains(&gpu.usage_percent));
        assert!(gpu.core_count.is_none_or(|count| count > 0));
        assert!(gpus.read().is_some(), "the drivers can be asked again");
    }

    #[test]
    fn copes_with_other_types() {
        let text = Owned::text(c"M4").unwrap();
        assert_eq!(text.to_text().as_deref(), Some("M4"));
        assert_eq!(text.number_at(c"cores"), None);
        // SAFETY: `text` still exists.
        assert_eq!(unsafe { to_number(text.0) }, None);
        // SAFETY: null is allowed.
        assert_eq!(unsafe { to_number(null()) }, None);
    }
}
