use std::ffi::c_void;

use raw_window_handle::RawWindowHandle;

use super::contract::PluginWindowError;

/// The pointer a CLAP plugin's GUI extension expects for a window.
///
/// One cast per windowing system, and the set is closed: a platform this does
/// not name cannot host an embedded editor at all, and saying so is better than
/// handing the plugin a pointer of the wrong kind.
pub fn native_editor_handle_ptr(handle: RawWindowHandle) -> Result<*mut c_void, PluginWindowError> {
    match handle {
        RawWindowHandle::AppKit(h) => Ok(h.ns_view.as_ptr()),
        #[cfg(target_os = "windows")]
        RawWindowHandle::Win32(h) => Ok(h.hwnd.get() as *mut c_void),
        RawWindowHandle::Xlib(h) => Ok(h.window as *mut c_void),
        _ => Err(PluginWindowError::UnsupportedPlatform),
    }
}

/// How many bytes Electron's `getNativeWindowHandle()` delivers: Chromium's
/// `AcceleratedWidget`. On Linux that is a 32-bit id on every architecture.
#[cfg(target_os = "linux")]
const NATIVE_HANDLE_BYTES: usize = size_of::<u32>();
/// How many bytes Electron's `getNativeWindowHandle()` delivers: a pointer,
/// NSView* on macOS and HWND on Windows.
#[cfg(not(target_os = "linux"))]
const NATIVE_HANDLE_BYTES: usize = size_of::<usize>();

#[cfg(target_os = "linux")]
fn widen_native_handle(bytes: [u8; NATIVE_HANDLE_BYTES]) -> usize {
    u32::from_ne_bytes(bytes) as usize
}
#[cfg(not(target_os = "linux"))]
fn widen_native_handle(bytes: [u8; NATIVE_HANDLE_BYTES]) -> usize {
    usize::from_ne_bytes(bytes)
}

/// The native handle a shell delivered as raw bytes, widened to pointer size.
///
/// The buffer is the memory representation of the platform's handle, so the
/// read is native-endian and exactly `NATIVE_HANDLE_BYTES` long. Any other
/// length is a corrupt handle and is refused: handing the CLAP GUI extension a
/// truncated handle is a crash inside the plugin, not an error here. A Linux
/// handle is an X11 window id only while the shell runs on X11, which the
/// shell has to establish before it sends one.
pub fn native_handle_from_bytes(bytes: &[u8]) -> Result<usize, PluginWindowError> {
    let array: [u8; NATIVE_HANDLE_BYTES] =
        bytes
            .try_into()
            .map_err(|_| PluginWindowError::HandleLength {
                expected: NATIVE_HANDLE_BYTES,
                actual: bytes.len(),
            })?;
    Ok(widen_native_handle(array))
}
