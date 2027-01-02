//! The bridge's tests, grouped by behavior with shared fixtures in `support`.

// The engine's own figure, not the bridge's alias for it: the point of
// these specs is that the two agree.
use daw_engine::midi_fx::{MidiEventBuffer, MIDI_EVENT_BUFFER_CAPACITY};
use daw_plugin_host::{AudioPlugin, ClapWrapper, PluginError};

use crate::host::ui_thread::{UiThread, UiThreadError};
use daw_dsp::crumbs::engine::{CrumbsEngine, CrumbsMetering};
use daw_dsp::crumbs::types::{CrumbsCommand, CrumbsMode};
use daw_engine::plugin_slot::{
    CaptureInputBlock, MidiChannelMessage, MidiNoteEvent, NativePlugin, TransportState,
};
use daw_plugin_host::{
    HostMidiEvent, HostMidiMessage, HostParameterUpdate, HostTransport, HostedPluginRuntime,
    PluginParameter, ProcessingGate,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::control::*;
use super::crumbs::*;
use super::lifecycle::*;
use super::parameter_text::*;
use super::pending_parameters::*;
use super::recovery::*;
use super::slot::*;
use super::transport::*;

mod support;

mod control_access;
mod crumbs_recording;
mod editor_parameter_writes;
mod event_delivery;
mod lifecycle_recovery;
mod parameter_delivery;
mod parameter_text;
mod pending_parameter_queue;
mod retention;
mod ui_thread;

mod crumbs_channel_messages;
mod crumbs_parameter_delivery;
mod retention_shedding;
