//! Push path for CLAP runtime latency changes.
//!
//! A hosted plugin announces a latency change by calling
//! `clap_host_latency.changed()` or `clap_host.request_restart()`. Those
//! callbacks run on the plugin's own thread and must not deactivate the plugin
//! re-entrantly, so they cannot do the work themselves — they only wake this
//! watcher.
//!
//! The two asks wake it differently, because CLAP annotates their threads
//! differently. `changed()` is `[main-thread]`, so its callback fires the
//! channel wake, which allocates. `request_restart()` is `[thread-safe]` — a
//! plugin may call it from inside `process()` — so its callback raises a
//! wait-free hint and records only the instance's own dirty flag; sending on
//! the channel from there would allocate. This thread services both: the
//! channel through `recv`, and the hint by an idle-interval sweep that visits
//! every engine-owned instance and lets each answer whether it was the one that
//! flagged.
//!
//! The watcher is a dedicated non-RT thread that takes the instance's control
//! gate and carries the deactivate / reactivate / re-query to the shell's UI
//! thread, emits `plugin-latency-changed` to the webview and aims the graph's
//! compensation at the new figure. The restart crosses because both formats
//! bind it there: CLAP marks `activate` and `deactivate` `[main-thread]`, and
//! VST3 binds `setActive` to the UI thread. The gate stays on the watcher —
//! that is what keeps the carry acyclic. The audio access seam, which the
//! restart must hold to exclude `process`, is claimed only once the restart has
//! landed, so the plugin's blocks are served while the hop waits. With no UI
//! thread registered the restart is refused and reported, never run here and
//! never parked.

use crate::state::EnginePluginInstanceData;
use daw_engine::EngineHandle;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

type EnginePlugins = Arc<Mutex<HashMap<String, EnginePluginInstanceData>>>;
type Engine = Arc<Mutex<Option<EngineHandle>>>;

mod service;
mod signals;
mod thread;

pub use signals::{
    latency_change_payload, latency_compensation, notify_latency_change, LatencyCompensation,
    PluginLatencyChanged, PLUGIN_LATENCY_CHANGED_EVENT,
};
pub use thread::start;

#[cfg(test)]
pub(crate) use thread::sweep_registered_for_test;

#[cfg(test)]
mod tests;
