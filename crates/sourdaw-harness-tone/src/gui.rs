//! `clap.gui`, X11 and embedded only: the editor is one blank child window
//! inside the host's window.
//!
//! libxcb is loaded at run time so that building this crate needs no X11
//! development files. Every editor has its own connection, and requests whose
//! errors matter are checked, so no error handler is installed for the
//! process.

use crate::plugin::instance_from_plugin;
use crate::report::report;
use clap_sys::ext::gui::{
    clap_gui_resize_hints, clap_plugin_gui, clap_window, CLAP_WINDOW_API_X11,
};
use clap_sys::plugin::clap_plugin;
use libloading::Library;
use std::ffi::{c_char, c_int, c_uint, c_void, CStr};
use std::ptr::{self, NonNull};

mod gesture_window;

const EDITOR_WIDTH: u16 = 640;
const EDITOR_HEIGHT: u16 = 360;

const XCB_COPY_FROM_PARENT: u8 = 0;
const XCB_WINDOW_CLASS_INPUT_OUTPUT: u16 = 1;

#[repr(C)]
#[derive(Clone, Copy)]
struct VoidCookie {
    sequence: c_uint,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct QueryTreeCookie {
    sequence: c_uint,
}

/// The leading fields of `xcb_generic_error_t`.
#[repr(C)]
struct GenericError {
    response_type: u8,
    error_code: u8,
}

/// `xcb_query_tree_reply_t`.
#[repr(C)]
struct QueryTreeReply {
    response_type: u8,
    pad0: u8,
    sequence: u16,
    length: u32,
    root: u32,
    parent: u32,
    children_len: u16,
    pad1: [u8; 14],
}

type Connect = unsafe extern "C" fn(*const c_char, *mut c_int) -> *mut c_void;
type ConnectionHasError = unsafe extern "C" fn(*mut c_void) -> c_int;
type Disconnect = unsafe extern "C" fn(*mut c_void);
type GenerateId = unsafe extern "C" fn(*mut c_void) -> u32;
type CreateWindowChecked = unsafe extern "C" fn(
    *mut c_void,
    u8,
    u32,
    u32,
    i16,
    i16,
    u16,
    u16,
    u16,
    u16,
    u32,
    u32,
    *const c_void,
) -> VoidCookie;
type WindowRequest = unsafe extern "C" fn(*mut c_void, u32) -> VoidCookie;
type RequestCheck = unsafe extern "C" fn(*mut c_void, VoidCookie) -> *mut GenericError;
type QueryTree = unsafe extern "C" fn(*mut c_void, u32) -> QueryTreeCookie;
type QueryTreeReplyFn = unsafe extern "C" fn(
    *mut c_void,
    QueryTreeCookie,
    *mut *mut GenericError,
) -> *mut QueryTreeReply;
type Flush = unsafe extern "C" fn(*mut c_void) -> c_int;

extern "C" {
    /// Releases the errors and replies libxcb allocates for its caller.
    fn free(pointer: *mut c_void);
}

/// The libxcb entry points used here. `_library` keeps them loaded.
struct Xcb {
    connect: Connect,
    connection_has_error: ConnectionHasError,
    disconnect: Disconnect,
    generate_id: GenerateId,
    create_window_checked: CreateWindowChecked,
    map_window_checked: WindowRequest,
    destroy_window: WindowRequest,
    request_check: RequestCheck,
    query_tree: QueryTree,
    query_tree_reply: QueryTreeReplyFn,
    flush: Flush,
    _library: Library,
}

/// # Safety
/// `T` must be the function pointer type of the C symbol `name`.
unsafe fn symbol<T: Copy>(library: &Library, name: &CStr) -> Result<T, String> {
    // SAFETY: this function's `# Safety` contract gives `T` the symbol's type.
    let found = unsafe { library.get::<T>(name.to_bytes_with_nul()) };
    found.map(|found| *found).map_err(|error| error.to_string())
}

impl Xcb {
    fn load() -> Result<Self, String> {
        // SAFETY: loading libxcb runs no initialiser with preconditions.
        let library = unsafe { Library::new("libxcb.so.1") }.map_err(|error| error.to_string())?;
        // SAFETY: `Connect` is the signature of `xcb_connect`.
        let connect = unsafe { symbol::<Connect>(&library, c"xcb_connect") }?;
        // SAFETY: `ConnectionHasError` is the signature of `xcb_connection_has_error`.
        let connection_has_error =
            unsafe { symbol::<ConnectionHasError>(&library, c"xcb_connection_has_error") }?;
        // SAFETY: `Disconnect` is the signature of `xcb_disconnect`.
        let disconnect = unsafe { symbol::<Disconnect>(&library, c"xcb_disconnect") }?;
        // SAFETY: `GenerateId` is the signature of `xcb_generate_id`.
        let generate_id = unsafe { symbol::<GenerateId>(&library, c"xcb_generate_id") }?;
        // SAFETY: `CreateWindowChecked` is the signature of `xcb_create_window_checked`.
        let create_window_checked =
            unsafe { symbol::<CreateWindowChecked>(&library, c"xcb_create_window_checked") }?;
        // SAFETY: `WindowRequest` is the signature of `xcb_map_window_checked`.
        let map_window_checked =
            unsafe { symbol::<WindowRequest>(&library, c"xcb_map_window_checked") }?;
        // SAFETY: `WindowRequest` is the signature of `xcb_destroy_window`.
        let destroy_window = unsafe { symbol::<WindowRequest>(&library, c"xcb_destroy_window") }?;
        // SAFETY: `RequestCheck` is the signature of `xcb_request_check`.
        let request_check = unsafe { symbol::<RequestCheck>(&library, c"xcb_request_check") }?;
        // SAFETY: `QueryTree` is the signature of `xcb_query_tree`.
        let query_tree = unsafe { symbol::<QueryTree>(&library, c"xcb_query_tree") }?;
        // SAFETY: `QueryTreeReplyFn` is the signature of `xcb_query_tree_reply`.
        let query_tree_reply =
            unsafe { symbol::<QueryTreeReplyFn>(&library, c"xcb_query_tree_reply") }?;
        // SAFETY: `Flush` is the signature of `xcb_flush`.
        let flush = unsafe { symbol::<Flush>(&library, c"xcb_flush") }?;
        Ok(Self {
            connect,
            connection_has_error,
            disconnect,
            generate_id,
            create_window_checked,
            map_window_checked,
            destroy_window,
            request_check,
            query_tree,
            query_tree_reply,
            flush,
            _library: library,
        })
    }
}

/// One open editor: its connection and, once created, its window. Dropping it
/// releases both.
pub(crate) struct Editor {
    xcb: Xcb,
    connection: NonNull<c_void>,
    window: Option<u32>,
    gesture: Option<gesture_window::GestureWindow>,
}

// SAFETY: an `xcb_connection_t` may be used and released from any thread, and
// the `Mutex` holding an `Editor` gives it one user at a time.
unsafe impl Send for Editor {}

impl Editor {
    fn connect() -> Result<Self, String> {
        let xcb = Xcb::load()?;
        // SAFETY: null arguments select `$DISPLAY` and discard the screen.
        let connection = unsafe { (xcb.connect)(ptr::null(), ptr::null_mut()) };
        let Some(connection) = NonNull::new(connection) else {
            return Err("xcb_connect returned no connection".to_string());
        };
        // Built before the error check: a failed connection is released by
        // the same `xcb_disconnect` as a working one.
        let editor = Self {
            xcb,
            connection,
            window: None,
            gesture: None,
        };
        // SAFETY: `connection` came from `xcb_connect` and is still open.
        let code = unsafe { (editor.xcb.connection_has_error)(connection.as_ptr()) };
        if code != 0 {
            return Err(format!("cannot connect to the X server (xcb error {code})"));
        }
        Ok(editor)
    }

    /// Wait for the server's verdict on a checked request.
    fn check(&self, request: &str, cookie: VoidCookie) -> Result<(), String> {
        // SAFETY: the connection is open and `cookie` is from a checked
        // request made on it.
        let error = unsafe { (self.xcb.request_check)(self.connection.as_ptr(), cookie) };
        let Some(error) = NonNull::new(error) else {
            return Ok(());
        };
        // SAFETY: a non-null result is an error libxcb allocated.
        let code = unsafe { error.as_ref() }.error_code;
        // SAFETY: the caller owns the error and nothing else refers to it.
        unsafe { free(error.as_ptr().cast()) };
        Err(format!("the X server refused {request} (X error {code})"))
    }

    /// The window's root and parent, as the server reports them.
    fn ancestry_of(&self, window: u32) -> Result<(u32, u32), String> {
        // SAFETY: the connection is open.
        let cookie = unsafe { (self.xcb.query_tree)(self.connection.as_ptr(), window) };
        let mut error: *mut GenericError = ptr::null_mut();
        // SAFETY: `cookie` is from the query above, on this open connection,
        // and `error` is a live out-parameter.
        let reply =
            unsafe { (self.xcb.query_tree_reply)(self.connection.as_ptr(), cookie, &mut error) };
        if !error.is_null() {
            // SAFETY: the caller owns the error and nothing else refers to it.
            unsafe { free(error.cast()) };
        }
        let Some(reply) = NonNull::new(reply) else {
            return Err("the X server did not describe the new window".to_string());
        };
        // SAFETY: a non-null result is a whole reply libxcb allocated, and
        // nothing writes to it.
        let described = unsafe { reply.as_ref() };
        let ancestry = (described.root, described.parent);
        // SAFETY: the caller owns the reply and nothing else refers to it.
        unsafe { free(reply.as_ptr().cast()) };
        Ok(ancestry)
    }

    /// Create and map the editor's window inside `parent`, then confirm with
    /// the server that it is really there.
    fn embed(parent: u32, gesture: bool) -> Result<Self, String> {
        let mut editor = Self::connect()?;
        // SAFETY: the connection is open.
        let window = unsafe { (editor.xcb.generate_id)(editor.connection.as_ptr()) };
        // SAFETY: the connection is open, `window` is a fresh id on it, and a
        // zero value mask reads no value list.
        let created = unsafe {
            (editor.xcb.create_window_checked)(
                editor.connection.as_ptr(),
                XCB_COPY_FROM_PARENT,
                window,
                parent,
                0,
                0,
                EDITOR_WIDTH,
                EDITOR_HEIGHT,
                0,
                XCB_WINDOW_CLASS_INPUT_OUTPUT,
                u32::from(XCB_COPY_FROM_PARENT),
                0,
                ptr::null(),
            )
        };
        editor.check("to create the window", created)?;
        editor.window = Some(window);
        if gesture {
            editor.gesture = Some(gesture_window::GestureWindow::new(&editor)?);
        }
        // SAFETY: the connection is open.
        let mapped = unsafe { (editor.xcb.map_window_checked)(editor.connection.as_ptr(), window) };
        editor.check("to map the window", mapped)?;
        let (root, actual) = editor.ancestry_of(window)?;
        if actual != parent {
            return Err(format!("the new window's parent is {actual:#x}"));
        }
        if actual == root {
            return Err("the parent is the root window, not a host window".to_string());
        }
        Ok(editor)
    }
}

impl Drop for Editor {
    fn drop(&mut self) {
        if let Some(gesture) = self.gesture.take() {
            gesture.release(self);
        }
        if let Some(window) = self.window {
            // SAFETY: the connection is open. Unchecked: if the host already
            // destroyed the parent, the window is gone and the error is moot.
            unsafe { (self.xcb.destroy_window)(self.connection.as_ptr(), window) };
            // SAFETY: the connection is open.
            unsafe { (self.xcb.flush)(self.connection.as_ptr()) };
        }
        // SAFETY: the connection came from `xcb_connect`, and this is its
        // only release.
        unsafe { (self.xcb.disconnect)(self.connection.as_ptr()) };
    }
}

/// Replace the instance's editor, releasing the one it held. `false` when
/// there is no instance to hold it.
///
/// # Safety
/// `plugin` must satisfy `instance_from_plugin`'s `# Safety` contract.
unsafe fn store_editor(plugin: *const clap_plugin, editor: Option<Editor>) -> bool {
    // SAFETY: this function's `# Safety` contract passes on
    // `instance_from_plugin`'s requirement on `plugin` unchanged.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return false;
    };
    let Ok(mut slot) = instance.editor.lock() else {
        return false;
    };
    *slot = editor;
    true
}

/// # Safety
/// `api`, when non-null, must be a NUL-terminated string live for the call.
unsafe fn is_embedded_x11(api: *const c_char, is_floating: bool) -> bool {
    if api.is_null() || is_floating {
        return false;
    }
    // SAFETY: non-null (checked above) and NUL-terminated per the contract.
    let api = unsafe { CStr::from_ptr(api) };
    api == CLAP_WINDOW_API_X11
}

unsafe extern "C" fn is_api_supported(
    _plugin: *const clap_plugin,
    api: *const c_char,
    is_floating: bool,
) -> bool {
    // SAFETY: the CLAP GUI extension requires `api` to be a live C string.
    unsafe { is_embedded_x11(api, is_floating) }
}

unsafe extern "C" fn get_preferred_api(
    _plugin: *const clap_plugin,
    api: *mut *const c_char,
    is_floating: *mut bool,
) -> bool {
    if api.is_null() || is_floating.is_null() {
        return false;
    }
    // SAFETY: non-null (checked above) and, per the CLAP GUI extension, writable.
    unsafe { *api = CLAP_WINDOW_API_X11.as_ptr() };
    // SAFETY: as above.
    unsafe { *is_floating = false };
    true
}

/// Nothing is built yet: the connection and window need the parent.
unsafe extern "C" fn create(
    _plugin: *const clap_plugin,
    api: *const c_char,
    is_floating: bool,
) -> bool {
    // SAFETY: the CLAP GUI extension requires `api` to be a live C string.
    unsafe { is_embedded_x11(api, is_floating) }
}

unsafe extern "C" fn destroy(plugin: *const clap_plugin) {
    // SAFETY: the host calls GUI destruction on the main thread of a live instance.
    unsafe { crate::gesture::close(plugin, false) };
    // SAFETY: the host calls this on a live instance.
    unsafe { store_editor(plugin, None) };
}

unsafe extern "C" fn set_scale(_plugin: *const clap_plugin, _scale: f64) -> bool {
    false
}

/// # Safety
/// `width` and `height`, when non-null, must be writable.
unsafe fn write_size(width: *mut u32, height: *mut u32) -> bool {
    if width.is_null() || height.is_null() {
        return false;
    }
    // SAFETY: non-null (checked above) and writable per the contract.
    unsafe { *width = u32::from(EDITOR_WIDTH) };
    // SAFETY: as above.
    unsafe { *height = u32::from(EDITOR_HEIGHT) };
    true
}

unsafe extern "C" fn get_size(
    _plugin: *const clap_plugin,
    width: *mut u32,
    height: *mut u32,
) -> bool {
    // SAFETY: the CLAP GUI extension requires writable out-parameters.
    unsafe { write_size(width, height) }
}

unsafe extern "C" fn can_resize(_plugin: *const clap_plugin) -> bool {
    false
}

unsafe extern "C" fn get_resize_hints(
    _plugin: *const clap_plugin,
    _hints: *mut clap_gui_resize_hints,
) -> bool {
    false
}

unsafe extern "C" fn adjust_size(
    _plugin: *const clap_plugin,
    width: *mut u32,
    height: *mut u32,
) -> bool {
    // SAFETY: the CLAP GUI extension requires writable parameters.
    unsafe { write_size(width, height) }
}

unsafe extern "C" fn set_size(_plugin: *const clap_plugin, width: u32, height: u32) -> bool {
    width == u32::from(EDITOR_WIDTH) && height == u32::from(EDITOR_HEIGHT)
}

unsafe extern "C" fn set_parent(plugin: *const clap_plugin, window: *const clap_window) -> bool {
    if window.is_null() {
        return false;
    }
    // SAFETY: non-null (checked above) and, per the CLAP GUI extension, live
    // for the call.
    let window = unsafe { &*window };
    // SAFETY: the CLAP GUI extension requires `api` to be a live C string.
    if !unsafe { is_embedded_x11(window.api, false) } {
        return false;
    }
    // SAFETY: the API is x11 (checked above), so `x11` is the union's field.
    let handle = unsafe { window.specific.x11 };
    // SAFETY: the host calls set_parent on a live plugin instance.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return false;
    };
    if instance.gesture.is_some() {
        // SAFETY: retire old registrations before replacing their XCB connection.
        unsafe { crate::gesture::close(plugin, false) };
    }
    let embedded = u32::try_from(handle)
        .map_err(|_| "the parent is not an X11 window id".to_string())
        .and_then(|parent| Editor::embed(parent, instance.gesture.is_some()));
    match embedded {
        Ok(editor) => {
            let fd = editor.gesture.as_ref().map(|window| window.fd(&editor));
            // SAFETY: the host calls this on a live instance.
            if !unsafe { store_editor(plugin, Some(editor)) } {
                return false;
            }
            if let Some(gesture) = &instance.gesture {
                if !fd.is_some_and(|fd| gesture.attach(fd)) {
                    // SAFETY: rollback leaves no registered fd pointing at disposed XCB state.
                    unsafe { crate::gesture::close(plugin, false) };
                    return false;
                }
            }
            report(format_args!("editor embedded in parent {handle:#x}"));
            true
        }
        Err(reason) => {
            report(format_args!(
                "set_parent failed for parent {handle:#x}: {reason}"
            ));
            false
        }
    }
}

unsafe extern "C" fn set_transient(
    _plugin: *const clap_plugin,
    _window: *const clap_window,
) -> bool {
    false
}

unsafe extern "C" fn suggest_title(_plugin: *const clap_plugin, _title: *const c_char) {}

/// `set_parent` maps the window, so an editor that exists is showing.
unsafe extern "C" fn show(plugin: *const clap_plugin) -> bool {
    // SAFETY: the host calls this on a live instance.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return false;
    };
    instance.editor.lock().is_ok_and(|slot| slot.is_some())
}

/// Not offered: the host hides its own window around an embedded editor.
unsafe extern "C" fn hide(_plugin: *const clap_plugin) -> bool {
    false
}

pub(crate) static GUI: clap_plugin_gui = clap_plugin_gui {
    is_api_supported: Some(is_api_supported),
    get_preferred_api: Some(get_preferred_api),
    create: Some(create),
    destroy: Some(destroy),
    set_scale: Some(set_scale),
    get_size: Some(get_size),
    can_resize: Some(can_resize),
    get_resize_hints: Some(get_resize_hints),
    adjust_size: Some(adjust_size),
    set_size: Some(set_size),
    set_parent: Some(set_parent),
    set_transient: Some(set_transient),
    suggest_title: Some(suggest_title),
    show: Some(show),
    hide: Some(hide),
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_size_reports_the_editor_dimensions() {
        let mut width = 0;
        let mut height = 0;
        // SAFETY: `width` and `height` are live writable out-parameters, and
        // `get_size` ignores the plugin pointer.
        let reported = unsafe { get_size(ptr::null(), &mut width, &mut height) };

        assert!(reported);
        assert_eq!(
            (width, height),
            (u32::from(EDITOR_WIDTH), u32::from(EDITOR_HEIGHT))
        );
    }
}
