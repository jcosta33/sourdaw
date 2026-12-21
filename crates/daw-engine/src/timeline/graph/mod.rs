//! The routed timeline graph, split by owner: `model` holds the graph state
//! and its routing vocabulary, `topology` the routing/chain mutations, and
//! `content` the clip and automation edits.

mod content;
mod model;
mod topology;

pub(crate) use model::RetiredTimelineObject;
pub use model::{
    ChainEntry, DetectorPort, DetectorRoute, DetectorSourceChannel, DeviceKind, RouteTarget,
    SendTap, TimelineGraph, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS,
};
pub(super) use model::{MixNode, SendSource};
