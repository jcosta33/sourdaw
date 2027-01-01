//! Latency-change notification, wire payload, and compensation decision rules.

use crate::host::native_bridge::LatencyChange;
use serde::Serialize;
use std::sync::mpsc::Sender;
use std::sync::OnceLock;

/// Wire event name. The renderer's listener mirrors this string verbatim —
/// never rename.
pub const PLUGIN_LATENCY_CHANGED_EVENT: &str = "plugin-latency-changed";

/// Payload of `plugin-latency-changed`. snake_case on the wire, matching the
/// other plugin DTOs (`PluginInstance`).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginLatencyChanged {
    pub instance_id: String,
    /// Latency in milliseconds, converted host-side at the sample rate the plugin
    /// was activated with. The webview runs its `AudioContext` on a different
    /// clock and cannot convert a sample count correctly, so samples never cross
    /// this boundary.
    pub latency_ms: f64,
}

/// Set once, when the watcher thread starts. `None` until then.
pub(super) static LATENCY_CHANGE_SENDER: OnceLock<Sender<String>> = OnceLock::new();

/// What one wake owes the graph: the effect whose delay compensation is now
/// wrong, and the latency to aim it at.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LatencyCompensation {
    pub effect_id: usize,
    pub latency_frames: usize,
}

/// Wake the watcher for `instance_id`.
///
/// Called from the CLAP host callback thread. Never blocks (the channel is
/// unbounded) and is a no-op before the watcher starts, so a plugin loaded in a
/// headless/test build simply flags its dirty bit and nothing else happens.
pub fn notify_latency_change(instance_id: &str) {
    if let Some(sender) = LATENCY_CHANGE_SENDER.get() {
        let _ = sender.send(instance_id.to_string());
    }
}

/// Decide what one wake should emit.
///
/// Split out from the thread body so the emit rule is testable without a live
/// plugin or an event sink: only a real change emits; an unchanged poll and a
/// failed re-query emit nothing (a failure must not publish a fabricated
/// latency, which would corrupt compensation on every track using the plugin).
pub fn latency_change_payload<E: std::fmt::Display>(
    instance_id: &str,
    refreshed: &Result<Option<LatencyChange>, E>,
) -> Option<PluginLatencyChanged> {
    match refreshed {
        Ok(Some(change)) => Some(PluginLatencyChanged {
            instance_id: instance_id.to_string(),
            latency_ms: change.latency_ms,
        }),
        Ok(None) => None,
        Err(error) => {
            eprintln!(
                "[Plugin] latency re-query failed for instance {}: {}",
                instance_id, error
            );
            None
        }
    }
}

/// Decide what one wake should compensate.
///
/// The same three-way rule the event follows, plus the engine's own condition:
/// an instance the graph does not hold has no effect to aim, so it compensates
/// nothing rather than addressing an id the effect table never took. Silent on
/// failure because [`latency_change_payload`] already reported that poll —
/// one failed re-query is one diagnostic.
pub fn latency_compensation<E>(
    engine_plugin_id: Option<usize>,
    refreshed: &Result<Option<LatencyChange>, E>,
) -> Option<LatencyCompensation> {
    let Ok(Some(change)) = refreshed else {
        return None;
    };
    Some(LatencyCompensation {
        effect_id: engine_plugin_id?,
        latency_frames: change.latency_frames,
    })
}
