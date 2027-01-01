//! The CLAP host descriptor, extension callbacks, and extension tables.

use clap_sys::ext::gui::{clap_host_gui, CLAP_EXT_GUI};
use clap_sys::ext::latency::{clap_host_latency, CLAP_EXT_LATENCY};
use clap_sys::ext::params::{clap_host_params, CLAP_EXT_PARAMS};
#[cfg(target_os = "linux")]
use clap_sys::ext::posix_fd_support::CLAP_EXT_POSIX_FD_SUPPORT;
#[cfg(any(target_os = "linux", all(unix, test)))]
use clap_sys::ext::posix_fd_support::{clap_host_posix_fd_support, clap_posix_fd_flags};
use clap_sys::ext::state::{clap_host_state, CLAP_EXT_STATE};
use clap_sys::ext::tail::{clap_host_tail, CLAP_EXT_TAIL};
#[cfg(any(target_os = "linux", all(unix, test)))]
use clap_sys::ext::timer_support::clap_host_timer_support;
#[cfg(target_os = "linux")]
use clap_sys::ext::timer_support::CLAP_EXT_TIMER_SUPPORT;
use clap_sys::host::clap_host;
#[cfg(any(target_os = "linux", all(unix, test)))]
use clap_sys::id::clap_id;
use clap_sys::version::CLAP_VERSION;
use std::ffi::CStr;
use std::os::raw::c_void;

use super::state::HostCallbackState;
use super::{HOST_NAME, HOST_URL, HOST_VENDOR, HOST_VERSION};

use crate::traits::EditorVisibility;

/// Borrow the host callback state pinned into a `clap_host`'s `host_data`.
/// Returns `None` when `host` or `host_data` is null (e.g. a descriptor created
/// without per-instance state, such as legacy test fixtures).
///
/// # Safety
/// `host` must be null or point to a live `clap_host`, and that descriptor's
/// `host_data` must be null or point to a `HostCallbackState` that stays alive
/// and is not mutated through a unique reference for `'a`.
unsafe fn host_state<'a>(host: *const clap_host) -> Option<&'a HostCallbackState> {
    if host.is_null() {
        return None;
    }
    // SAFETY: `host` is non-null (checked above) and live per this fn's contract.
    let data = unsafe { (*host).host_data } as *const HostCallbackState;
    if data.is_null() {
        return None;
    }
    // SAFETY: `data` is non-null (checked above) and, per this fn's contract,
    // points to a `HostCallbackState` valid for `'a`.
    Some(unsafe { &*data })
}

/// Create a `clap_host` descriptor with extension support.
pub fn create_host_descriptor() -> clap_host {
    clap_host {
        clap_version: CLAP_VERSION,
        host_data: std::ptr::null_mut(),
        name: HOST_NAME.as_ptr() as *const i8,
        vendor: HOST_VENDOR.as_ptr() as *const i8,
        url: HOST_URL.as_ptr() as *const i8,
        version: HOST_VERSION.as_ptr() as *const i8,
        get_extension: Some(host_get_extension),
        request_restart: Some(host_request_restart),
        request_process: Some(host_request_process),
        request_callback: Some(host_request_callback),
    }
}

/// Called by the plugin to query host extensions.
pub(super) unsafe extern "C" fn host_get_extension(
    _host: *const clap_host,
    extension_id: *const i8,
) -> *const c_void {
    if extension_id.is_null() {
        return std::ptr::null();
    }

    // SAFETY: `extension_id` is non-null (checked above), and CLAP requires the
    // plugin to pass a NUL-terminated string that outlives this call.
    let id = unsafe { CStr::from_ptr(extension_id) };

    if id == CLAP_EXT_PARAMS {
        return &HOST_PARAMS as *const clap_host_params as *const c_void;
    }
    if id == CLAP_EXT_GUI {
        return &HOST_GUI as *const clap_host_gui as *const c_void;
    }
    if id == CLAP_EXT_STATE {
        return &HOST_STATE as *const clap_host_state as *const c_void;
    }
    if id == CLAP_EXT_LATENCY {
        return &HOST_LATENCY as *const clap_host_latency as *const c_void;
    }
    if id == CLAP_EXT_TAIL {
        return &HOST_TAIL as *const clap_host_tail as *const c_void;
    }
    // Offered on Linux alone. macOS and Windows editors run on the OS's own
    // event loop and never ask, the shell pumps editor run loops only on Linux
    // and POSIX descriptors do not exist on Windows. Offering either where
    // nothing pumps would accept registrations that never fire.
    #[cfg(target_os = "linux")]
    if id == CLAP_EXT_TIMER_SUPPORT {
        return &super::HOST_TIMER_SUPPORT as *const clap_host_timer_support as *const c_void;
    }
    #[cfg(target_os = "linux")]
    if id == CLAP_EXT_POSIX_FD_SUPPORT {
        return &super::HOST_POSIX_FD_SUPPORT as *const clap_host_posix_fd_support as *const c_void;
    }

    std::ptr::null()
}

pub(super) unsafe extern "C" fn host_request_restart(host: *const clap_host) {
    // A restart request is how a running plugin asks to change latency (and
    // other activation-time invariants). CLAP forbids latency changes while
    // active, so the flag is recorded and the control thread reacts by
    // deactivating, reactivating and re-querying `clap_plugin_latency.get()`.
    //
    // Deliberately silent, and the wake is the wait-free hint rather than the
    // notifier's channel: CLAP marks `request_restart` [thread-safe], so a
    // plugin may call it from its audio thread, where the notifier's
    // heap-copied instance id and channel node are a missed device period.
    // The flag is the record; the latency watcher
    // services the hint and makes the same re-query the channel wake did.
    //
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.flag_latency_requery();
    }
}

unsafe extern "C" fn host_request_process(_host: *const clap_host) {
    // Plugin wants to be woken up. Our host always processes, so this is a no-op.
}

/// The plugin asks the host to call `on_main_thread` on it.
///
/// Recorded and hinted, never answered here: the plugin call is `[main-thread]`
/// work, and this callback is `[thread-safe]` — plugins raise it from inside
/// `process()` on the audio thread, where re-entering the instance is exactly
/// what the access seam exists to prevent, and where an allocation, a lock or a
/// syscall is a missed device period. The flag is the record, the process-wide
/// hint is the wake, and the request watcher's sweep makes the call through the
/// control seam.
pub(super) unsafe extern "C" fn host_request_callback(host: *const clap_host) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.mark_main_thread_callback_requested();
    }
}

pub(super) static HOST_PARAMS: clap_host_params = clap_host_params {
    rescan: Some(host_params_rescan),
    clear: Some(host_params_clear),
    request_flush: Some(host_params_request_flush),
};

/// The plugin's parameter list changed.
///
/// Flag and wake, nothing else. Re-enumerating means calling `count`,
/// `get_info` and `get_value` back into the plugin, all of which CLAP annotates
/// `[main-thread]` — so the work belongs to the control path, and this callback
/// only says that there is work. Deliberately unlogged: it can arrive from a
/// plugin's own thread, where stderr I/O is not acceptable.
pub(super) unsafe extern "C" fn host_params_rescan(host: *const clap_host, _flags: u32) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.mark_parameters_rescan();
    }
}

/// The plugin asks the host to clear the automation or modulation it holds for
/// one parameter.
///
/// **Deliberately deferred, and the bound is this**: the only thing Sourdaw
/// holds for a parameter is automation lane points in the project document, so
/// honouring this call means deleting a user's recorded automation. That write
/// has to go through the project's own action path to be undoable and to reach
/// collaborators, and this host has no route to it — the backend cannot reach
/// the renderer, and a destructive project edit a plugin initiated and the user
/// cannot undo is worse than one that never happened.
///
/// Nothing is recorded either: a flag nobody drains is a leak, and answering the
/// plugin with silence is the same outcome as answering it with a flag no
/// control path reads. It is reinstated when the host has a project-side "clear
/// automation for this parameter" command with undo behind it.
pub(super) unsafe extern "C" fn host_params_clear(
    _host: *const clap_host,
    _param_id: u32,
    _flags: u32,
) {
}

/// The plugin has parameter output waiting and is not being handed blocks.
///
/// Flag and wake. The plugin must not call this from the audio thread; the
/// host chooses the flush thread according to the plugin activation state.
pub(super) unsafe extern "C" fn host_params_request_flush(host: *const clap_host) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.request_parameters_flush();
    }
}

pub(super) static HOST_GUI: clap_host_gui = clap_host_gui {
    resize_hints_changed: Some(host_gui_resize_hints_changed),
    request_resize: Some(host_gui_request_resize),
    request_show: Some(host_gui_request_show),
    request_hide: Some(host_gui_request_hide),
    closed: Some(host_gui_closed),
};

/// The plugin's resize constraints changed.
///
/// Recorded and hinted, like `request_resize`: CLAP marks it
/// `[thread-safe & !floating]`, and re-reading `can_resize` and the hints is
/// editor work for the thread that owns the window.
pub(super) unsafe extern "C" fn host_gui_resize_hints_changed(host: *const clap_host) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.mark_editor_resize_hints_changed();
    }
}

/// The plugin asks for a different editor size.
///
/// Recorded and hinted rather than applied here: resizing reaches the shell's
/// window server, and this callback arrives from inside the plugin — CLAP marks
/// it `[thread-safe & !floating]`, so a plugin may raise it from any thread,
/// including the audio one, where an allocation, a lock, or a blocking wake is
/// a missed device period. The size slot is the record, the process-wide hint
/// is the wake, and the drain thread applies the newest recorded size at the
/// window seam — the same split `clap_host_params.request_flush` uses.
///
/// The answer is the truth about what will happen, not a courtesy: `false` when
/// nothing is going to apply this size.
pub(super) unsafe extern "C" fn host_gui_request_resize(
    host: *const clap_host,
    width: u32,
    height: u32,
) -> bool {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    match unsafe { host_state(host) } {
        Some(state) => state.request_editor_resize(width, height),
        None => false,
    }
}

/// The plugin asks for its editor window to be shown. `[thread-safe]`, so
/// recorded and hinted; `false` when nothing is going to show it.
pub(super) unsafe extern "C" fn host_gui_request_show(host: *const clap_host) -> bool {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    match unsafe { host_state(host) } {
        Some(state) => state.request_editor_visibility(EditorVisibility::Show),
        None => false,
    }
}

/// The plugin asks for its editor window to be hidden. `[thread-safe]`, so
/// recorded and hinted; `false` when nothing is going to hide it.
pub(super) unsafe extern "C" fn host_gui_request_hide(host: *const clap_host) -> bool {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    match unsafe { host_state(host) } {
        Some(state) => state.request_editor_visibility(EditorVisibility::Hide),
        None => false,
    }
}

/// The plugin's editor ended on its own — its own close control, or a lost
/// connection. `[thread-safe]`, so recorded and hinted: tearing the editor
/// session down is window work, and with `was_destroyed` the host still owes
/// the plugin a `gui.destroy` to acknowledge it.
pub(super) unsafe extern "C" fn host_gui_closed(host: *const clap_host, was_destroyed: bool) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.mark_editor_closed(was_destroyed);
    }
}

pub(super) static HOST_STATE: clap_host_state = clap_host_state {
    mark_dirty: Some(host_state_mark_dirty),
};

/// The plugin's own state changed — a knob moved in its editor, a preset loaded
/// inside it — so the project holding it has unsaved changes.
///
/// Flag and wake, nothing else. Deliberately not logged: this callback can
/// arrive from a plugin's own thread, where stderr I/O is not acceptable, and
/// for the same reason nothing here reaches the renderer directly. The control
/// path consumes the flag and publishes the change.
pub(super) unsafe extern "C" fn host_state_mark_dirty(host: *const clap_host) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.mark_state_dirty();
    }
}

pub(super) static HOST_LATENCY: clap_host_latency = clap_host_latency {
    changed: Some(host_latency_changed),
};

/// The plugin reports that its latency changed. Per CLAP this is called on the
/// main thread; latency itself may only change across a deactivate/reactivate,
/// so we flag the instance dirty and let the control thread re-query.
pub(super) unsafe extern "C" fn host_latency_changed(host: *const clap_host) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.mark_latency_dirty();
    }
    eprintln!("[CLAP Host] Plugin reported a latency change");
}

pub(super) static HOST_TAIL: clap_host_tail = clap_host_tail {
    changed: Some(host_tail_changed),
};

/// The plugin reports that its processing tail changed.
///
/// Flag and hint, nothing else — and deliberately unlogged. CLAP marks this
/// callback `[audio-thread]`, so it can be the render thread, where locking
/// stderr and making a write syscall is a dropout. Re-reading `clap.tail` is the
/// control path's job.
pub(super) unsafe extern "C" fn host_tail_changed(host: *const clap_host) {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    if let Some(state) = unsafe { host_state(host) } {
        state.mark_tail_dirty();
    }
}

// Compiled where they are offered (Linux) and, for the unit tests, on every
// unix; `host_get_extension` offers them only on Linux. Each routes to the
// instance's `ClapRunLoop`, and a descriptor with no per-instance state has
// nowhere to keep a registration, so it is refused.

#[cfg(any(target_os = "linux", all(unix, test)))]
pub(crate) static HOST_TIMER_SUPPORT: clap_host_timer_support = clap_host_timer_support {
    register_timer: Some(host_register_timer),
    unregister_timer: Some(host_unregister_timer),
};

#[cfg(any(target_os = "linux", all(unix, test)))]
pub(crate) static HOST_POSIX_FD_SUPPORT: clap_host_posix_fd_support = clap_host_posix_fd_support {
    register_fd: Some(host_register_fd),
    modify_fd: Some(host_modify_fd),
    unregister_fd: Some(host_unregister_fd),
};

#[cfg(any(target_os = "linux", all(unix, test)))]
unsafe extern "C" fn host_register_timer(
    host: *const clap_host,
    period_ms: u32,
    timer_id: *mut clap_id,
) -> bool {
    if timer_id.is_null() {
        return false;
    }
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    let Some(state) = (unsafe { host_state(host) }) else {
        return false;
    };
    let id = state.run_loop().register_timer(period_ms);
    // SAFETY: non-null (checked above); CLAP has the plugin pass a writable
    // `clap_id` for the host to fill.
    unsafe { timer_id.write(id) };
    true
}

#[cfg(any(target_os = "linux", all(unix, test)))]
unsafe extern "C" fn host_unregister_timer(host: *const clap_host, timer_id: clap_id) -> bool {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    unsafe { host_state(host) }.is_some_and(|state| state.run_loop().unregister_timer(timer_id))
}

#[cfg(any(target_os = "linux", all(unix, test)))]
unsafe extern "C" fn host_register_fd(
    host: *const clap_host,
    fd: i32,
    flags: clap_posix_fd_flags,
) -> bool {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    unsafe { host_state(host) }.is_some_and(|state| state.run_loop().register_fd(fd, flags))
}

#[cfg(any(target_os = "linux", all(unix, test)))]
unsafe extern "C" fn host_modify_fd(
    host: *const clap_host,
    fd: i32,
    flags: clap_posix_fd_flags,
) -> bool {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    unsafe { host_state(host) }.is_some_and(|state| state.run_loop().modify_fd(fd, flags))
}

#[cfg(any(target_os = "linux", all(unix, test)))]
unsafe extern "C" fn host_unregister_fd(host: *const clap_host, fd: i32) -> bool {
    // SAFETY: `host` is the `clap_host` this crate handed the plugin, whose
    // `host_data` is null or the `HostCallbackState` pinned for the instance's life.
    unsafe { host_state(host) }.is_some_and(|state| state.run_loop().unregister_fd(fd))
}
