//! A deterministic stereo effect hosted as both a CLAP and a VST3 plugin from
//! one dylib, so the host's process modes can be proved through the real
//! wrappers against exact samples.
//!
//! Per channel the effect is `y[n] = g * (x[n - L] + 0.5 * x[n - L - E])`: `L`
//! is the latency it reports, `E` the tail it declares, and `g` its one
//! parameter, `Gain`. Every `Gain` point applies from the sample its format's
//! event offset names, so where a host delivered each point inside a block is
//! read straight off the printed samples. Its state chunk also records the
//! process mode the host gave the instance (see [`state`]).
//!
//! Its instrument classes (CLAP and VST3) sound the notes they are sent: while a
//! note is held every output sample is `Gain * velocity`, from the sample its
//! note-on names to the sample its note-off names (see [`note_voice`]).
//!
//! Test-only: no script packages or installs it.

#![cfg_attr(
    test,
    allow(clippy::unwrap_used, reason = "tests assert by unwrapping")
)]

mod clap_front;
mod clap_gui;
#[cfg(unix)]
mod clap_run_loop;
mod echo;
mod note_voice;
pub mod state;
mod vst3_aux;
mod vst3_emitter;
mod vst3_front;
mod vst3_probe;

pub use clap_front::{
    CLAP_ALTERNATE_DETECTOR_PORT_ID, CLAP_AUX_A_PORT_ID, CLAP_AUX_B_PORT_ID,
    CLAP_AUX_INSTRUMENT_PLUGIN_ID, CLAP_AUX_REORDERED_PLUGIN_ID, CLAP_DETECTOR_PLUGIN_ID,
    CLAP_DETECTOR_PORT_ID, CLAP_EDITOR_PLUGIN_ID, CLAP_HARD_REALTIME_PLUGIN_ID,
    CLAP_INSTRUMENT_PLUGIN_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID, CLAP_MONO_AUX_PLUGIN_ID,
    CLAP_MONO_AUX_PORT_ID, CLAP_PLUGIN_ID, CLAP_PROCESS_ERROR_PLUGIN_ID,
    CLAP_START_REFUSED_PLUGIN_ID, CLAP_VARIABLE_DELAY_PLUGIN_ID, GAIN_PARAM_ID,
    LATENCY_SELECTION_PARAM_ID,
};
pub use clap_gui::{GuiCommand, COMMAND_PARAM_ID};
pub use echo::{ECHO_FRAMES, FAILING_PROCESS_CALL, GAIN_DEFAULT, LATENCY_FRAMES};
pub use vst3_aux::{VST3_AUX_INSTRUMENT_CLASS_ID, VST3_AUX_REORDERED_CLASS_ID};
pub use vst3_emitter::{
    held_as_f32, ABOVE_RANGE_PARAM_ID, BELOW_RANGE_PARAM_ID, CHANNEL_NOTES_PARAM_ID, DRIVE_CEILING,
    DRIVE_MARKER_PITCH, DRIVE_PARAM_ID, EMITTED_DELAY_FRAMES, EMITTED_TRANSPOSE,
    EMPTY_CLAIM_PARAM_ID, EXTRA_REPORTS_PARAM_ID, EXTRA_REPORT_BASE_ID, EXTRA_REPORT_COUNT,
    FLOOD_NOTES, FLOOD_PARAM_ID, IO_CHANGED_ON_RESTORE_PARAM_ID, MALFORMED_PARAM_ID,
    METER_PARAM_ID, METER_WRITABLE_PARAM_ID, MODULATED_PARAM_ID, REFUSED_REPORT, REFUSE_PARAM_ID,
    REMAP_CC1_PARAM_ID, VST3_EMITTER_CLASS_ID, WELL_FORMED_PITCH,
};
pub use vst3_front::{
    VST3_ALTERNATING_START_CLASS_ID, VST3_CLASS_ID, VST3_INSTRUMENT_CLASS_ID,
    VST3_PROCESSOR_TRUTH_CLASS_ID, VST3_PROCESSOR_TRUTH_FAILING_CLASS_ID,
    VST3_PROCESSOR_TRUTH_LATE_START_CLASS_ID, VST3_PROCESS_ERROR_CLASS_ID,
    VST3_SLOW_START_CLASS_ID, VST3_SLOW_START_REFUSALS, VST3_START_REFUSED_CLASS_ID,
};
pub use vst3_probe::{
    ADDED_PARAM_ID, ADD_PARAMETER_PARAM_ID, LEVEL_PARAM_ID, LOG_ACTIVATE, LOG_BUS_ARRANGEMENTS,
    LOG_BUS_INFO, LOG_DEACTIVATE, LOG_DETECTOR_ARRANGEMENT_READ, LOG_DETECTOR_A_ACTIVATE,
    LOG_DETECTOR_B_ACTIVATE, LOG_SETUP_PROCESSING, REFUSE_DETECTOR_PARAM_ID,
    RESTART_FOREVER_PARAM_ID, SURROUND_OUTPUT_PARAM_ID, VST3_DETECTOR_CLASS_ID,
    VST3_MONO_COPY_CLASS_ID, VST3_RECONFIGURING_CLASS_ID, VST3_RECONFIGURING_INSTRUMENT_CLASS_ID,
    WIDEN_OUTPUT_PARAM_ID,
};
