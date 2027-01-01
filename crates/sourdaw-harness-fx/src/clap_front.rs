//! The CLAP front end: `clap_entry`, a fixture factory, and the
//! extensions the host's process-mode path reads.
//!
//! The second class differs only in its `clap.render` answer: it declares a
//! hard real-time requirement, which is what a host building an offline
//! instance must refuse. The third differs only in answering one process call
//! ([`crate::FAILING_PROCESS_CALL`]) with `CLAP_PROCESS_ERROR`, and the fourth
//! only in refusing `start_processing`: both are what a host must not let pass
//! as processed audio. The fifth adds an embedded editor and a `Command`
//! parameter that drives it (see [`crate::clap_gui`]). The sixth is an
//! instrument: no audio input, a note input port, and the note-driven voice of
//! [`crate::note_voice`] in place of the echo, with no latency and no tail.
//! The multi-output instrument tags its programme and two stereo returns.
//!
//! Every class records the smallest block `activate` promised and the smallest
//! block `process` was then handed, so a host test can hold one to the other.

mod descriptors;
mod extensions;
mod process;

use crate::clap_gui::{GuiFixture, GUI};
use crate::echo::{Echo, ProcessCalls};
use crate::note_voice::NoteVoice;
use clap_sys::entry::clap_plugin_entry;
use clap_sys::ext::audio_ports::CLAP_EXT_AUDIO_PORTS;
use clap_sys::ext::gui::CLAP_EXT_GUI;
use clap_sys::ext::latency::CLAP_EXT_LATENCY;
use clap_sys::ext::note_ports::CLAP_EXT_NOTE_PORTS;
use clap_sys::ext::params::CLAP_EXT_PARAMS;
#[cfg(unix)]
use clap_sys::ext::posix_fd_support::CLAP_EXT_POSIX_FD_SUPPORT;
use clap_sys::ext::render::CLAP_EXT_RENDER;
use clap_sys::ext::state::CLAP_EXT_STATE;
use clap_sys::ext::tail::CLAP_EXT_TAIL;
#[cfg(unix)]
use clap_sys::ext::timer_support::CLAP_EXT_TIMER_SUPPORT;
use clap_sys::factory::plugin_factory::{clap_plugin_factory, CLAP_PLUGIN_FACTORY_ID};
use clap_sys::host::clap_host;
use clap_sys::plugin::{clap_plugin, clap_plugin_descriptor};
use clap_sys::version::CLAP_VERSION;
use descriptors::ClapInstance;
use extensions::{AUDIO_PORTS, LATENCY, NOTE_PORTS, PARAMS, RENDER, STATE, TAIL};
use process::process;
use std::cell::Cell;
use std::ffi::{c_char, c_void, CStr};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

pub use descriptors::{
    CLAP_ALTERNATE_DETECTOR_PORT_ID, CLAP_AUX_A_PORT_ID, CLAP_AUX_B_PORT_ID,
    CLAP_AUX_INSTRUMENT_PLUGIN_ID, CLAP_AUX_REORDERED_PLUGIN_ID, CLAP_DETECTOR_PLUGIN_ID,
    CLAP_DETECTOR_PORT_ID, CLAP_EDITOR_PLUGIN_ID, CLAP_HARD_REALTIME_PLUGIN_ID,
    CLAP_INSTRUMENT_PLUGIN_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID, CLAP_MONO_AUX_PLUGIN_ID,
    CLAP_MONO_AUX_PORT_ID, CLAP_PLUGIN_ID, CLAP_PROCESS_ERROR_PLUGIN_ID,
    CLAP_START_REFUSED_PLUGIN_ID, CLAP_VARIABLE_DELAY_PLUGIN_ID, GAIN_PARAM_ID,
    LATENCY_SELECTION_PARAM_ID,
};

// ── Entry and factory ───────────────────────────────────────────────────

/// Whether `clap_entry.init` is currently paired with no subsequent `deinit`.
/// Checked on the audio thread in `process` using a single atomic load.
pub(super) static ENTRY_ACTIVE: AtomicBool = AtomicBool::new(false);
/// A fixture file beside the bundle selects the declaration order for each load.
static REORDER_DETECTOR_INPUTS: AtomicBool = AtomicBool::new(false);
/// Detects overlapping `entry_init` / `entry_deinit` calls across threads.
static ENTRY_TRANSITION_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
/// Number of currently live `clap_plugin` instances created from this DSO.
static LIVE_INSTANCES: AtomicU32 = AtomicU32::new(0);
/// Number of `process` calls observed while `ENTRY_ACTIVE` was false.
pub(super) static PROCESS_WHILE_DEINITED: AtomicU32 = AtomicU32::new(0);
/// Optional per-test lifecycle log file (`<plugin_path>.lifecycle`), enabled
/// only when a test pre-creates that file inside its own temp directory.
static LIFECYCLE_LOG_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);

fn record_lifecycle_event(event: &str) {
    let slot = LIFECYCLE_LOG_PATH
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(path) = slot.as_ref() {
        if let Ok(mut file) = OpenOptions::new().append(true).open(path) {
            let line = format!("{event}\n");
            let _ = file.write_all(line.as_bytes());
        }
    }
}

unsafe extern "C" fn entry_init(plugin_path: *const c_char) -> bool {
    let overlapped = ENTRY_TRANSITION_IN_FLIGHT.swap(true, Ordering::SeqCst);
    let mut fail_init = false;
    let mut reordered_detector_inputs = false;
    if !plugin_path.is_null() {
        // SAFETY: CLAP passes a NUL-terminated UTF-8 path to `clap_entry.init`.
        if let Ok(path_str) = unsafe { CStr::from_ptr(plugin_path) }.to_str() {
            let log_path = PathBuf::from(format!("{path_str}.lifecycle"));
            let mut slot = LIFECYCLE_LOG_PATH
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if log_path.is_file() {
                *slot = Some(log_path);
            } else {
                *slot = None;
            }
            drop(slot);
            fail_init = Path::new(&format!("{path_str}.fail-init")).is_file();
            reordered_detector_inputs =
                Path::new(&format!("{path_str}.reorder-detectors")).is_file();
        }
    }
    if overlapped {
        record_lifecycle_event("concurrent_entry_transition");
    }
    if fail_init {
        record_lifecycle_event("entry_init_refused");
        ENTRY_TRANSITION_IN_FLIGHT.store(false, Ordering::SeqCst);
        return false;
    }
    REORDER_DETECTOR_INPUTS.store(reordered_detector_inputs, Ordering::SeqCst);
    ENTRY_ACTIVE.store(true, Ordering::SeqCst);
    record_lifecycle_event("entry_init");
    ENTRY_TRANSITION_IN_FLIGHT.store(false, Ordering::SeqCst);
    true
}

unsafe extern "C" fn entry_deinit() {
    let overlapped = ENTRY_TRANSITION_IN_FLIGHT.swap(true, Ordering::SeqCst);
    if overlapped {
        record_lifecycle_event("concurrent_entry_transition");
    }
    if LIVE_INSTANCES.load(Ordering::SeqCst) > 0 {
        record_lifecycle_event("deinit_while_live");
    }
    ENTRY_ACTIVE.store(false, Ordering::SeqCst);
    record_lifecycle_event("entry_deinit");
    ENTRY_TRANSITION_IN_FLIGHT.store(false, Ordering::SeqCst);
}

unsafe extern "C" fn entry_get_factory(factory_id: *const c_char) -> *const c_void {
    if factory_id.is_null() {
        return ptr::null();
    }
    // SAFETY: the host passes a NUL-terminated factory id.
    let id = unsafe { CStr::from_ptr(factory_id) };
    if id == CLAP_PLUGIN_FACTORY_ID {
        return &raw const FACTORY as *const c_void;
    }
    ptr::null()
}

/// The symbol every CLAP host resolves by name.
#[no_mangle]
pub static clap_entry: clap_plugin_entry = clap_plugin_entry {
    clap_version: CLAP_VERSION,
    init: Some(entry_init),
    deinit: Some(entry_deinit),
    get_factory: Some(entry_get_factory),
};

static FACTORY: clap_plugin_factory = clap_plugin_factory {
    get_plugin_count: Some(plugin_count),
    get_plugin_descriptor: Some(plugin_descriptor),
    create_plugin: Some(create_plugin),
};

unsafe extern "C" fn plugin_count(_factory: *const clap_plugin_factory) -> u32 {
    descriptors::PLUGIN_COUNT
}

unsafe extern "C" fn plugin_descriptor(
    _factory: *const clap_plugin_factory,
    index: u32,
) -> *const clap_plugin_descriptor {
    descriptors::descriptor_at(index)
}

unsafe extern "C" fn create_plugin(
    _factory: *const clap_plugin_factory,
    host: *const clap_host,
    plugin_id: *const c_char,
) -> *const clap_plugin {
    if plugin_id.is_null() {
        return ptr::null();
    }
    // SAFETY: the host passes a NUL-terminated plugin id.
    let requested = unsafe { CStr::from_ptr(plugin_id) }.to_bytes_with_nul();
    let Some((desc, departures)) = descriptors::lookup_plugin(requested) else {
        return ptr::null();
    };

    let instance = Box::into_raw(Box::new(ClapInstance {
        echo: Echo::new(),
        variable_delay: departures.variable_delay,
        long_delay_requested: AtomicBool::new(false),
        host,
        hard_realtime: departures.hard_realtime,
        refuses_to_start_processing: departures.refuses_to_start_processing,
        process_calls: ProcessCalls::new(departures.fails_a_process_call),
        gui: departures.has_editor.then(|| GuiFixture::new(host)),
        instrument: departures.instrument,
        auxiliary_outputs: departures.auxiliary_outputs,
        aux_phase: Cell::new(0),
        detector: departures.detector,
        reordered_detector_inputs: REORDER_DETECTOR_INPUTS.load(Ordering::SeqCst),
        voice: NoteVoice::new(),
    }));
    LIVE_INSTANCES.fetch_add(1, Ordering::SeqCst);
    record_lifecycle_event("plugin_create");
    Box::into_raw(Box::new(clap_plugin {
        desc,
        plugin_data: instance as *mut c_void,
        init: Some(init),
        destroy: Some(destroy),
        activate: Some(activate),
        deactivate: Some(deactivate),
        start_processing: Some(start_processing),
        stop_processing: Some(stop_processing),
        reset: Some(reset),
        process: Some(process),
        get_extension: Some(get_extension),
        on_main_thread: Some(on_main_thread),
    }))
}

// ── The plugin vtable ───────────────────────────────────────────────────

/// The instance behind a `clap_plugin`, shared and never exclusive: the main
/// thread may read state while the audio thread processes.
///
/// # Safety
/// `plugin`, when non-null, must be a live `clap_plugin` from `create_plugin`.
pub(super) unsafe fn instance_of<'a>(plugin: *const clap_plugin) -> Option<&'a ClapInstance> {
    if plugin.is_null() {
        return None;
    }
    // SAFETY: the caller guarantees `plugin` is live.
    let data = unsafe { (*plugin).plugin_data };
    if data.is_null() {
        return None;
    }
    // SAFETY: `create_plugin` stored a live `Box<ClapInstance>` here.
    Some(unsafe { &*(data as *const ClapInstance) })
}

/// The editor state of an instance of the editor class.
///
/// # Safety
/// As [`instance_of`].
pub(crate) unsafe fn gui_of<'a>(plugin: *const clap_plugin) -> Option<&'a GuiFixture> {
    // SAFETY: the caller's contract.
    unsafe { instance_of(plugin) }.and_then(|instance| instance.gui.as_ref())
}

unsafe extern "C" fn init(plugin: *const clap_plugin) -> bool {
    // SAFETY: the host passes the plugin it created.
    if let Some(gui) = unsafe { gui_of(plugin) } {
        gui.bind_host();
    }
    true
}

unsafe extern "C" fn destroy(plugin: *const clap_plugin) {
    if plugin.is_null() {
        return;
    }
    record_lifecycle_event("plugin_destroy");
    LIVE_INSTANCES.fetch_sub(1, Ordering::SeqCst);
    if PROCESS_WHILE_DEINITED.swap(0, Ordering::SeqCst) > 0 {
        record_lifecycle_event("process_while_deinited");
    }
    // SAFETY: `plugin` is non-null and live until `destroy` returns.
    let data = unsafe { (*plugin).plugin_data };
    if !data.is_null() {
        // SAFETY: CLAP calls `destroy` once per instance, so the instance box
        // `create_plugin` leaked is reclaimed exactly once.
        drop(unsafe { Box::from_raw(data as *mut ClapInstance) });
    }
    // SAFETY: as above, for the plugin box `create_plugin` leaked.
    drop(unsafe { Box::from_raw(plugin as *mut clap_plugin) });
}

unsafe extern "C" fn activate(
    plugin: *const clap_plugin,
    _sample_rate: f64,
    min_frames_count: u32,
    _max_frames_count: u32,
) -> bool {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) => {
            instance
                .echo
                .activate_latency(instance.long_delay_requested.load(Ordering::Relaxed));
            instance.echo.reset();
            instance.voice.reset();
            instance.echo.record_declared_min_frames(min_frames_count);
            true
        }
        None => false,
    }
}

unsafe extern "C" fn deactivate(_plugin: *const clap_plugin) {}

unsafe extern "C" fn start_processing(plugin: *const clap_plugin) -> bool {
    // SAFETY: the host passes the plugin it created.
    unsafe { instance_of(plugin) }.is_some_and(|instance| !instance.refuses_to_start_processing)
}

unsafe extern "C" fn stop_processing(_plugin: *const clap_plugin) {}

unsafe extern "C" fn reset(plugin: *const clap_plugin) {
    // SAFETY: the host passes the plugin it created.
    if let Some(instance) = unsafe { instance_of(plugin) } {
        instance.echo.reset();
        instance.voice.reset();
    }
}

unsafe extern "C" fn on_main_thread(_plugin: *const clap_plugin) {}

unsafe extern "C" fn get_extension(
    plugin: *const clap_plugin,
    extension_id: *const c_char,
) -> *const c_void {
    if extension_id.is_null() {
        return ptr::null();
    }
    // SAFETY: the host passes a NUL-terminated extension id.
    let id = unsafe { CStr::from_ptr(extension_id) };
    if id == CLAP_EXT_AUDIO_PORTS {
        return &raw const AUDIO_PORTS as *const c_void;
    }
    if id == CLAP_EXT_PARAMS {
        return &raw const PARAMS as *const c_void;
    }
    if id == CLAP_EXT_STATE {
        return &raw const STATE as *const c_void;
    }
    if id == CLAP_EXT_LATENCY {
        return &raw const LATENCY as *const c_void;
    }
    if id == CLAP_EXT_TAIL {
        return &raw const TAIL as *const c_void;
    }
    if id == CLAP_EXT_RENDER {
        return &raw const RENDER as *const c_void;
    }
    // SAFETY: the host passes the plugin it created.
    if id == CLAP_EXT_NOTE_PORTS && unsafe { instance_of(plugin) }.is_some_and(|i| i.instrument) {
        return &raw const NOTE_PORTS as *const c_void;
    }
    // SAFETY: the host passes the plugin it created.
    if id == CLAP_EXT_GUI && unsafe { gui_of(plugin) }.is_some() {
        return &raw const GUI as *const c_void;
    }
    #[cfg(unix)]
    // SAFETY: as above.
    if id == CLAP_EXT_TIMER_SUPPORT && unsafe { gui_of(plugin) }.is_some() {
        return &raw const crate::clap_run_loop::TIMER_SUPPORT as *const c_void;
    }
    #[cfg(unix)]
    // SAFETY: as above.
    if id == CLAP_EXT_POSIX_FD_SUPPORT && unsafe { gui_of(plugin) }.is_some() {
        return &raw const crate::clap_run_loop::POSIX_FD_SUPPORT as *const c_void;
    }
    ptr::null()
}
