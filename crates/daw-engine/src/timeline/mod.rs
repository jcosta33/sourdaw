//! Routed timeline graph for the native engine: tracks with device chains,
//! pre- and post-fader sends, buses, a master sum, sample-accurate clip
//! playback, and time-stamped parameter ramps.
//!
//! Everything here runs on the audio callback, so every structure that owns
//! heap memory is built on the control thread and moved in through a
//! [`crate::scheduler::GraphCommand`]. The graph itself never allocates: each
//! collection is created with a fixed capacity, and a command that would push
//! past that capacity is refused and counted rather than reallocating inside
//! the callback. Removal hands ownership back over the scheduler's retirement
//! channel (ADR 0020), so nothing is freed here either.
//!
//! The submodules split the graph by owner: `automation` holds parameter
//! addressing and ramps, `clips` clip playback, `strips` strip and bus state,
//! `graph` graph state and control, `diagnostics` the RT telemetry,
//! `compensation` plugin delay compensation, and `render` the callback path.

mod automation;
mod clips;
mod compensation;
mod diagnostics;
mod graph;
mod render;
mod strips;

pub use automation::{
    AutomationEvent, AutomationTarget, AutomationWrite, BuiltinParamName, DeviceParam,
    DeviceParamEvent, DeviceParamQueue, DeviceParamTarget, RampShape, RampedParam,
    AUTOMATION_QUEUE_CAPACITY, BUILTIN_PARAM_NAME_CAPACITY, DEVICE_PARAM_QUEUE_CAPACITY,
};
pub use clips::{
    ClipFade, ClipFadeInterval, ClipPassScope, ClipPlacement, ClipPlayback, ClipWindow, LoopPass,
    TimelineClip, MAX_TRACK_CLIPS,
};
pub use compensation::{ClapAuxReturnReadiness, ClapAuxReturnRoute, ClapAuxReturnRoutes};
pub use diagnostics::{TimelineRtDiagnostics, TimelineRtDiagnosticsSnapshot};
pub use graph::{
    ChainEntry, DetectorPort, DetectorRoute, DetectorSourceChannel, DeviceKind, RouteTarget,
    SendTap, TimelineGraph, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS, MAX_TIMELINE_VCAS,
};
pub use strips::{
    InitialStripGates, StripSend, TimelineBus, TimelineTrack, TimelineVca, MAX_BUS_DEVICES,
    MAX_TRACK_DEVICES, MAX_TRACK_SENDS,
};

pub(crate) use compensation::CompensationDevices;
pub(crate) use diagnostics::{timeline_rt_diagnostics_channel, TimelineRtDiagnosticsReader};
pub(crate) use graph::RetiredTimelineObject;
pub(crate) use render::{DeviceChain, GeneratorMix};
pub(crate) use strips::{GateRamp, MasterFader, MonitorInput};

#[cfg(test)]
#[path = "tests/ordered_clip_tests.rs"]
mod ordered_clip_tests;
#[cfg(test)]
#[path = "tests/mod.rs"]
mod tests;
#[cfg(test)]
#[path = "tests/vca_tests/mod.rs"]
mod vca_tests;
