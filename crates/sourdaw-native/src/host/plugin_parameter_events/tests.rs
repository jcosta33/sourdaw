//! Parameter-event tests, grouped by behavior with shared fixtures in `support`.

use super::drain::{drain_instance, run_tick, OpenGestures};
use super::flush::{INACTIVE_FLUSH_LAST, INACTIVE_FLUSH_RETRY, INACTIVE_FLUSH_RETRY_DELAY};
use super::*;
use crate::events::EventSink;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_editor_asks::editor_window_host;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::plugin_window::{PluginEditorWindow, PluginWindowHost};
use crate::host::tail_watcher::publish_pending_tail_changes_within;
use crate::host::CommandPlugins;
use crate::state::{EnginePluginInstanceData, PluginInstanceData};
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::{
    take_pending_editor_resize_signal, take_pending_parameter_events_signal,
    take_pending_parameter_flush_signal, take_pending_process_refusal_signal,
    take_pending_tail_change_signal, AudioPlugin, ClapWrapper, EditorVisibility,
    PairedParameterEvents, PluginParameterEvent, PluginParameterEventQueue,
};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

mod drain;
mod editor;
mod flush;
mod hints;
mod payload;
mod support;
