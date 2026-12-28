//! The one hosted-plugin runtime type the engine holds, whatever format the
//! plugin is.
//!
//! An enum rather than `Box<dyn HostedPluginRuntime>` because the audio thread
//! calls through this on every block: an enum arm is a predictable branch into a
//! monomorphised call, where a trait object is an indirect call through a vtable
//! the branch predictor cannot see past. The seam's whole reason for being
//! generic over `HostedPluginRuntime` was to keep that property, and boxing here
//! would give it away at the last step.
//!
//! Adding a format adds an arm. Nothing outside this file matches on one.

use crate::clap_wrapper::ClapWrapper;
use crate::parameter_events::PluginParameterEventQueue;
use crate::params::PluginParameter;
use crate::traits::{
    AudioPlugin, AudioPort, AudioPortLayoutUnavailable, ClapAuxOutputBinding, ClapAuxOutputs,
    ClapDetectorBinding, EditorWindowAsks, EditorWindowResizer, HostMidiEvent, HostParameterUpdate,
    HostTransport, HostedDetectorBinding, HostedPluginRuntime, LatencyChangeNotifier, PluginError,
    PluginHostRequestNotifier, ProcessingGate, ServiceChange, SharedEditorWindow,
    Vst3LiveAudioPortId,
};
use crate::vst3_wrapper::{
    PreparedVst3Detector, Vst3ControllerCohort, Vst3ReplayEndpoint, Vst3Wrapper,
};
use std::ffi::c_void;
use std::sync::Arc;

/// Why a command fixture could not be staged on a runtime.
#[cfg(feature = "engine-owned-command-fixture")]
#[doc(hidden)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommandFixtureError {
    /// Only the CLAP backend has a command fixture.
    Vst3HasNoFixture,
}

#[cfg(feature = "engine-owned-command-fixture")]
impl std::fmt::Display for CommandFixtureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Vst3HasNoFixture => f.write_str("the VST3 backend has no command fixture"),
        }
    }
}

#[cfg(feature = "engine-owned-command-fixture")]
impl std::error::Error for CommandFixtureError {}

/// A loaded plugin of any format Sourdaw hosts.
pub enum HostedRuntime {
    Clap(ClapWrapper),
    Vst3(Vst3Wrapper),
}

impl HostedRuntime {
    #[doc(hidden)]
    pub fn install_vst3_replay_endpoint(
        &mut self,
        endpoint: Option<Arc<Vst3ReplayEndpoint>>,
    ) -> bool {
        match self {
            Self::Vst3(plugin) => plugin.install_replay_endpoint(endpoint),
            Self::Clap(_) => false,
        }
    }

    /// Take the cohort produced by this runtime's immediately preceding VST3 flush.
    pub fn take_vst3_controller_cohort(&mut self) -> Option<Vst3ControllerCohort> {
        match self {
            Self::Vst3(plugin) => plugin.take_controller_report_cohort(),
            Self::Clap(_) => None,
        }
    }

    /// Whether a successful state restore can establish a hosted reload receipt.
    pub fn supports_hosted_reload_state_restore(&self) -> bool {
        match self {
            Self::Clap(plugin) => plugin.supports_state_restore(),
            Self::Vst3(_) => true,
        }
    }

    /// Apply state once and report VST3 controller acceptance when applicable.
    pub fn set_state_with_vst3_acceptance(
        &mut self,
        state: &[u8],
    ) -> Result<Option<bool>, PluginError> {
        match self {
            Self::Clap(plugin) => plugin.set_state(state).map(|()| None),
            Self::Vst3(plugin) => plugin.set_state_with_controller_acceptance(state).map(Some),
        }
    }

    /// Retain the VST3 controller report queue without retaining the plugin host.
    pub fn vst3_controller_report_witness(
        &self,
    ) -> Option<crate::vst3_host::Vst3ControllerReportWitness> {
        match self {
            Self::Vst3(plugin) => Some(plugin.host_state().controller_report_witness()),
            Self::Clap(_) => None,
        }
    }

    /// Whether a VST3 processor report still waits for its controller.
    pub fn has_pending_vst3_controller_updates(&self) -> bool {
        matches!(self, Self::Vst3(plugin) if plugin.has_pending_controller_updates())
    }

    /// Whether the VST3 controller's queued reread or restart is still pending.
    pub fn has_pending_vst3_controller_refresh(&self) -> bool {
        match self {
            Self::Vst3(plugin) => {
                let state = plugin.host_state();
                state.re_read_is_pending() || state.component_restart_pending()
            }
            Self::Clap(_) => false,
        }
    }

    pub fn resolve_clap_detector_input(&self, port_id: u32) -> Option<ClapDetectorBinding> {
        match self {
            Self::Clap(plugin) => plugin.resolve_detector_input(port_id),
            Self::Vst3(_) => None,
        }
    }
    /// Control-side scratch address for a named stereo CLAP auxiliary output.
    pub fn resolve_clap_aux_output(&self, port_id: u32) -> Option<ClapAuxOutputBinding> {
        match self {
            Self::Clap(plugin) => plugin.resolve_aux_output(port_id),
            Self::Vst3(_) => None,
        }
    }

    pub fn prepare_vst3_detector_input(
        &mut self,
        identity: Vst3LiveAudioPortId,
    ) -> Result<Option<PreparedVst3Detector>, PluginError> {
        match self {
            Self::Clap(_) => Ok(None),
            Self::Vst3(plugin) => Ok(plugin.prepare_detector_input(identity)?),
        }
    }

    pub fn discard_vst3_detector_input(
        &mut self,
        preparation: PreparedVst3Detector,
    ) -> Result<(), PluginError> {
        match self {
            Self::Clap(_) => Ok(()),
            Self::Vst3(plugin) => Ok(plugin.discard_detector_input(preparation)?),
        }
    }

    pub fn has_vst3_detector_input(&self, identity: Vst3LiveAudioPortId) -> bool {
        matches!(self, Self::Vst3(plugin) if plugin.has_detector_input(identity))
    }
}

impl From<ClapWrapper> for HostedRuntime {
    fn from(wrapper: ClapWrapper) -> Self {
        Self::Clap(wrapper)
    }
}

impl From<Vst3Wrapper> for HostedRuntime {
    fn from(wrapper: Vst3Wrapper) -> Self {
        Self::Vst3(wrapper)
    }
}

/// Call the same method on whichever backend this runtime holds.
///
/// Every method below is pure delegation, and writing sixteen two-arm matches
/// out longhand buries the one thing that varies — the method — in noise.
macro_rules! delegate {
    ($self:ident, $backend:ident => $call:expr) => {
        match $self {
            HostedRuntime::Clap($backend) => $call,
            HostedRuntime::Vst3($backend) => $call,
        }
    };
}

impl AudioPlugin for HostedRuntime {
    fn process(&mut self, inputs: &[&[f32]], outputs: &mut [&mut [f32]], num_samples: usize) {
        delegate!(self, backend => backend.process(inputs, outputs, num_samples))
    }

    fn set_parameter(&mut self, param_id: u32, value: f64) {
        delegate!(self, backend => backend.set_parameter(param_id, value))
    }

    fn get_parameters(&self) -> Vec<PluginParameter> {
        delegate!(self, backend => backend.get_parameters())
    }

    fn parameter_value_text(&self, param_id: u32, value: f64) -> Option<String> {
        delegate!(self, backend => backend.parameter_value_text(param_id, value))
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        delegate!(self, backend => backend.get_state())
    }

    fn set_state(&mut self, state: &[u8]) -> Result<(), PluginError> {
        delegate!(self, backend => backend.set_state(state))
    }

    fn get_name(&self) -> &str {
        delegate!(self, backend => backend.get_name())
    }

    fn has_gui(&self) -> bool {
        delegate!(self, backend => backend.has_gui())
    }

    fn open_gui(&mut self, handle_ptr: *mut c_void) -> Result<(u32, u32), PluginError> {
        delegate!(self, backend => AudioPlugin::open_gui(backend, handle_ptr))
    }

    fn close_gui(&mut self) {
        delegate!(self, backend => backend.close_gui())
    }

    fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
        delegate!(self, backend => backend.set_editor_window_resizer(resize))
    }

    fn set_editor_content_scale(&mut self, scale: f64) {
        delegate!(self, backend => backend.set_editor_content_scale(scale))
    }

    fn editor_can_resize(&self) -> bool {
        delegate!(self, backend => backend.editor_can_resize())
    }

    fn editor_aspect_ratio(&self) -> Option<f64> {
        delegate!(self, backend => backend.editor_aspect_ratio())
    }

    fn request_editor_size(&mut self, width: u32, height: u32) -> Result<(u32, u32), PluginError> {
        delegate!(self, backend => AudioPlugin::request_editor_size(backend, width, height))
    }

    fn apply_editor_content_scale(&mut self, scale: f64) -> Result<(u32, u32), PluginError> {
        delegate!(self, backend => AudioPlugin::apply_editor_content_scale(backend, scale))
    }

    fn apply_pending_editor_resize(&mut self) -> Option<(u32, u32)> {
        delegate!(self, backend => backend.apply_pending_editor_resize())
    }

    fn editor_window_with_pending_resize(&self) -> Option<SharedEditorWindow> {
        delegate!(self, backend => backend.editor_window_with_pending_resize())
    }

    fn set_editor_window(&mut self, window: SharedEditorWindow) {
        delegate!(self, backend => backend.set_editor_window(window))
    }

    fn editor_window_with_pending_asks(&self) -> Option<SharedEditorWindow> {
        delegate!(self, backend => backend.editor_window_with_pending_asks())
    }

    fn take_editor_window_asks(&mut self) -> Option<(EditorWindowAsks, SharedEditorWindow)> {
        delegate!(self, backend => backend.take_editor_window_asks())
    }

    fn answer_editor_window_asks(&mut self, asks: EditorWindowAsks) {
        delegate!(self, backend => backend.answer_editor_window_asks(asks))
    }

    fn take_state_dirty(&mut self) -> bool {
        delegate!(self, backend => backend.take_state_dirty())
    }

    fn take_parameters_rescan(&mut self) -> bool {
        delegate!(self, backend => backend.take_parameters_rescan())
    }

    fn flush_parameters_off_audio_thread(&mut self) -> bool {
        delegate!(self, backend => backend.flush_parameters_off_audio_thread())
    }

    /// Reached through an explicit `AudioPlugin::` path: both backends carry an
    /// inherent method of this name that answers the queue itself, and an
    /// inherent item shadows a trait one.
    fn parameter_event_queue(&self) -> Option<Arc<PluginParameterEventQueue>> {
        delegate!(self, backend => AudioPlugin::parameter_event_queue(backend))
    }

    fn accepts_midi(&self) -> bool {
        delegate!(self, backend => backend.accepts_midi())
    }
}

impl HostedPluginRuntime for HostedRuntime {
    fn is_activated(&self) -> bool {
        delegate!(self, backend => backend.is_activated())
    }

    fn audio_ports(&self) -> Result<&[AudioPort], AudioPortLayoutUnavailable> {
        delegate!(self, backend => backend.audio_ports())
    }

    fn processing_gate(&self) -> Arc<ProcessingGate> {
        delegate!(self, backend => backend.processing_gate())
    }

    fn sync_processing_state(&mut self) {
        delegate!(self, backend => backend.sync_processing_state())
    }

    fn set_transport(&mut self, transport: HostTransport) {
        delegate!(self, backend => backend.set_transport(transport))
    }

    fn process_with_parameter_updates(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
    ) {
        delegate!(self, backend => backend.process_with_parameter_updates(
            inputs,
            outputs,
            num_samples,
            parameter_updates,
        ))
    }

    fn process_with_midi_and_parameters(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
    ) {
        delegate!(self, backend => backend.process_with_midi_and_parameters(
            inputs,
            outputs,
            num_samples,
            midi_events,
            parameter_updates,
        ))
    }

    fn process_with_detector(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        detector: Option<(HostedDetectorBinding, &[f32])>,
    ) {
        match self {
            Self::Clap(plugin) => plugin.process_with_detector(
                inputs,
                outputs,
                num_samples,
                midi_events,
                parameter_updates,
                detector.and_then(|(binding, samples)| match binding {
                    HostedDetectorBinding::Clap(binding) => Some((binding, samples)),
                    HostedDetectorBinding::Vst3(_) => None,
                }),
            ),
            Self::Vst3(plugin) => plugin.process_with_detector(
                inputs,
                outputs,
                num_samples,
                midi_events,
                parameter_updates,
                detector,
            ),
        }
    }

    fn process_with_clap_aux_outputs(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        auxiliary: ClapAuxOutputs<'_>,
    ) {
        match self {
            Self::Clap(plugin) => plugin.process_with_aux_outputs(
                inputs,
                outputs,
                num_samples,
                midi_events,
                parameter_updates,
                auxiliary,
            ),
            Self::Vst3(plugin) => plugin.process_with_midi_and_parameters(
                inputs,
                outputs,
                num_samples,
                midi_events,
                parameter_updates,
            ),
        }
    }

    fn apply_host_parameter_write_to_editor(&mut self, param_id: u32, value: f64) {
        delegate!(self, backend => backend.apply_host_parameter_write_to_editor(param_id, value))
    }

    fn poll_latency_change(&mut self) -> Result<Option<u32>, PluginError> {
        delegate!(self, backend => HostedPluginRuntime::poll_latency_change(backend))
    }

    /// CLAP-only today: VST3 has no `request_callback`, so its backend keeps
    /// the trait's empty default and this arm never finds anything pending.
    fn service_main_thread_callback(&mut self) {
        delegate!(self, backend => backend.service_main_thread_callback())
    }

    fn latency_ms(&self) -> f64 {
        delegate!(self, backend => backend.latency_ms())
    }

    fn latency_samples(&self) -> u32 {
        delegate!(self, backend => backend.latency_samples())
    }

    fn tail_samples(&self) -> u32 {
        delegate!(self, backend => backend.tail_samples())
    }

    fn take_tail_change(&mut self) -> Option<u32> {
        delegate!(self, backend => backend.take_tail_change())
    }

    fn is_tail_active(&self) -> bool {
        delegate!(self, backend => backend.is_tail_active())
    }

    fn apply_component_restart(&mut self) -> Result<bool, PluginError> {
        delegate!(self, backend => HostedPluginRuntime::apply_component_restart(backend))
    }

    fn re_read_controller(&mut self) {
        delegate!(self, backend => HostedPluginRuntime::re_read_controller(backend))
    }

    fn controller_re_read_pending(&self) -> bool {
        delegate!(self, backend => HostedPluginRuntime::controller_re_read_pending(backend))
    }

    fn report_plugin_observations(&mut self) {
        delegate!(self, backend => backend.report_plugin_observations())
    }

    fn has_failed_a_process_call(&self) -> bool {
        delegate!(self, backend => backend.has_failed_a_process_call())
    }

    fn has_passed_a_block_unprocessed(&self) -> bool {
        delegate!(self, backend => backend.has_passed_a_block_unprocessed())
    }

    fn take_service_change(&mut self) -> Option<ServiceChange> {
        delegate!(self, backend => backend.take_service_change())
    }
}

impl HostedRuntime {
    /// Whether the plugin has flagged a latency change not yet polled. Reads
    /// the host's flag only, so a caller can decide whether the poll — which
    /// runs on the UI thread — is worth the trip.
    pub fn has_pending_latency_change(&self) -> bool {
        delegate!(self, backend => backend.has_pending_latency_change())
    }

    /// Leave the processing state from a thread that is not the audio thread.
    ///
    /// Not on the seam trait: it is the exception the gate documents, and only
    /// the runtime owner's unload and reactivate paths may take it.
    pub fn force_stop_processing_off_audio_thread(&mut self) {
        delegate!(self, backend => backend.force_stop_processing_off_audio_thread())
    }

    /// Install the wake fired when this plugin flags a latency change.
    ///
    /// Not on the seam trait because it is a loader concern rather than a
    /// runtime one: it is installed once, before the plugin is handed to the
    /// audio thread, and never touched again. Returns false when one is already
    /// installed — first install wins, so the wake cannot be hijacked mid-life.
    pub fn set_latency_change_notifier(&self, notifier: LatencyChangeNotifier) -> bool {
        delegate!(self, backend => backend.set_latency_change_notifier(notifier))
    }

    /// Install the wake fired when this plugin raises a
    /// [`crate::traits::PluginHostRequest`].
    ///
    /// A loader concern like the latency wake, and installed the same way.
    /// Reports whether a wake was installed, which is `false` for a second
    /// install. Both formats raise at least one ask — CLAP its editor resize,
    /// parameter rescan and state change; VST3 the `IComponentHandler2`
    /// `setDirty` state change, its editor resize being answered
    /// synchronously on the frame the plugin calls into.
    pub fn set_plugin_host_request_notifier(&self, notifier: PluginHostRequestNotifier) -> bool {
        match self {
            Self::Clap(backend) => backend.set_plugin_host_request_notifier(notifier),
            Self::Vst3(backend) => backend.set_plugin_host_request_notifier(notifier),
        }
    }

    /// Stage the parameter values the command fixture answers with.
    ///
    /// Fixture-only, and only the CLAP arm has one — the VST3 backend's tests
    /// drive a real COM plugin rather than a wrapper that pretends to be one, so
    /// there is nothing here for it to stand in for. Reaching this on a VST3
    /// runtime is a test wired to the wrong backend, and an error saying so
    /// beats silently doing nothing.
    #[cfg(feature = "engine-owned-command-fixture")]
    #[doc(hidden)]
    pub fn set_engine_owned_command_fixture_parameters(
        &mut self,
        parameters: Vec<PluginParameter>,
    ) -> Result<(), CommandFixtureError> {
        match self {
            Self::Clap(backend) => {
                backend.set_engine_owned_command_fixture_parameters(parameters);
                Ok(())
            }
            Self::Vst3(_) => Err(CommandFixtureError::Vst3HasNoFixture),
        }
    }

    /// Whether a CLAP instance needs its inactive flush on the main thread.
    pub fn has_inactive_parameter_flush(&self) -> bool {
        match self {
            Self::Clap(plugin) => plugin.has_inactive_parameter_flush(),
            Self::Vst3(_) => false,
        }
    }

    /// Flush an inactive CLAP instance on the host main thread.
    pub fn flush_inactive_parameters_on_main_thread(&mut self) -> bool {
        match self {
            Self::Clap(plugin) => plugin.flush_inactive_parameters_on_main_thread(),
            Self::Vst3(_) => false,
        }
    }

    /// The loaded plugin's format, for a caller that must report it.
    pub fn format(&self) -> crate::scanner::PluginFormat {
        match self {
            Self::Clap(_) => crate::scanner::PluginFormat::Clap,
            Self::Vst3(_) => crate::scanner::PluginFormat::Vst3,
        }
    }

    /// The rate this instance was activated at.
    ///
    /// The engine that registers this runtime compares its own rate against
    /// this one: a runtime activated on one clock renders mistuned on another,
    /// so the two must match before the runtime is ever handed to an engine.
    pub fn activation_sample_rate(&self) -> f64 {
        delegate!(self, backend => backend.sample_rate())
    }
}

#[cfg(all(test, feature = "engine-owned-command-fixture"))]
mod tests {
    use super::*;

    #[test]
    fn a_command_fixture_refusal_names_the_backend_without_one() {
        assert_eq!(
            CommandFixtureError::Vst3HasNoFixture.to_string(),
            "the VST3 backend has no command fixture"
        );
    }
}
