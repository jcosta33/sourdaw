//! The Unified Crumbs Suite: sample loading, playback control, analysis, and
//! waveform peak retrieval.
//!
//! An instance's audio side is registered detached and runs every callback all
//! the same. The slot's process call is the only drain of the command ring this
//! module keeps the sending end of, so the engine hands it a discarded block
//! until a strip chain splices the device in — see [`CrumbsEngineSlot`] and
//! [`daw_engine::plugin_slot::NativePlugin::runs_while_detached`].
//!
//! ## Ownership
//!
//! The command surface is split by lifecycle. `state` holds the instance map,
//! the slot-carried recording holder and the command-routing rule; `attach`
//! publishes and detaches engine slots; `instance` is create/destroy and the
//! capture ceiling; `recording` is the single owner of take invariants and the
//! retired-engine handoff; `samples` and `analysis` own sample acquisition and
//! read-only inspection; `controls` is the panel control surface; `errors` is
//! the one refusal vocabulary. The lock order is **registry -> instances ->
//! engine**: `instance` is the only edge holding all three, `attach` and the
//! retire path run with the graph registry guard already held, and `state`
//! takes no lock of its own.

mod analysis;
mod attach;
mod controls;
mod errors;
mod instance;
mod recording;
mod samples;
mod state;

#[cfg(test)]
pub(crate) mod tests;

pub use self::analysis::{
    detect_onsets, detect_sample_pitch, detect_smart_loop_points, get_waveform_peaks,
    BpmDetectionResult, LoopPointDetectionResult, OnsetDetectionResult, PitchDetectionResult,
};
pub(crate) use self::attach::detach_from_retired_engine;
#[cfg(test)]
pub(crate) use self::attach::instance_is_attached;
pub use self::attach::{attach_dormant_crumbs, attached_crumbs_instances, CrumbsAttachReport};
pub use self::controls::{
    crumbs_all_sound_off, crumbs_pad_audition_off, crumbs_pad_audition_on,
    get_crumbs_dropped_sample_writes, get_crumbs_position, set_crumbs_mode, set_crumbs_param,
};
pub use self::errors::CrumbsRefusal;
pub use self::instance::{create_crumbs, destroy_crumbs, CrumbsCreateResult};
pub(crate) use self::recording::finish_detached_crumbs;
pub use self::recording::{
    arm_recording, get_crumbs_recording_state, stop_recording, ArmRecordingRequest,
    ArmRecordingResult, CrumbsFirstInput, CrumbsRecordingSnapshot,
};
pub use self::samples::{load_sample, SampleLoadResult};
#[cfg(test)]
pub(crate) use self::state::insert_active_take_for_test;
pub use self::state::{
    drain_pending_recording_commits, CrumbsEngineSlot, CrumbsInstanceData, CrumbsInstanceEnds,
    CrumbsSlotEnds, CrumbsState, DormantCrumbsWrites, PendingSampleMirror,
};
pub(crate) use self::state::{has_active_recording, DrainedCrumbsWork};
