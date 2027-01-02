//! The format-neutral seam every hosted plugin format implements.
//!
//! `AudioPlugin` is what the application asks of *any* loaded plugin;
//! `HostedPluginRuntime` is the extra surface the shared RT/control runtime
//! owner (`SharedHostedPlugin` in `sourdaw-native`) drives. CLAP and VST3 both
//! implement them today. A new format implements these two traits and plugs
//! into the runtime owner without either of them changing.
//!
//! The value types below live here rather than in `clap_wrapper` because they
//! are the seam's own vocabulary: none of them names anything CLAP-specific,
//! and a second format's backend has to speak them without depending on the
//! CLAP backend module.

mod audio_plugin;
mod audio_ports;
mod editor_window;
mod error;
mod host_callbacks;
mod host_inputs;
mod hosted_runtime;
mod processing_gate;
mod service_changes;

pub(crate) use audio_ports::ProgrammeBinding;

pub use audio_plugin::AudioPlugin;
pub use audio_ports::{
    AudioPort, AudioPortConnection, AudioPortDirection, AudioPortIdentity,
    AudioPortLayoutUnavailable, AudioPortRole, AudioPortUnavailable, ClapAuxOutput,
    ClapAuxOutputBinding, ClapAuxOutputs, ClapDetectorBinding, HostedAuxOutput,
    HostedAuxOutputBinding, HostedAuxOutputs, HostedDetectorBinding, LegacyProgramme,
    Vst3AuxOutput, Vst3AuxOutputBinding, Vst3AuxOutputOption, Vst3AuxOutputs, Vst3LiveAudioPortId,
};
pub use editor_window::{
    EditorClosed, EditorVisibility, EditorWindowAsks, EditorWindowHost, EditorWindowResizer,
    SharedEditorWindow, DEFAULT_EDITOR_CONTENT_SCALE,
};
pub use error::PluginError;
pub use host_callbacks::{LatencyChangeNotifier, PluginHostRequest, PluginHostRequestNotifier};
pub use host_inputs::{
    HostMidiEvent, HostMidiMessage, HostParameterOrigin, HostParameterUpdate, HostTransport,
    ProcessMode, MAX_MIDI_EVENTS_PER_BLOCK,
};
pub use hosted_runtime::HostedPluginRuntime;
pub use processing_gate::ProcessingGate;
pub use service_changes::{
    signal_pending_process_refusal, signal_pending_service_change,
    take_pending_process_refusal_signal, take_pending_service_change_signal, ServiceChange,
};

/// Out-of-service reason published when a plugin refuses to start processing.
/// Both CLAP and VST3 pass the host's input through untouched on this path.
pub const PROCESSING_START_REFUSED_REASON: &str =
    "it refused to start processing; its blocks pass through unprocessed";

#[cfg(test)]
pub(crate) use service_changes::{service_change_hint_test_guard, PROCESS_REFUSAL_HINT_TEST_LOCK};

#[cfg(test)]
mod tests;
