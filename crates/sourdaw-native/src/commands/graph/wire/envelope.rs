use super::batch::GraphCommandPayload;
use daw_engine::timeline::{
    AUTOMATION_QUEUE_CAPACITY, DEVICE_PARAM_QUEUE_CAPACITY, MAX_TIMELINE_BUSES,
    MAX_TIMELINE_TRACKS, MAX_TRACK_CLIPS, MAX_TRACK_DEVICES, MAX_TRACK_SENDS,
};
use serde::Deserialize;
use serde_json::Value;

/// Create-*-strip plus set-track-output, then the per-strip send, device, and
/// clip slots a maximal topology batch fills.
pub(in crate::commands::graph) const MAX_STRIP_TOPOLOGY_COMMANDS: usize =
    2 + MAX_TRACK_SENDS + MAX_TRACK_DEVICES + MAX_TRACK_CLIPS;

/// One queue fill of `write-parameter` (fader, pan, mute, solo, and each send
/// level) plus one `write-device-parameter` fill per device slot.
pub(in crate::commands::graph) const MAX_STRIP_AUTOMATION_COMMANDS: usize = (4 + MAX_TRACK_SENDS)
    * AUTOMATION_QUEUE_CAPACITY
    + MAX_TRACK_DEVICES * DEVICE_PARAM_QUEUE_CAPACITY;

/// The most commands one batch may carry.
///
/// The batch arrives from the renderer and sizes two rings that live as long
/// as the process: `EngineHandle::send_graph_batch` provisions the command
/// ring from the batch it is handed, and the retirement ring with it. Neither
/// shrinks again, so an unbounded array is an unbounded resident allocation
/// bought by one message. The ceiling is what a maximal project genuinely
/// needs — every strip created, routed, sent, filled with devices and clips,
/// plus a full `write-parameter` and `write-device-parameter` queue fill per
/// mixer and device target — so it can refuse a hostile batch without ever
/// meeting an honest one.
///
/// The op count that sizes the two rings is not one op per command. A
/// replacing batch tears every existing strip and device down before the
/// first command runs ([`GraphRegistry::take_topology_down`]), and a device
/// command ([`map_device`]) always expands into several ops of its own —
/// `AddDetachedEffect`, one `SetParam` per resolved parameter, an optional
/// `SetBypass`, and the caller's own insert op.
/// [`GraphCommandPayload::SetDeviceParameters`] is the one command whose own
/// expansion is data-driven rather than fixed, and `map_batch` bounds that
/// expansion across the whole batch by charging every record's key count
/// against [`MAX_IMMEDIATE_DEVICE_PARAMETERS_PER_BATCH`] before any of that
/// record's keys are parsed. The op count is therefore a bounded multiple of
/// `MAX_BATCH_COMMANDS`, plus that ceiling — not an exact sum of the two.
pub(in crate::commands) const MAX_BATCH_COMMANDS: usize = (MAX_TIMELINE_TRACKS
    + MAX_TIMELINE_BUSES)
    * (MAX_STRIP_TOPOLOGY_COMMANDS + MAX_STRIP_AUTOMATION_COMMANDS);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphBatchPayload {
    pub schema_version: u32,
    #[serde(default)]
    pub timeline_lease: Option<String>,
    #[serde(default)]
    pub correlation: Option<Value>,
    /// Whether this batch **replaces** the graph rather than adding to it.
    ///
    /// The live registry lives as long as the process and this surface has no
    /// remove-strip vocabulary, so a second batch naming the strip ids the
    /// first one built refuses on every one of them. A producer that rebuilds
    /// a session's topology per play — the live one does, because topology
    /// drifts between plays — marks the batch instead: the mapper tears the
    /// previous topology down inside the same fence, and the batch's own
    /// commands build against an empty graph.
    #[serde(default)]
    pub replace_topology: bool,
    pub commands: Vec<GraphCommandPayload>,
}

/// A `set-transport` that does not say otherwise is a locate — the meaning the
/// field's absence carried before it existed, so every producer written against
/// the older shape keeps behaving exactly as it did.
pub(in crate::commands::graph) fn locate_unless_told_otherwise() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopContinuityPayload {
    pub(in crate::commands::graph) previous_loop_region:
        crate::commands::engine_transport::LoopRegionPayload,
    pub(in crate::commands::graph) engine_incarnation: String,
    #[serde(default)]
    pub(in crate::commands::graph) recovery_fence: Option<u64>,
}
