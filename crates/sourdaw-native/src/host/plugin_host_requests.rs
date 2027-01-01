//! Push path for the asks a hosted plugin makes from inside its own callbacks.
//!
//! A plugin reports that its own state changed by calling
//! `clap_host_state.mark_dirty()`, announces that its parameter contract
//! moved by calling `clap_host_params.rescan()`, and asks the host to call
//! `on_main_thread` on it via `clap_host.request_callback()`. Inside any of
//! them the host may touch neither the project nor re-enter the plugin, so
//! the backend records the ask and wakes this watcher.
//!
//! The watcher is a dedicated non-RT thread that waits on its channel and
//! carries each follow-up out through the `SharedHostedPlugin` control seam: a
//! recorded state change becomes a `plugin-state-dirty` event the project's
//! dirty tracking listens for, and a rescan re-enumerates the parameter
//! contract and becomes `plugin-parameters-rescanned`. Between channel wakes it
//! checks the main-thread callback hint on a short interval, and a raised hint
//! becomes the `on_main_thread` plugin call itself, made for every engine-owned
//! instance with an ask recorded, on the registered UI thread. The hint names
//! no instance, so the sweep asks each one.
//!
//! ## What may be routed through this wake
//!
//! The channel wake allocates: it copies the instance id and takes a channel
//! node. So an ask belongs on it only if the thread a plugin may raise it on is
//! one that may allocate — and CLAP does not supply that wholesale, it is a
//! check each ask must be made against by its own annotation. `mark_dirty` and
//! `params.rescan` are `[main-thread]` and pass it. `request_callback`,
//! `params.request_flush` and `gui.request_resize` are `[thread-safe]`, so a
//! plugin may raise any of them from inside `process()`; all three fail the
//! check and never touch the channel, being recorded as a flag or a size slot
//! plus a process-wide hint. This watcher's sweep answers `request_callback`'s
//! hint; the parameter-event drain answers the other two.
//! (`request_restart` is `[thread-safe]` the same way; its hint is serviced by
//! the latency watcher.)
//!
//! A VST3 `restartComponent` asking for a bus change or a reload is routed
//! here too: the plugin raises it on the UI thread, which may allocate, and
//! the restart it asks for is carried back to the UI thread from here, because
//! every lifecycle call in it is one the format makes there. A change of
//! parameter titles or MIDI controller assignments takes the same route with
//! no lifecycle call, because reading the controller again belongs to that
//! thread too.
//!
//! This watcher serves engine-owned instances only, which is where the wake is
//! installed. An instance the native engine never took records a state change
//! nothing reads. That mode processes no audio at all — it is what a session
//! runs in when the engine failed to start — so an edit made in it has no take
//! to be saved with. Its editor asks are another matter: the editor drain visits
//! the command-owned store too, so its resize, show and hide are answered.

use crate::host::native_bridge::{PluginControlError, PluginControlRefusal};
use crate::host::ui_thread::UiThreadError;
use crate::state::EnginePluginInstanceData;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

mod editor_resize;
mod main_thread_callback;
mod registered_ui;
mod rescan;
mod watcher;

#[cfg(test)]
mod tests;

pub use editor_resize::apply_pending_editor_resizes;
pub use registered_ui::use_ui_thread;
pub use rescan::{
    rescanned_parameters, PluginParametersRescanned, PLUGIN_PARAMETERS_RESCANNED_EVENT,
};
pub use watcher::{
    notify_plugin_host_request, start, state_dirty_payload, PluginStateDirty,
    PLUGIN_STATE_DIRTY_EVENT,
};

#[cfg(test)]
pub(crate) use editor_resize::resize_retry;
pub(crate) use registered_ui::{is_registered_ui_thread, registered_ui_thread};
#[cfg(test)]
pub(crate) use registered_ui::{registered_ui_thread_guard, RegisteredUiGuard};
pub(crate) use watcher::carry_standing_asks;

type EnginePlugins = Arc<Mutex<HashMap<String, EnginePluginInstanceData>>>;

/// How long a follow-up may wait for the RT path to release the plugin. Matches
/// the timeout every other control-path command uses.
const CONTROL_TIMEOUT: Duration = Duration::from_secs(2);

/// How long applying one editor resize may wait for the audio thread to release
/// an instance.
///
/// Sized for the audio thread holding the seam for the length of a block, not
/// for a plugin command of unbounded duration — the same reasoning, and the same
/// figure, as the flush and tail legs of the drain tick this runs on: that tick
/// also feeds every plugin's knob edits to the renderer, so one instance
/// mid-`open_gui` must not hold it. An instance this could not get into raises
/// the hint again for the next tick instead.
const DRAIN_CONTROL_TIMEOUT: Duration = Duration::from_millis(50);

/// How long the watcher waits on its channel before checking the main-thread
/// callback hint. The channel answers instantly whatever this is, so the
/// interval bounds only how long a plugin's `request_callback` waits for its
/// `on_main_thread` call. One display frame, the parameter drain's own tick: a
/// host's main loop is what CLAP has the plugin waiting on, and a plugin parks
/// editor updates on this ask, so a longer wait is a visibly late editor.
const MAIN_THREAD_CALLBACK_POLL: Duration = Duration::from_millis(16);

/// Why a follow-up did not reach the plugin, which is what decides a retry.
#[derive(Debug, Clone, PartialEq, Eq)]
enum HostRequestError {
    /// The control path refused the visit.
    Refused(PluginControlRefusal),
    /// The UI thread hop for a component restart did not run.
    UiThread(UiThreadError),
}

impl std::fmt::Display for HostRequestError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(refusal) => refusal.fmt(formatter),
            Self::UiThread(error) => error.fmt(formatter),
        }
    }
}

impl std::error::Error for HostRequestError {}

impl From<PluginControlRefusal> for HostRequestError {
    fn from(refusal: PluginControlRefusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<PluginControlError<UiThreadError>> for HostRequestError {
    fn from(error: PluginControlError<UiThreadError>) -> Self {
        match error {
            PluginControlError::Refused(refusal) => Self::Refused(refusal),
            PluginControlError::Operation(error) => Self::UiThread(error),
        }
    }
}
