//! Bridge: implements daw_engine::NativePlugin for any hosted plugin runtime.
//!
//! This allows plugin instances from daw-plugin-host to be sent to the native
//! audio thread and processed inline by the scheduler — no IPC in the audio path.
//! Supports MIDI note events and transport info forwarding.
//!
//! The runtime owner and the slot are generic over
//! [`daw_plugin_host::HostedPluginRuntime`] rather than holding a trait object:
//! the audio path is the reason. A `dyn` runtime would put a vtable dispatch on
//! every `process` call in the render callback, where a generic monomorphises to
//! the same direct call the concrete type had. `HostedRuntime` is the default
//! type argument — the one enum the application actually loads, whichever format
//! the plugin is — so callers that hold a loaded plugin name no format at all.
//!
//! RT-safety: all scratch buffers are preallocated. No heap allocation occurs
//! in any `NativePlugin` method.

//! The root is a facade: ownership lives in the nested modules below, and every
//! public or crate-visible path is re-exported here unchanged.

mod control;
mod crumbs;
mod lifecycle;
mod parameter_text;
mod pending_parameters;
#[cfg(test)]
mod recovery;
mod slot;
mod transport;

#[cfg(test)]
mod tests;

pub use control::{
    ControlVisit, ParameterWriteError, PluginControlError, PluginControlRefusal, PluginStateError,
};
#[allow(unused_imports)]
// Preserved crate-visible path; the constants are used inside `crumbs`.
pub(crate) use crumbs::{
    crumbs_param_from_id, crumbs_param_to_id, TAKE_CANCELLED, TAKE_COMPLETED, TAKE_FAILED,
    TAKE_FINISHING, TAKE_PREPARING, TAKE_RECORDING, TAKE_WAITING,
};
pub use crumbs::{
    CrumbsCommandQueueFull, CrumbsCommandSender, CrumbsPluginSlot, CrumbsSlotLifetime,
    NativeCrumbsCommand, NativePreparedTake, NativeTakeReadout, NativeTakeSession,
    PadAuditionError, PendingRecordingCommit, RecordBufferPair,
};
#[allow(unused_imports)]
// Preserved crate-visible path; the guard is used inside `lifecycle`.
pub(crate) use lifecycle::PluginAccessGuard;
pub(crate) use lifecycle::PolledParameters;
pub use lifecycle::{LatencyChange, SharedHostedPlugin};
pub use parameter_text::{
    merge_parameter_text, with_unchanged_text_carried, PARAMETER_TEXT_BUDGET,
};
#[cfg(test)]
#[allow(unused_imports)]
// Preserved crate-visible path; the tests import the recovery module directly.
pub(crate) use recovery::{RecoveryStep, TeardownWitness};
pub use slot::HostedPluginSlot;
