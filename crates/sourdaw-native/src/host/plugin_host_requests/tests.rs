//! Tests for plugin host requests, rescans, restarts, and callbacks.

use super::main_thread_callback::{
    service_pending_main_thread_callbacks, visit_main_thread_callback,
};
use super::rescan::rescan_parameters;
use super::watcher::{
    carry_request, carry_standing_asks_through, report_state_change, restart_component,
    serve_channel_wake, serve_queued_request, serve_wakes_and_hints, service_pending_rescans,
    should_retry_follow_up, PendingRescan, QueuedRequest, MAX_FOLLOW_UP_ATTEMPTS,
};
use super::*;
use crate::events::EventSink;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_editor_asks::EDITOR_DRAIN_HOP_DEADLINE;
use crate::host::ui_thread::UiThread;
use crate::state::EnginePluginInstanceData;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::{
    take_pending_main_thread_callback_signal, AudioPlugin, ClapWrapper, HostedPluginRuntime,
    PluginHostRequest,
};
use std::sync::mpsc::channel;
use std::time::Instant;
use support::*;

mod component_restart;
mod main_thread_callback;
mod rescan;
mod rescan_enumeration_replacement;
mod rescan_pending_values;
mod rescan_text_pass;
mod state_and_queue;
mod support;
