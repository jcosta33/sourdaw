//! The CLAP wrapper's tests, grouped by behavior with shared fixtures in `support`.

use super::error::*;
#[cfg(feature = "engine-owned-command-fixture")]
use super::fixture::*;
use super::host_events::*;
use super::instance::*;
use super::layout::*;
use super::parameters::*;
use super::processing::*;
use super::state::*;

use crate::clap_host::{create_host_descriptor, HostCallbackState};
use crate::clap_midi_events::{fill_midi_scratch, ClapNotePort};
use crate::clap_module::ClapModule;
use crate::held_host_writes::HeldHostWrites;
use crate::parameter_events::{
    PluginParameterEvent, PluginParameterEventKind, PluginParameterEventQueue,
};
use crate::traits::{
    AudioPlugin, AudioPortUnavailable, HostMidiEvent, HostParameterUpdate, HostTransport,
    HostedPluginRuntime, ProcessMode, ProcessingGate, ServiceChange, MAX_MIDI_EVENTS_PER_BLOCK,
};
use clap_sys::entry::clap_plugin_entry;
use clap_sys::events::{
    clap_event_header, clap_event_param_gesture, clap_event_param_value, clap_input_events,
    clap_output_events, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_PARAM_GESTURE_BEGIN,
    CLAP_EVENT_PARAM_GESTURE_END, CLAP_EVENT_PARAM_VALUE, CLAP_TRANSPORT_HAS_BEATS_TIMELINE,
    CLAP_TRANSPORT_HAS_SECONDS_TIMELINE, CLAP_TRANSPORT_HAS_TEMPO,
    CLAP_TRANSPORT_HAS_TIME_SIGNATURE, CLAP_TRANSPORT_IS_PLAYING,
};
use clap_sys::ext::audio_ports::{
    clap_audio_port_info, clap_plugin_audio_ports, CLAP_AUDIO_PORT_IS_MAIN, CLAP_EXT_AUDIO_PORTS,
};
#[cfg(target_os = "windows")]
use clap_sys::ext::gui::CLAP_WINDOW_API_WIN32;
#[cfg(target_os = "linux")]
use clap_sys::ext::gui::CLAP_WINDOW_API_X11;
use clap_sys::ext::gui::{clap_gui_resize_hints, clap_plugin_gui, clap_window, CLAP_EXT_GUI};
use clap_sys::ext::latency::{clap_plugin_latency, CLAP_EXT_LATENCY};
use clap_sys::ext::note_ports::{
    clap_note_port_info, clap_plugin_note_ports, CLAP_EXT_NOTE_PORTS, CLAP_NOTE_DIALECT_CLAP,
};
use clap_sys::ext::params::{
    clap_param_info, clap_plugin_params, CLAP_PARAM_IS_AUTOMATABLE, CLAP_PARAM_IS_ENUM,
    CLAP_PARAM_IS_READONLY, CLAP_PARAM_IS_STEPPED,
};
use clap_sys::ext::render::{clap_plugin_render, CLAP_EXT_RENDER, CLAP_RENDER_OFFLINE};
use clap_sys::ext::tail::{clap_plugin_tail, CLAP_EXT_TAIL};
use clap_sys::factory::plugin_factory::clap_plugin_factory;
use clap_sys::fixedpoint::{CLAP_BEATTIME_FACTOR, CLAP_SECTIME_FACTOR};
use clap_sys::host::clap_host;
use clap_sys::plugin::clap_plugin;
use clap_sys::process::{clap_process, clap_process_status, CLAP_PROCESS_ERROR, CLAP_PROCESS_TAIL};
use clap_sys::stream::{clap_istream, clap_ostream};
use std::cell::Cell;
use std::ffi::{c_void, CStr};
use std::mem;
use std::ptr;
use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
#[cfg(feature = "engine-owned-command-fixture")]
use std::sync::Mutex;

use crate::clap_host::RESIZE_SIGNAL_TEST_LOCK;
use crate::traits::HostMidiMessage;
use crate::traits::{
    service_change_hint_test_guard, take_pending_process_refusal_signal,
    PROCESS_REFUSAL_HINT_TEST_LOCK,
};
use clap_sys::events::{clap_event_note, CLAP_EVENT_MIDI, CLAP_EVENT_NOTE_OFF, CLAP_EVENT_NOTE_ON};
use clap_sys::process::{
    CLAP_PROCESS_CONTINUE, CLAP_PROCESS_CONTINUE_IF_NOT_QUIET, CLAP_PROCESS_SLEEP,
};
use clap_sys::version::CLAP_VERSION;
use std::sync::atomic::AtomicI32;

mod support;

mod editor;
mod events;
mod held_writes;
mod host_service;
mod layout;
mod lifecycle;
mod parameters;
mod processing;
