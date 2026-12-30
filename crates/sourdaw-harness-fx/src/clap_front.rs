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

use crate::clap_gui::{GuiFixture, COMMAND_PARAM_ID, GUI};
use crate::echo::{
    Echo, GainPoints, ProcessCalls, CHANNELS, ECHO_FRAMES, GAIN_DEFAULT, GAIN_MAX, GAIN_MIN,
    LATENCY_FRAMES,
};
use crate::note_voice::NoteVoice;
use crate::state::CHUNK_BYTES;
use clap_sys::entry::clap_plugin_entry;
use clap_sys::events::{
    clap_event_note, clap_event_param_value, clap_input_events, clap_output_events,
    CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_NOTE_OFF, CLAP_EVENT_NOTE_ON, CLAP_EVENT_PARAM_VALUE,
};
use clap_sys::ext::audio_ports::{
    clap_audio_port_info, clap_plugin_audio_ports, CLAP_AUDIO_PORT_IS_MAIN, CLAP_EXT_AUDIO_PORTS,
    CLAP_PORT_MONO, CLAP_PORT_STEREO,
};
use clap_sys::ext::gui::CLAP_EXT_GUI;
use clap_sys::ext::latency::{clap_plugin_latency, CLAP_EXT_LATENCY};
use clap_sys::ext::note_ports::{
    clap_note_port_info, clap_plugin_note_ports, CLAP_EXT_NOTE_PORTS, CLAP_NOTE_DIALECT_CLAP,
};
use clap_sys::ext::params::{
    clap_param_info, clap_plugin_params, CLAP_EXT_PARAMS, CLAP_PARAM_IS_AUTOMATABLE,
    CLAP_PARAM_IS_STEPPED,
};
#[cfg(unix)]
use clap_sys::ext::posix_fd_support::CLAP_EXT_POSIX_FD_SUPPORT;
use clap_sys::ext::render::{
    clap_plugin_render, clap_plugin_render_mode, CLAP_EXT_RENDER, CLAP_RENDER_REALTIME,
};
use clap_sys::ext::state::{clap_plugin_state, CLAP_EXT_STATE};
use clap_sys::ext::tail::{clap_plugin_tail, CLAP_EXT_TAIL};
#[cfg(unix)]
use clap_sys::ext::timer_support::CLAP_EXT_TIMER_SUPPORT;
use clap_sys::factory::plugin_factory::{clap_plugin_factory, CLAP_PLUGIN_FACTORY_ID};
use clap_sys::host::clap_host;
use clap_sys::id::{clap_id, CLAP_INVALID_ID};
use clap_sys::plugin::{clap_plugin, clap_plugin_descriptor};
use clap_sys::process::{
    clap_process, clap_process_status, CLAP_PROCESS_CONTINUE, CLAP_PROCESS_ERROR,
};
use clap_sys::stream::{clap_istream, clap_ostream};
use clap_sys::string_sizes::{CLAP_NAME_SIZE, CLAP_PATH_SIZE};
use clap_sys::version::CLAP_VERSION;
use std::cell::Cell;
use std::ffi::{c_char, c_void, CStr};
use std::fs::OpenOptions;
use std::io::Write;
use std::mem::size_of;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Mutex;

/// The class that renders offline when asked.
pub const CLAP_PLUGIN_ID: &str = "com.sourdaw.harness-fx";
/// The class whose `clap.render` declares a hard real-time requirement.
pub const CLAP_HARD_REALTIME_PLUGIN_ID: &str = "com.sourdaw.harness-fx.hard-realtime";
/// The class that fails one process call.
pub const CLAP_PROCESS_ERROR_PLUGIN_ID: &str = "com.sourdaw.harness-fx.process-error";
/// The class that refuses to start processing.
pub const CLAP_START_REFUSED_PLUGIN_ID: &str = "com.sourdaw.harness-fx.start-refused";
/// The class with an embedded editor.
pub const CLAP_EDITOR_PLUGIN_ID: &str = "com.sourdaw.harness-fx.editor";
/// The instrument class: it sounds the notes it is sent.
pub const CLAP_INSTRUMENT_PLUGIN_ID: &str = "com.sourdaw.harness-fx.instrument";
/// A zero-latency effect whose stereo output exposes two distinct detector rows.
pub const CLAP_DETECTOR_PLUGIN_ID: &str = "com.sourdaw.harness-fx.detector";
pub const CLAP_DETECTOR_PORT_ID: u32 = 47;
pub const CLAP_ALTERNATE_DETECTOR_PORT_ID: u32 = 93;
pub const CLAP_AUX_INSTRUMENT_PLUGIN_ID: &str = "com.sourdaw.harness-fx.aux-instrument";
pub const CLAP_AUX_REORDERED_PLUGIN_ID: &str = "com.sourdaw.harness-fx.aux-reordered";
pub const CLAP_MONO_AUX_PLUGIN_ID: &str = "com.sourdaw.harness-fx.mono-aux";
pub const CLAP_MONO_AUX_LAST_PLUGIN_ID: &str = "com.sourdaw.harness-fx.mono-aux-last";
pub const CLAP_MONO_AUX_PORT_ID: u32 = 42;
pub const CLAP_AUX_A_PORT_ID: u32 = 12;
pub const CLAP_AUX_B_PORT_ID: u32 = 81;
/// The `Gain` parameter's id, in both formats.
pub const GAIN_PARAM_ID: u32 = 0;
pub const CLAP_VARIABLE_DELAY_PLUGIN_ID: &str = "com.sourdaw.harness-fx.variable-delay";
/// Selects the next activation's delay: `0` is 64 frames, `1` is 128 frames.
pub const LATENCY_SELECTION_PARAM_ID: u32 = 2;

static VARIABLE_DELAY_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.variable-delay\0";
static VARIABLE_DELAY_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Fx Variable Delay\0";
static VARIABLE_DELAY_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    VARIABLE_DELAY_PLUGIN_ID,
    VARIABLE_DELAY_PLUGIN_NAME,
    &FEATURES,
);

static PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx\0";
static HARD_REALTIME_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.hard-realtime\0";
static PROCESS_ERROR_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.process-error\0";
static START_REFUSED_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.start-refused\0";
static EDITOR_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.editor\0";
static INSTRUMENT_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.instrument\0";
static DETECTOR_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.detector\0";
static AUX_INSTRUMENT_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.aux-instrument\0";
static AUX_REORDERED_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.aux-reordered\0";
static MONO_AUX_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.mono-aux\0";
static MONO_AUX_LAST_PLUGIN_ID: &[u8] = b"com.sourdaw.harness-fx.mono-aux-last\0";
static MONO_AUX_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Mono Aux\0";
static MONO_AUX_LAST_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Mono Aux Last\0";
static AUX_REORDERED_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Aux Reordered\0";
static AUX_INSTRUMENT_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Aux Instrument\0";
static DETECTOR_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Detector\0";
static PLUGIN_NAME: &[u8] = b"Sourdaw Harness Fx\0";
static HARD_REALTIME_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Fx Hard Realtime\0";
static PROCESS_ERROR_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Fx Process Error\0";
static START_REFUSED_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Fx Start Refused\0";
static EDITOR_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Fx Editor\0";
static INSTRUMENT_PLUGIN_NAME: &[u8] = b"Sourdaw Harness Fx Instrument\0";
static PLUGIN_VENDOR: &[u8] = b"Sourdaw\0";
static PLUGIN_VERSION: &[u8] = concat!(env!("CARGO_PKG_VERSION"), "\0").as_bytes();
static FEATURE_AUDIO_EFFECT: &[u8] = b"audio-effect\0";
static FEATURE_INSTRUMENT: &[u8] = b"instrument\0";
static FEATURE_STEREO: &[u8] = b"stereo\0";

/// A null-terminated static array of C string pointers, as
/// `clap_plugin_descriptor.features` requires. Every pointer is `as_ptr()` of a
/// `'static` byte string, so sharing it across threads is sound.
struct StaticCStrList<const N: usize>([*const c_char; N]);

// SAFETY: every pointer addresses immutable `'static` bytes.
unsafe impl<const N: usize> Sync for StaticCStrList<N> {}

static FEATURES: StaticCStrList<3> = StaticCStrList([
    FEATURE_AUDIO_EFFECT.as_ptr() as *const c_char,
    FEATURE_STEREO.as_ptr() as *const c_char,
    ptr::null(),
]);

static INSTRUMENT_FEATURES: StaticCStrList<3> = StaticCStrList([
    FEATURE_INSTRUMENT.as_ptr() as *const c_char,
    FEATURE_STEREO.as_ptr() as *const c_char,
    ptr::null(),
]);

const fn descriptor(
    id: &'static [u8],
    name: &'static [u8],
    features: &'static StaticCStrList<3>,
) -> clap_plugin_descriptor {
    clap_plugin_descriptor {
        clap_version: CLAP_VERSION,
        id: id.as_ptr() as *const c_char,
        name: name.as_ptr() as *const c_char,
        vendor: PLUGIN_VENDOR.as_ptr() as *const c_char,
        url: ptr::null(),
        manual_url: ptr::null(),
        support_url: ptr::null(),
        version: PLUGIN_VERSION.as_ptr() as *const c_char,
        description: ptr::null(),
        features: features.0.as_ptr(),
    }
}

static DESCRIPTOR: clap_plugin_descriptor = descriptor(PLUGIN_ID, PLUGIN_NAME, &FEATURES);
static HARD_REALTIME_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    HARD_REALTIME_PLUGIN_ID,
    HARD_REALTIME_PLUGIN_NAME,
    &FEATURES,
);
static PROCESS_ERROR_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    PROCESS_ERROR_PLUGIN_ID,
    PROCESS_ERROR_PLUGIN_NAME,
    &FEATURES,
);
static START_REFUSED_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    START_REFUSED_PLUGIN_ID,
    START_REFUSED_PLUGIN_NAME,
    &FEATURES,
);
static EDITOR_DESCRIPTOR: clap_plugin_descriptor =
    descriptor(EDITOR_PLUGIN_ID, EDITOR_PLUGIN_NAME, &FEATURES);
static INSTRUMENT_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    INSTRUMENT_PLUGIN_ID,
    INSTRUMENT_PLUGIN_NAME,
    &INSTRUMENT_FEATURES,
);

static DETECTOR_DESCRIPTOR: clap_plugin_descriptor =
    descriptor(DETECTOR_PLUGIN_ID, DETECTOR_PLUGIN_NAME, &FEATURES);

static AUX_INSTRUMENT_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    AUX_INSTRUMENT_PLUGIN_ID,
    AUX_INSTRUMENT_PLUGIN_NAME,
    &INSTRUMENT_FEATURES,
);

static AUX_REORDERED_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    AUX_REORDERED_PLUGIN_ID,
    AUX_REORDERED_PLUGIN_NAME,
    &INSTRUMENT_FEATURES,
);

static MONO_AUX_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    MONO_AUX_PLUGIN_ID,
    MONO_AUX_PLUGIN_NAME,
    &INSTRUMENT_FEATURES,
);
static MONO_AUX_LAST_DESCRIPTOR: clap_plugin_descriptor = descriptor(
    MONO_AUX_LAST_PLUGIN_ID,
    MONO_AUX_LAST_PLUGIN_NAME,
    &INSTRUMENT_FEATURES,
);

#[derive(Clone, Copy)]
enum AuxOutputOrder {
    ReturnBFirst,
    ReturnAFirst,
    MonoFirst,
    MonoLast,
}

impl AuxOutputOrder {
    fn outputs(self) -> &'static [InstrumentOutput] {
        match self {
            Self::ReturnBFirst => &RETURN_B_FIRST_OUTPUTS,
            Self::ReturnAFirst => &RETURN_A_FIRST_OUTPUTS,
            Self::MonoFirst => &MONO_FIRST_OUTPUTS,
            Self::MonoLast => &MONO_LAST_OUTPUTS,
        }
    }
}

/// One instance, boxed behind `clap_plugin.plugin_data`.
struct ClapInstance {
    echo: Echo,
    variable_delay: bool,
    long_delay_requested: AtomicBool,
    host: *const clap_host,
    hard_realtime: bool,
    refuses_to_start_processing: bool,
    process_calls: ProcessCalls,
    gui: Option<GuiFixture>,
    /// Whether this is the instrument class, which sounds notes in place of
    /// echoing its input.
    instrument: bool,
    auxiliary_outputs: Option<AuxOutputOrder>,
    aux_phase: Cell<u8>,
    detector: bool,
    reordered_detector_inputs: bool,
    voice: NoteVoice,
}

impl ClapInstance {
    fn select_latency(&self, value: f64) {
        if value != 0.0 && value != 1.0 {
            return;
        }

        let long_delay = value == 1.0;
        let previous = self
            .long_delay_requested
            .swap(long_delay, Ordering::Relaxed);
        if previous == long_delay || self.host.is_null() {
            return;
        }

        // SAFETY: the host outlives the plugin; restart requests are thread-safe.
        if let Some(request_restart) = unsafe { (*self.host).request_restart } {
            // SAFETY: this callback belongs to the same live host.
            unsafe { request_restart(self.host) };
        }
    }
}

/// How one class departs from the plain effect.
#[derive(Clone, Copy, Default)]
struct Departures {
    variable_delay: bool,
    hard_realtime: bool,
    fails_a_process_call: bool,
    refuses_to_start_processing: bool,
    has_editor: bool,
    instrument: bool,
    auxiliary_outputs: Option<AuxOutputOrder>,
    detector: bool,
}

// ── Entry and factory ───────────────────────────────────────────────────

/// Whether `clap_entry.init` is currently paired with no subsequent `deinit`.
/// Checked on the audio thread in `process` using a single atomic load.
static ENTRY_ACTIVE: AtomicBool = AtomicBool::new(false);
/// A fixture file beside the bundle selects the declaration order for each load.
static REORDER_DETECTOR_INPUTS: AtomicBool = AtomicBool::new(false);
/// Detects overlapping `entry_init` / `entry_deinit` calls across threads.
static ENTRY_TRANSITION_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
/// Number of currently live `clap_plugin` instances created from this DSO.
static LIVE_INSTANCES: AtomicU32 = AtomicU32::new(0);
/// Number of `process` calls observed while `ENTRY_ACTIVE` was false.
static PROCESS_WHILE_DEINITED: AtomicU32 = AtomicU32::new(0);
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
    12
}

unsafe extern "C" fn plugin_descriptor(
    _factory: *const clap_plugin_factory,
    index: u32,
) -> *const clap_plugin_descriptor {
    match index {
        0 => &raw const DESCRIPTOR,
        1 => &raw const HARD_REALTIME_DESCRIPTOR,
        2 => &raw const PROCESS_ERROR_DESCRIPTOR,
        3 => &raw const START_REFUSED_DESCRIPTOR,
        4 => &raw const EDITOR_DESCRIPTOR,
        5 => &raw const INSTRUMENT_DESCRIPTOR,
        6 => &raw const DETECTOR_DESCRIPTOR,
        7 => &raw const AUX_INSTRUMENT_DESCRIPTOR,
        8 => &raw const AUX_REORDERED_DESCRIPTOR,
        9 => &raw const MONO_AUX_DESCRIPTOR,
        10 => &raw const MONO_AUX_LAST_DESCRIPTOR,
        11 => &raw const VARIABLE_DELAY_DESCRIPTOR,
        _ => ptr::null(),
    }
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
    let (desc, departures) = if requested == PLUGIN_ID {
        (&raw const DESCRIPTOR, Departures::default())
    } else if requested == VARIABLE_DELAY_PLUGIN_ID {
        let departures = Departures {
            variable_delay: true,
            ..Departures::default()
        };
        (&raw const VARIABLE_DELAY_DESCRIPTOR, departures)
    } else if requested == HARD_REALTIME_PLUGIN_ID {
        let departures = Departures {
            hard_realtime: true,
            ..Departures::default()
        };
        (&raw const HARD_REALTIME_DESCRIPTOR, departures)
    } else if requested == PROCESS_ERROR_PLUGIN_ID {
        let departures = Departures {
            fails_a_process_call: true,
            ..Departures::default()
        };
        (&raw const PROCESS_ERROR_DESCRIPTOR, departures)
    } else if requested == START_REFUSED_PLUGIN_ID {
        let departures = Departures {
            refuses_to_start_processing: true,
            ..Departures::default()
        };
        (&raw const START_REFUSED_DESCRIPTOR, departures)
    } else if requested == EDITOR_PLUGIN_ID {
        let departures = Departures {
            has_editor: true,
            ..Departures::default()
        };
        (&raw const EDITOR_DESCRIPTOR, departures)
    } else if requested == INSTRUMENT_PLUGIN_ID {
        let departures = Departures {
            instrument: true,
            ..Departures::default()
        };
        (&raw const INSTRUMENT_DESCRIPTOR, departures)
    } else if requested == AUX_INSTRUMENT_PLUGIN_ID {
        let departures = Departures {
            instrument: true,
            auxiliary_outputs: Some(AuxOutputOrder::ReturnBFirst),
            ..Departures::default()
        };
        (&raw const AUX_INSTRUMENT_DESCRIPTOR, departures)
    } else if requested == AUX_REORDERED_PLUGIN_ID {
        let departures = Departures {
            instrument: true,
            auxiliary_outputs: Some(AuxOutputOrder::ReturnAFirst),
            ..Departures::default()
        };
        (&raw const AUX_REORDERED_DESCRIPTOR, departures)
    } else if requested == MONO_AUX_PLUGIN_ID || requested == MONO_AUX_LAST_PLUGIN_ID {
        let (desc, order) = if requested == MONO_AUX_PLUGIN_ID {
            (&raw const MONO_AUX_DESCRIPTOR, AuxOutputOrder::MonoFirst)
        } else {
            (
                &raw const MONO_AUX_LAST_DESCRIPTOR,
                AuxOutputOrder::MonoLast,
            )
        };
        let departures = Departures {
            instrument: true,
            auxiliary_outputs: Some(order),
            ..Departures::default()
        };
        (desc, departures)
    } else if requested == DETECTOR_PLUGIN_ID {
        let departures = Departures {
            detector: true,
            ..Departures::default()
        };
        (&raw const DETECTOR_DESCRIPTOR, departures)
    } else {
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
unsafe fn instance_of<'a>(plugin: *const clap_plugin) -> Option<&'a ClapInstance> {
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

/// Render the block, applying each parameter write on the sample its event's
/// `time` names. Allocation- and
/// lock-free — pointer arithmetic over host-owned buffers only — save for a
/// `Command` the editor class carries out (see [`crate::clap_gui`]).
unsafe extern "C" fn process(
    plugin: *const clap_plugin,
    process: *const clap_process,
) -> clap_process_status {
    if process.is_null() {
        return CLAP_PROCESS_ERROR;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return CLAP_PROCESS_ERROR;
    };
    // SAFETY: `process` is valid for the duration of this call.
    let process = unsafe { &*process };
    if !ENTRY_ACTIVE.load(Ordering::Relaxed) {
        PROCESS_WHILE_DEINITED.fetch_add(1, Ordering::Relaxed);
    }
    instance.echo.record_block_frames(process.frames_count);
    if instance.process_calls.this_call_fails() {
        return CLAP_PROCESS_ERROR;
    }
    if instance.detector {
        // SAFETY: the host gives this class the bus tables it declared.
        return unsafe { render_detector(process, instance.reordered_detector_inputs) };
    }
    // SAFETY: `in_events` is valid for the duration of this call.
    let mut gain_points = unsafe { read_parameter_events(instance, process.in_events) };
    if instance.instrument {
        // SAFETY: the event list and bus tables are valid for this call.
        unsafe { render_notes(instance, &mut gain_points, process) };
    } else {
        // SAFETY: the bus tables are valid for the duration of this call.
        unsafe { render_block(&instance.echo, &mut gain_points, process) };
    }
    // A block with no bus to render still ends on its last point.
    gain_points.apply_all(&instance.echo);
    CLAP_PROCESS_CONTINUE
}

/// Collect the list's `Gain` points, each at its event's `time`, and carry out
/// any editor `Command` at once.
///
/// # Safety
/// `in_events`, when non-null, must be a live `clap_input_events`.
unsafe fn read_parameter_events(
    instance: &ClapInstance,
    in_events: *const clap_input_events,
) -> GainPoints {
    let mut gain_points = GainPoints::new();
    if in_events.is_null() {
        return gain_points;
    }
    // SAFETY: the caller guarantees the list is live.
    let events = unsafe { &*in_events };
    let (Some(size), Some(get)) = (events.size, events.get) else {
        return gain_points;
    };
    // SAFETY: the list's own callbacks, called on the list they belong to.
    let count = unsafe { size(in_events) };
    for index in 0..count {
        // SAFETY: as above; `index` is below the list's own count.
        let header = unsafe { get(in_events, index) };
        if header.is_null() {
            continue;
        }
        // SAFETY: a non-null header the list handed out is readable.
        let header_ref = unsafe { &*header };
        if header_ref.space_id != CLAP_CORE_EVENT_SPACE_ID
            || header_ref.type_ != CLAP_EVENT_PARAM_VALUE
            || (header_ref.size as usize) < size_of::<clap_event_param_value>()
        {
            continue;
        }
        // SAFETY: a core-space param-value event of at least that size is a
        // `clap_event_param_value`.
        let event = unsafe { &*(header as *const clap_event_param_value) };
        if event.param_id == GAIN_PARAM_ID {
            gain_points.push(header_ref.time, event.value);
        } else if event.param_id == LATENCY_SELECTION_PARAM_ID && instance.variable_delay {
            instance.select_latency(event.value);
        } else if event.param_id == COMMAND_PARAM_ID {
            if let Some(gui) = instance.gui.as_ref() {
                gui.run_command(event.value);
            }
        }
    }
    gain_points
}

/// # Safety
/// The bus tables `process` names must be valid for its `frames_count`.
unsafe fn render_block(echo: &Echo, gain_points: &mut GainPoints, process: &clap_process) {
    if process.audio_outputs.is_null() || process.audio_outputs_count == 0 {
        return;
    }
    // SAFETY: the caller guarantees the output table is valid.
    let output = unsafe { &*process.audio_outputs };
    if output.data32.is_null() || (output.channel_count as usize) < CHANNELS {
        return;
    }
    let input = if process.audio_inputs.is_null() || process.audio_inputs_count == 0 {
        None
    } else {
        // SAFETY: the caller guarantees the input table is valid.
        Some(unsafe { &*process.audio_inputs })
    }
    .filter(|input| !input.data32.is_null() && input.channel_count as usize >= CHANNELS);

    for frame in 0..process.frames_count as usize {
        let mut sample_in = [0.0; CHANNELS];
        if let Some(input) = input {
            for (channel, sample) in sample_in.iter_mut().enumerate() {
                // SAFETY: `channel < CHANNELS <= channel_count`, so the entry
                // is inside the channel table.
                let entry = unsafe { input.data32.add(channel) };
                // SAFETY: `entry` is a table slot, as above.
                let channel_buffer = unsafe { *entry };
                // SAFETY: `frame < frames_count`.
                let source = unsafe { channel_buffer.add(frame) };
                // SAFETY: `source` is inside the channel buffer, as above.
                *sample = unsafe { *source };
            }
        }
        gain_points.apply_due(echo, frame as u32);
        let sample_out = echo.next_frame(sample_in);
        for (channel, sample) in sample_out.iter().enumerate() {
            // SAFETY: as above, for the output bus.
            let entry = unsafe { output.data32.add(channel) };
            // SAFETY: `entry` is a table slot, as above.
            let channel_buffer = unsafe { *entry };
            // SAFETY: `frame < frames_count`, as above.
            let target = unsafe { channel_buffer.add(frame) };
            // SAFETY: `target` is inside the output channel buffer.
            unsafe { *target = *sample };
        }
    }
}

/// Return the main channels at unity plus the independently weighted
/// alternate (left) and selected (right) detector inputs.
///
/// # Safety
/// The process bus tables and their frames are live for this call.
unsafe fn render_detector(process: &clap_process, reordered: bool) -> clap_process_status {
    if process.audio_inputs_count != 3 || process.audio_outputs_count != 1 {
        return CLAP_PROCESS_ERROR;
    }
    // SAFETY: this class declares three inputs and one output.
    let inputs = unsafe { std::slice::from_raw_parts(process.audio_inputs, 3) };
    // SAFETY: the host supplies the one output bus this class declares.
    let output = unsafe { &*process.audio_outputs };
    let frames = process.frames_count as usize;
    // SAFETY: the declared main input has two channels.
    let programme_channels = unsafe { std::slice::from_raw_parts(inputs[0].data32, 2) };
    // SAFETY: the declared main output has two channel pointers.
    let output_channels = unsafe { std::slice::from_raw_parts(output.data32, 2) };
    let alternate = detector_row(1, reordered);
    let selected = detector_row(2, reordered);
    for (channel, (detector, gain)) in [(&inputs[alternate], 2.0), (&inputs[selected], 4.0)]
        .into_iter()
        .enumerate()
    {
        // SAFETY: each detector bus declares one channel.
        let detector_channel = unsafe { *detector.data32 };
        // SAFETY: the host supplies `frames` in each programme channel.
        let programme = unsafe { std::slice::from_raw_parts(programme_channels[channel], frames) };
        // SAFETY: the detector bus is mono and its one channel holds `frames`.
        let detector = unsafe { std::slice::from_raw_parts(detector_channel, frames) };
        // SAFETY: the host supplies a distinct output scratch for these frames.
        let result = unsafe { std::slice::from_raw_parts_mut(output_channels[channel], frames) };
        for ((result, programme), detector) in result.iter_mut().zip(programme).zip(detector) {
            *result = *programme + gain * detector;
        }
    }
    CLAP_PROCESS_CONTINUE
}

/// Render the block of the instrument class: the voice's level in both
/// channels, each note applied on the sample its event names.
///
/// # Safety
/// The event list and the bus tables `process` names must be valid for its
/// `frames_count`.
unsafe fn render_notes(
    instance: &ClapInstance,
    gain_points: &mut GainPoints,
    process: &clap_process,
) {
    if process.audio_outputs.is_null() || process.audio_outputs_count == 0 {
        return;
    }
    // SAFETY: the caller guarantees the output table is valid.
    let outputs = unsafe {
        std::slice::from_raw_parts(process.audio_outputs, process.audio_outputs_count as usize)
    };
    let tags = instance.auxiliary_outputs.map_or(
        ORIGINAL_INSTRUMENT_OUTPUT.as_slice(),
        AuxOutputOrder::outputs,
    );
    let events = if process.in_events.is_null() {
        None
    } else {
        // SAFETY: the caller guarantees the list is live.
        Some(unsafe { &*process.in_events })
    };
    let (count, get) = match events.and_then(|events| Some((events.size?, events.get?))) {
        // SAFETY: the list's own callback, called on the list it belongs to.
        Some((size, get)) => (unsafe { size(process.in_events) }, Some(get)),
        None => (0, None),
    };
    let mut next_event = 0;
    for frame in 0..process.frames_count {
        gain_points.apply_due(&instance.echo, frame);
        while let Some(get) = get.filter(|_| next_event < count) {
            // SAFETY: as above; `next_event` is below the list's own count.
            let header = unsafe { get(process.in_events, next_event) };
            // SAFETY: a non-null header the list handed out is readable.
            let Some(header_ref) = (unsafe { header.as_ref() }) else {
                next_event += 1;
                continue;
            };
            if header_ref.time > frame {
                break;
            }
            next_event += 1;
            if header_ref.space_id != CLAP_CORE_EVENT_SPACE_ID
                || (header_ref.size as usize) < size_of::<clap_event_note>()
            {
                continue;
            }
            // SAFETY: a core-space note event of at least that size is a
            // `clap_event_note`.
            let note = unsafe { &*(header as *const clap_event_note) };
            match header_ref.type_ {
                CLAP_EVENT_NOTE_ON => {
                    instance.voice.note_on(note.key, note.velocity as f32);
                    instance.aux_phase.set(0);
                }
                CLAP_EVENT_NOTE_OFF => instance.voice.note_off(note.key),
                _ => {}
            }
        }
        let mut level = instance.voice.level(instance.echo.gain() as f32);
        if instance.auxiliary_outputs.is_some() {
            // A period co-prime to the callback block makes a repeated block audible.
            let phase = instance.aux_phase.get();
            instance
                .aux_phase
                .set(if phase == 112 { 0 } else { phase + 1 });
            if phase >= 56 {
                level = -level;
            }
        }
        for (output, (_, _, tag)) in outputs.iter().zip(tags) {
            if output.data32.is_null() || (output.channel_count as usize) < tag.len() {
                continue;
            }
            for (channel, factor) in tag.iter().enumerate() {
                // SAFETY: the checked output has all declared channel pointers.
                let channel_ptr = unsafe { output.data32.add(channel) };
                // SAFETY: the live CLAP output table owns this channel pointer.
                let samples = unsafe { *channel_ptr };
                // SAFETY: frame is below the frame count the output buffer holds.
                let sample = unsafe { samples.add(frame as usize) };
                // SAFETY: the host granted this output channel for the process block.
                unsafe { *sample = level * factor };
            }
        }
    }
}

// ── clap.note-ports ─────────────────────────────────────────────────────

static NOTE_PORTS: clap_plugin_note_ports = clap_plugin_note_ports {
    count: Some(note_port_count),
    get: Some(note_port_get),
};

/// One note input port, speaking the CLAP dialect this host's events are in.
unsafe extern "C" fn note_port_count(_plugin: *const clap_plugin, is_input: bool) -> u32 {
    u32::from(is_input)
}

unsafe extern "C" fn note_port_get(
    _plugin: *const clap_plugin,
    index: u32,
    is_input: bool,
    info: *mut clap_note_port_info,
) -> bool {
    if info.is_null() || index != 0 || !is_input {
        return false;
    }
    // SAFETY: `info` is a valid out parameter.
    unsafe {
        *info = clap_note_port_info {
            id: 0,
            supported_dialects: CLAP_NOTE_DIALECT_CLAP,
            preferred_dialect: CLAP_NOTE_DIALECT_CLAP,
            name: c_name(b"Notes\0"),
        }
    };
    true
}

// ── clap.audio-ports ────────────────────────────────────────────────────

fn detector_row(row: usize, reordered: bool) -> usize {
    match (row, reordered) {
        (1, true) => 2,
        (2, true) => 1,
        _ => row,
    }
}

static AUDIO_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
    count: Some(audio_port_count),
    get: Some(audio_port_get),
};

type InstrumentOutput = (u32, &'static [u8], &'static [f32]);
const ORIGINAL_INSTRUMENT_OUTPUT: [InstrumentOutput; 1] = [(0, b"Output\0", &[1.0, 1.0])];
const PROGRAMME_OUTPUT: InstrumentOutput = (0, b"Programme\0", &[0.5, -0.25]);
const RETURN_A: InstrumentOutput = (CLAP_AUX_A_PORT_ID, b"Return A\0", &[0.25, 0.5]);
const RETURN_B: InstrumentOutput = (CLAP_AUX_B_PORT_ID, b"Return B\0", &[-0.375, 0.125]);
const MONO_RETURN: InstrumentOutput = (CLAP_MONO_AUX_PORT_ID, b"Mono Return\0", &[0.375]);
const MONO_FIRST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, MONO_RETURN, RETURN_B];
const MONO_LAST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, RETURN_B, MONO_RETURN];
const RETURN_B_FIRST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, RETURN_B, RETURN_A];
const RETURN_A_FIRST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, RETURN_A, RETURN_B];

/// One stereo output; an effect has a stereo input as well, an instrument none.
unsafe extern "C" fn audio_port_count(plugin: *const clap_plugin, is_input: bool) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if is_input && instance.instrument => 0,
        Some(instance) if is_input && instance.detector => 3,
        Some(instance) if !is_input => instance
            .auxiliary_outputs
            .map_or(1, |order| order.outputs().len() as u32),
        _ => 1,
    }
}

unsafe extern "C" fn audio_port_get(
    plugin: *const clap_plugin,
    index: u32,
    is_input: bool,
    info: *mut clap_audio_port_info,
) -> bool {
    // SAFETY: the host passes the plugin it created.
    if info.is_null() || index >= unsafe { audio_port_count(plugin, is_input) } {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let reordered =
        unsafe { instance_of(plugin) }.is_some_and(|instance| instance.reordered_detector_inputs);
    let index = if is_input {
        detector_row(index as usize, reordered)
    } else {
        index as usize
    };
    // SAFETY: the host passes the plugin it created.
    let auxiliary = unsafe { instance_of(plugin) }.and_then(|i| i.auxiliary_outputs);
    let (id, label, flags, channels, port_type) = match (index, is_input, auxiliary) {
        (index, false, Some(order)) => {
            let (id, label, samples) = order.outputs()[index];
            let flags = if index == 0 {
                CLAP_AUDIO_PORT_IS_MAIN
            } else {
                0
            };
            (
                id,
                label,
                flags,
                samples.len() as u32,
                if samples.len() == 1 {
                    CLAP_PORT_MONO
                } else {
                    CLAP_PORT_STEREO
                },
            )
        }
        (0, true, _) => (
            0,
            b"Input\0".as_slice(),
            CLAP_AUDIO_PORT_IS_MAIN,
            2,
            CLAP_PORT_STEREO,
        ),
        (0, false, _) => (
            0,
            b"Output\0".as_slice(),
            CLAP_AUDIO_PORT_IS_MAIN,
            2,
            CLAP_PORT_STEREO,
        ),
        (1, true, _) => (
            CLAP_ALTERNATE_DETECTOR_PORT_ID,
            b"Alternate detector\0".as_slice(),
            0,
            1,
            CLAP_PORT_MONO,
        ),
        (2, true, _) => (
            CLAP_DETECTOR_PORT_ID,
            b"Detector\0".as_slice(),
            0,
            1,
            CLAP_PORT_MONO,
        ),
        _ => return false,
    };
    // SAFETY: `info` is a valid out parameter.
    unsafe {
        *info = clap_audio_port_info {
            id,
            name: c_name(label),
            flags,
            channel_count: channels,
            port_type: port_type.as_ptr(),
            in_place_pair: CLAP_INVALID_ID,
        }
    };
    true
}

fn c_name(label: &[u8]) -> [c_char; CLAP_NAME_SIZE] {
    let mut name = [0 as c_char; CLAP_NAME_SIZE];
    for (slot, byte) in name.iter_mut().zip(label.iter()) {
        *slot = *byte as c_char;
    }
    name
}

// ── clap.params ─────────────────────────────────────────────────────────

static PARAMS: clap_plugin_params = clap_plugin_params {
    count: Some(param_count),
    get_info: Some(param_get_info),
    get_value: Some(param_get_value),
    value_to_text: Some(param_value_to_text),
    text_to_value: Some(param_text_to_value),
    flush: Some(param_flush),
};

unsafe extern "C" fn param_count(plugin: *const clap_plugin) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if instance.gui.is_some() || instance.variable_delay => 2,
        _ => 1,
    }
}

/// The highest `Command` value; `0` issues nothing.
const COMMAND_MAX: f64 = 5.0;

unsafe extern "C" fn param_get_info(
    plugin: *const clap_plugin,
    index: u32,
    info: *mut clap_param_info,
) -> bool {
    if info.is_null() {
        return false;
    }
    let described = match index {
        0 => clap_param_info {
            id: GAIN_PARAM_ID as clap_id,
            flags: CLAP_PARAM_IS_AUTOMATABLE,
            cookie: ptr::null_mut(),
            name: c_name(b"Gain\0"),
            module: [0; CLAP_PATH_SIZE],
            min_value: GAIN_MIN,
            max_value: GAIN_MAX,
            default_value: GAIN_DEFAULT,
        },
        // SAFETY: the host passes the plugin it created.
        1 if unsafe { instance_of(plugin) }.is_some_and(|instance| instance.variable_delay) => {
            clap_param_info {
                id: LATENCY_SELECTION_PARAM_ID,
                flags: CLAP_PARAM_IS_STEPPED,
                cookie: ptr::null_mut(),
                name: c_name(b"Latency selection\0"),
                module: [0; CLAP_PATH_SIZE],
                min_value: 0.0,
                max_value: 1.0,
                default_value: 0.0,
            }
        }
        // SAFETY: the host passes the plugin it created.
        1 if unsafe { gui_of(plugin) }.is_some() => clap_param_info {
            id: COMMAND_PARAM_ID as clap_id,
            flags: CLAP_PARAM_IS_AUTOMATABLE,
            cookie: ptr::null_mut(),
            name: c_name(b"Command\0"),
            module: [0; CLAP_PATH_SIZE],
            min_value: 0.0,
            max_value: COMMAND_MAX,
            default_value: 0.0,
        },
        _ => return false,
    };
    // SAFETY: `info` is a valid out parameter.
    unsafe { *info = described };
    true
}

unsafe extern "C" fn param_get_value(
    plugin: *const clap_plugin,
    param_id: clap_id,
    out_value: *mut f64,
) -> bool {
    if out_value.is_null() {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    let value = if param_id == GAIN_PARAM_ID {
        instance.echo.gain()
    } else if param_id == LATENCY_SELECTION_PARAM_ID && instance.variable_delay {
        if instance.long_delay_requested.load(Ordering::Relaxed) {
            1.0
        } else {
            0.0
        }
    } else if param_id == COMMAND_PARAM_ID && instance.gui.is_some() {
        0.0
    } else {
        return false;
    };
    // SAFETY: `out_value` is a valid out parameter.
    unsafe { *out_value = value };
    true
}

/// No display text: the host's tests read values, never their spelling.
unsafe extern "C" fn param_value_to_text(
    _plugin: *const clap_plugin,
    _param_id: clap_id,
    _value: f64,
    _out_buffer: *mut c_char,
    _out_buffer_capacity: u32,
) -> bool {
    false
}

unsafe extern "C" fn param_text_to_value(
    _plugin: *const clap_plugin,
    _param_id: clap_id,
    _param_value_text: *const c_char,
    _out_value: *mut f64,
) -> bool {
    false
}

/// `[active ? audio-thread : main-thread]`, never concurrent with `process`,
/// so it shares `process`'s allocation-free event reader.
unsafe extern "C" fn param_flush(
    plugin: *const clap_plugin,
    in_events: *const clap_input_events,
    _out_events: *const clap_output_events,
) {
    // SAFETY: the host passes the plugin it created.
    if let Some(instance) = unsafe { instance_of(plugin) } {
        // SAFETY: the host passes a live event list.
        unsafe { read_parameter_events(instance, in_events) }.apply_all(&instance.echo);
    }
}

// ── clap.state ──────────────────────────────────────────────────────────

static STATE: clap_plugin_state = clap_plugin_state {
    save: Some(state_save),
    load: Some(state_load),
};

unsafe extern "C" fn state_save(plugin: *const clap_plugin, stream: *const clap_ostream) -> bool {
    if stream.is_null() {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    // SAFETY: the host passes a live stream.
    let Some(write) = (unsafe { (*stream).write }) else {
        return false;
    };
    let mut chunk = instance.echo.save();
    if let Some(gui) = instance.gui.as_ref() {
        gui.append_record(&mut chunk);
    }
    let mut written = 0;
    while written < chunk.len() {
        let remaining = &chunk[written..];
        // SAFETY: `remaining` is valid for its length.
        let count = unsafe {
            write(
                stream,
                remaining.as_ptr() as *const c_void,
                remaining.len() as u64,
            )
        };
        if count <= 0 {
            return false;
        }
        written += count as usize;
    }
    true
}

unsafe extern "C" fn state_load(plugin: *const clap_plugin, stream: *const clap_istream) -> bool {
    if stream.is_null() {
        return false;
    }
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    // SAFETY: the host passes a live stream.
    let Some(read) = (unsafe { (*stream).read }) else {
        return false;
    };
    let mut chunk = [0u8; CHUNK_BYTES];
    let mut filled = 0;
    while filled < CHUNK_BYTES {
        let remaining = &mut chunk[filled..];
        // SAFETY: `remaining` is writable for its length.
        let count = unsafe {
            read(
                stream,
                remaining.as_mut_ptr() as *mut c_void,
                remaining.len() as u64,
            )
        };
        if count <= 0 {
            return false;
        }
        filled += count as usize;
    }
    instance.echo.load(&chunk)
}

// ── clap.latency, clap.tail ─────────────────────────────────────────────

static LATENCY: clap_plugin_latency = clap_plugin_latency {
    get: Some(latency_get),
};

/// The instrument answers instantly: no latency and no tail.
unsafe extern "C" fn latency_get(plugin: *const clap_plugin) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if instance.instrument || instance.detector => 0,
        Some(instance) => instance.echo.latency_frames(),
        None => LATENCY_FRAMES as u32,
    }
}

static TAIL: clap_plugin_tail = clap_plugin_tail {
    get: Some(tail_get),
};

unsafe extern "C" fn tail_get(plugin: *const clap_plugin) -> u32 {
    // SAFETY: the host passes the plugin it created.
    match unsafe { instance_of(plugin) } {
        Some(instance) if instance.instrument || instance.detector => 0,
        _ => ECHO_FRAMES as u32,
    }
}

// ── clap.render ─────────────────────────────────────────────────────────

static RENDER: clap_plugin_render = clap_plugin_render {
    has_hard_realtime_requirement: Some(render_has_hard_realtime_requirement),
    set: Some(render_set),
};

unsafe extern "C" fn render_has_hard_realtime_requirement(plugin: *const clap_plugin) -> bool {
    // SAFETY: the host passes the plugin it created.
    unsafe { instance_of(plugin) }.is_some_and(|instance| instance.hard_realtime)
}

/// Record the mode the host chose. A class with a hard real-time requirement
/// accepts only real-time rendering, as the CLAP header says it must.
unsafe extern "C" fn render_set(plugin: *const clap_plugin, mode: clap_plugin_render_mode) -> bool {
    // SAFETY: the host passes the plugin it created.
    let Some(instance) = (unsafe { instance_of(plugin) }) else {
        return false;
    };
    if instance.hard_realtime && mode != CLAP_RENDER_REALTIME {
        return false;
    }
    instance.echo.record_configured_mode(mode);
    true
}
