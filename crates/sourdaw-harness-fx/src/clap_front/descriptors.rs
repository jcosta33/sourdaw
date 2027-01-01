//! CLAP plugin descriptors, fixture identities, and instance state.

use crate::clap_gui::GuiFixture;
use crate::echo::{Echo, ProcessCalls};
use crate::note_voice::NoteVoice;
use clap_sys::host::clap_host;
use clap_sys::plugin::clap_plugin_descriptor;
use clap_sys::version::CLAP_VERSION;
use std::cell::Cell;
use std::ffi::c_char;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};

pub(super) const PLUGIN_COUNT: u32 = 12;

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

pub(super) type InstrumentOutput = (u32, &'static [u8], &'static [f32]);
pub(super) const ORIGINAL_INSTRUMENT_OUTPUT: [InstrumentOutput; 1] =
    [(0, b"Output\0", &[1.0, 1.0])];
const PROGRAMME_OUTPUT: InstrumentOutput = (0, b"Programme\0", &[0.5, -0.25]);
const RETURN_A: InstrumentOutput = (CLAP_AUX_A_PORT_ID, b"Return A\0", &[0.25, 0.5]);
const RETURN_B: InstrumentOutput = (CLAP_AUX_B_PORT_ID, b"Return B\0", &[-0.375, 0.125]);
const MONO_RETURN: InstrumentOutput = (CLAP_MONO_AUX_PORT_ID, b"Mono Return\0", &[0.375]);
const MONO_FIRST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, MONO_RETURN, RETURN_B];
const MONO_LAST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, RETURN_B, MONO_RETURN];
const RETURN_B_FIRST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, RETURN_B, RETURN_A];
const RETURN_A_FIRST_OUTPUTS: [InstrumentOutput; 3] = [PROGRAMME_OUTPUT, RETURN_A, RETURN_B];

pub(super) fn detector_row(row: usize, reordered: bool) -> usize {
    match (row, reordered) {
        (1, true) => 2,
        (2, true) => 1,
        _ => row,
    }
}

#[derive(Clone, Copy)]
pub(super) enum AuxOutputOrder {
    ReturnBFirst,
    ReturnAFirst,
    MonoFirst,
    MonoLast,
}

impl AuxOutputOrder {
    pub(super) fn outputs(self) -> &'static [InstrumentOutput] {
        match self {
            Self::ReturnBFirst => &RETURN_B_FIRST_OUTPUTS,
            Self::ReturnAFirst => &RETURN_A_FIRST_OUTPUTS,
            Self::MonoFirst => &MONO_FIRST_OUTPUTS,
            Self::MonoLast => &MONO_LAST_OUTPUTS,
        }
    }
}

/// One instance, boxed behind `clap_plugin.plugin_data`.
pub(super) struct ClapInstance {
    pub(super) echo: Echo,
    pub(super) variable_delay: bool,
    pub(super) long_delay_requested: AtomicBool,
    pub(super) host: *const clap_host,
    pub(super) hard_realtime: bool,
    pub(super) refuses_to_start_processing: bool,
    pub(super) process_calls: ProcessCalls,
    pub(super) gui: Option<GuiFixture>,
    /// Whether this is the instrument class, which sounds notes in place of
    /// echoing its input.
    pub(super) instrument: bool,
    pub(super) auxiliary_outputs: Option<AuxOutputOrder>,
    pub(super) aux_phase: Cell<u8>,
    pub(super) detector: bool,
    pub(super) reordered_detector_inputs: bool,
    pub(super) voice: NoteVoice,
}

impl ClapInstance {
    pub(super) fn select_latency(&self, value: f64) {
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
pub(super) struct Departures {
    pub(super) variable_delay: bool,
    pub(super) hard_realtime: bool,
    pub(super) fails_a_process_call: bool,
    pub(super) refuses_to_start_processing: bool,
    pub(super) has_editor: bool,
    pub(super) instrument: bool,
    pub(super) auxiliary_outputs: Option<AuxOutputOrder>,
    pub(super) detector: bool,
}

pub(super) fn descriptor_at(index: u32) -> *const clap_plugin_descriptor {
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

pub(super) fn lookup_plugin(
    requested: &[u8],
) -> Option<(*const clap_plugin_descriptor, Departures)> {
    if requested == PLUGIN_ID {
        Some((&raw const DESCRIPTOR, Departures::default()))
    } else if requested == VARIABLE_DELAY_PLUGIN_ID {
        let departures = Departures {
            variable_delay: true,
            ..Departures::default()
        };
        Some((&raw const VARIABLE_DELAY_DESCRIPTOR, departures))
    } else if requested == HARD_REALTIME_PLUGIN_ID {
        let departures = Departures {
            hard_realtime: true,
            ..Departures::default()
        };
        Some((&raw const HARD_REALTIME_DESCRIPTOR, departures))
    } else if requested == PROCESS_ERROR_PLUGIN_ID {
        let departures = Departures {
            fails_a_process_call: true,
            ..Departures::default()
        };
        Some((&raw const PROCESS_ERROR_DESCRIPTOR, departures))
    } else if requested == START_REFUSED_PLUGIN_ID {
        let departures = Departures {
            refuses_to_start_processing: true,
            ..Departures::default()
        };
        Some((&raw const START_REFUSED_DESCRIPTOR, departures))
    } else if requested == EDITOR_PLUGIN_ID {
        let departures = Departures {
            has_editor: true,
            ..Departures::default()
        };
        Some((&raw const EDITOR_DESCRIPTOR, departures))
    } else if requested == INSTRUMENT_PLUGIN_ID {
        let departures = Departures {
            instrument: true,
            ..Departures::default()
        };
        Some((&raw const INSTRUMENT_DESCRIPTOR, departures))
    } else if requested == AUX_INSTRUMENT_PLUGIN_ID {
        let departures = Departures {
            instrument: true,
            auxiliary_outputs: Some(AuxOutputOrder::ReturnBFirst),
            ..Departures::default()
        };
        Some((&raw const AUX_INSTRUMENT_DESCRIPTOR, departures))
    } else if requested == AUX_REORDERED_PLUGIN_ID {
        let departures = Departures {
            instrument: true,
            auxiliary_outputs: Some(AuxOutputOrder::ReturnAFirst),
            ..Departures::default()
        };
        Some((&raw const AUX_REORDERED_DESCRIPTOR, departures))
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
        Some((desc, departures))
    } else if requested == DETECTOR_PLUGIN_ID {
        let departures = Departures {
            detector: true,
            ..Departures::default()
        };
        Some((&raw const DETECTOR_DESCRIPTOR, departures))
    } else {
        None
    }
}
