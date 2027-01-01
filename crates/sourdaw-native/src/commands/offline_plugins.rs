//! An offline render's own hosted plugin instances, and the renders in flight.
//!
//! A print contains the hosted effects and instruments its strips carry, so an
//! offline render cannot borrow the live instances: those run on the device's
//! clock, at its rate, in real-time mode, inside the live engine. It hosts an
//! independent offline instance of each engine-attached effect or instrument a
//! sounding strip names instead, built here for that render alone and released
//! when it ends. An instrument sounds the notes the batch schedules on it,
//! through the note store its slot is registered with.
//!
//! The live instance is touched exactly once, by the state read that captures
//! what the user set on it ([`read_live_state`]). The runtime it reads and the
//! load it was vetted from are taken from one engine record under one lock: an
//! instance id is the device's persistent id, so an unload and a reload under
//! it between two lookups would pair one load's state with another load's
//! file. The read does not drain parameter writes still waiting for the live
//! engine to process them: it refuses while any are pending, and so does the
//! render, naming that reason, since a state read past them would print
//! settings the user has already moved. It is never reactivated, re-rated, re-moded or
//! spliced into the render.
//!
//! Each offline instance is built the way a load builds one: on the shell's UI
//! thread, from the very file the live instance's load vetted, re-vetted
//! against the same fingerprint, under `PLUGIN_RUNTIME_GATE` in read mode
//! (`plugins::construct_runtime_on_ui_thread`). The gate is held for that vet
//! and construction alone, one instance at a time, so an unload waits on one
//! construction rather than on a whole export's. It is activated at the export
//! rate in [`ProcessMode::Offline`], and the captured state is restored on the
//! control path, with the gate free, before the render. Every failure refuses the render by device
//! and plugin name: nothing renders dry silently.
//!
//! The render thread is each instance's audio thread. It processes every
//! block, leaves the processing state after the last one, and drops the
//! renderer — which holds the scheduler's clones of every slot — before any
//! instance is released. The final drop of each runtime then runs on the UI
//! thread, or the runtime waits in the retirement vec for the next sweep, on
//! every path out of a render: success, refusal, cancellation, or a panic
//! unwinding through it ([`OfflinePluginInstances`]'s drop).

#[cfg(test)]
use crate::commands::plugins::{HostBackend, PluginCommandError};
#[cfg(test)]
use crate::host::native_bridge::{PluginControlRefusal, SharedHostedPlugin};
#[cfg(test)]
use crate::host::plugin_folder_grants::ForbiddenRoots;
#[cfg(test)]
use crate::host::plugin_scan_policy::PluginScanPolicy;
#[cfg(test)]
use crate::host::ui_thread::UiThread;
#[cfg(test)]
use crate::state::AppState;
#[cfg(test)]
use daw_engine::offline::OfflineRenderControl;
#[cfg(test)]
use daw_plugin_host::{HostedPluginRuntime, HostedRuntime, PluginError, ProcessMode};
#[cfg(test)]
use std::sync::Arc;
#[cfg(test)]
use std::time::Duration;

mod errors;
mod instance;
mod notes;
mod registry;
mod seams;

#[cfg(test)]
mod tests;

pub(crate) use self::errors::OfflineRenderError;
pub use self::errors::{
    FINISHED_RENDER_LIMIT, MAX_OFFLINE_RENDERS_IN_FLIGHT, OFFLINE_RENDER_CANCELLED,
    OFFLINE_RENDER_CLOSED, OFFLINE_RENDER_ID_INVALID, OFFLINE_RENDER_LIMIT_REACHED,
    PENDING_CANCEL_LIMIT, RENDER_ID_MAX_BYTES,
};

pub(crate) use self::notes::{offline_note_store, ScheduledNoteEvents, OFFLINE_NOTE_EVENT_CEILING};

#[cfg(test)]
pub(crate) use self::registry::RetainedSectionMemory;
pub(crate) use self::registry::{
    cancel_every_offline_render, offline_renders_in_flight, InFlightRender,
    OfflineRenderSessionHandle, OfflineRenderSessionRequest,
};
pub use self::registry::{cancel_graph_offline, OfflineRenders};

pub(crate) use self::seams::OfflinePluginSeams;
#[cfg(test)]
pub(crate) use self::seams::{read_live_state, AfterBuild, OFFLINE_CONTROL_TIMEOUT};

pub(crate) use self::instance::{
    build_offline_instances, leaves_processing_on_drop, OfflinePluginInstances,
};
