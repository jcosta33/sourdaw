//! The offline render's own plugin instances, end to end: the real
//! `render_graph_offline` body over an `AppState` whose engine holds a live
//! instance of `sourdaw-harness-fx`, loaded from the dylib `cargo test` built —
//! once as a `.clap` file and once as a `.vst3` bundle — and asserted against
//! exact samples.
//!
//! The cases live here rather than in the fixture crate's own `tests/`: an
//! offline instance is vetted against a scan policy, and a policy over a test's
//! own folder is test-gated to this crate (`PluginScanPolicy::with_allowed_roots`)
//! so that production has exactly one way to obtain one. The live instance is
//! recorded straight into `engine_plugins` the way a load records it; no audio
//! device is involved anywhere.

use super::*;
use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::{
    apply_graph_commands, begin_graph_offline_with, next_graph_offline_section,
    render_graph_offline_with, OfflineRenderHead, OfflineRenderRequest, MAX_OFFLINE_RENDER_FRAMES,
    OFFLINE_SECTION_FRAMES,
};
use crate::commands::plugins::{
    create_hosted_runtime, read_plugin_state_chunk, VettedRegistryEntry,
};
use crate::host::native_bridge::HostedPluginSlot;
use crate::host::plugin_folder_grants::grant_at;
use crate::host::plugin_folder_grants::test_support::TempTree;
use crate::host::plugin_registry_store::plugin_file_fingerprint;
use crate::host::ui_thread::UiThreadTask;
use crate::state::{EnginePluginInstanceData, PluginRegistryEntry, TimelineSample};
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::vst3_wrapper::{decode_state as decode_vst3_container, format_class_id};
use daw_plugin_host::{
    AudioPlugin, ClapWrapper, HostMidiEvent, HostMidiMessage, HostParameterUpdate,
    PluginParameterEvent, ProcessingGate, Vst3Wrapper,
};
use serde_json::{json, Value};
use sourdaw_harness_fx::state::{decode, RecordedState, MODE_NEVER_SET};
use sourdaw_harness_fx::{
    CLAP_HARD_REALTIME_PLUGIN_ID, CLAP_INSTRUMENT_PLUGIN_ID, CLAP_PLUGIN_ID,
    CLAP_PROCESS_ERROR_PLUGIN_ID, CLAP_START_REFUSED_PLUGIN_ID, ECHO_FRAMES, FAILING_PROCESS_CALL,
    GAIN_PARAM_ID, IO_CHANGED_ON_RESTORE_PARAM_ID, LATENCY_FRAMES, MODULATED_PARAM_ID,
    REMAP_CC1_PARAM_ID, VST3_CLASS_ID, VST3_EMITTER_CLASS_ID, VST3_INSTRUMENT_CLASS_ID,
    VST3_PROCESS_ERROR_CLASS_ID, VST3_START_REFUSED_CLASS_ID,
};
use std::cell::RefCell;
use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use std::thread::{self, ThreadId};
use std::time::{Instant, SystemTime};

mod admission;
mod auxiliary_returns;
mod cancel_construction;
mod cancel_lifecycle;
mod cargo_json_artifact_tests;
mod clap_detector;
mod clap_detector_aux_return;
mod clap_restart_latency;
mod clap_return_alignment;
mod effect_print;
mod hosted_instrument;
mod hosted_reload;
mod mixed_rack;
mod offline_instance_failures;
mod offline_reload;
mod plugin_folder_grants;
mod programme_ports;
mod restore_re_read;
mod rolling_rack;
mod sectioned_cancel;
mod sectioned_lifecycle;
mod sectioned_output;
mod sectioned_replacement;
mod serial_hosted_latency;
mod support;
mod ui_thread;
mod vst3_auxiliary_returns;
mod vst3_detector;
mod vst3_detector_offline;

/// Set once a watched capture's gate wait has read the cancel and found none.
pub(super) use self::cancel_construction::note_gate_wait_cancel_read;
