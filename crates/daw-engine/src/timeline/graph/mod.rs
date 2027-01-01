//! The routed timeline graph, split by owner: `model` holds the graph state
//! and its routing vocabulary, `topology` the routing/chain mutations, and
//! `content` the clip and automation edits.

mod content;
mod model;
mod send_solo;
mod topology;
mod vca;

pub(crate) use model::RetiredTimelineObject;
pub(super) use model::{any_solo_active, strip_is_solo_gated};
pub use model::{
    ChainEntry, DetectorPort, DetectorRoute, DetectorSourceChannel, DeviceKind, RouteTarget,
    SendTap, TimelineGraph, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS, MAX_TIMELINE_VCAS,
};
pub(super) use model::{MixNode, SendSource};
