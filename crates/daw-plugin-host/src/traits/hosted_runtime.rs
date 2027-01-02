//! The runtime seam the shared hosted-plugin owner drives.

use super::audio_plugin::AudioPlugin;
use super::audio_ports::{
    AudioPort, AudioPortLayoutUnavailable, HostedAuxOutputs, HostedDetectorBinding,
};
use super::error::PluginError;
use super::host_inputs::{HostMidiEvent, HostParameterOrigin, HostParameterUpdate, HostTransport};
use super::processing_gate::ProcessingGate;
use super::service_changes::ServiceChange;

use std::sync::Arc;

/// What the shared runtime owner requires of a hosted plugin backend.
///
/// Split from [`AudioPlugin`] because these are the operations the RT/control
/// access seam serialises: the process entries it calls under the audio-thread
/// claim, the processing-state transition only the audio thread may perform,
/// and the latency re-query that runs under the control claim. A plugin that is
/// merely loaded (`AudioPlugin`) is not necessarily wired into the engine.
///
/// `SharedHostedPlugin` is generic over this trait rather than holding
/// `dyn HostedPluginRuntime`, so every call on the audio path monomorphises to
/// a direct call.
pub trait HostedPluginRuntime: AudioPlugin {
    /// Whether activation succeeded. An unactivated runtime is never processed.
    fn is_activated(&self) -> bool;

    /// Read the current instance's audio ports under the control claim. An
    /// empty slice means the instance reported no audio ports. The descriptors
    /// come from the same activation that built the processing buffers.
    fn audio_ports(&self) -> Result<&[AudioPort], AudioPortLayoutUnavailable> {
        if self.is_activated() {
            Err(AudioPortLayoutUnavailable::NotReported)
        } else {
            Err(AudioPortLayoutUnavailable::Inactive)
        }
    }

    /// Whether live Touch writes can be served now, read under exclusive audio access.
    /// Must not allocate, lock, or change the processing state.
    fn accepts_live_parameter_touch(&self) -> bool {
        self.is_activated()
    }

    /// The processing-state gate shared with the runtime owner.
    fn processing_gate(&self) -> Arc<ProcessingGate>;

    /// Carry out a pending processing-state transition. **Audio thread only.**
    fn sync_processing_state(&mut self);

    /// Stage the transport handed to the plugin with the next block.
    fn set_transport(&mut self, transport: HostTransport);

    /// Origins aligned with the next process call's parameter slice. RT-safe.
    fn set_parameter_update_origins(&mut self, _origins: &[HostParameterOrigin]) {}

    /// Refuse without mutation, or remove only this parameter's deferred scheduled
    /// values. Called under exclusive audio access before a Touch acquisition.
    fn acquire_parameter_on_audio_thread(&mut self, _param_id: u32) -> bool {
        false
    }

    /// Process a block with pending host-side parameter writes applied.
    fn process_with_parameter_updates(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        parameter_updates: &[HostParameterUpdate],
    );

    /// Process a block with MIDI and pending host-side parameter writes.
    ///
    /// The caller hands at most [`crate::traits::MAX_MIDI_EVENTS_PER_BLOCK`] note events, and
    /// every one of them reaches the plugin with this block.
    fn process_with_midi_and_parameters(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
    );

    /// Process a block with an optional, control-resolved detector.
    fn process_with_detector(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        _detector: Option<(HostedDetectorBinding, &[f32])>,
    ) {
        self.process_with_midi_and_parameters(
            inputs,
            outputs,
            num_samples,
            midi_events,
            parameter_updates,
        );
    }

    /// Process programme once and add the selected auxiliary outputs to their Buses.
    fn process_with_aux_outputs(
        &mut self,
        inputs: &[&[f32]],
        outputs: &mut [&mut [f32]],
        num_samples: usize,
        midi_events: &[HostMidiEvent],
        parameter_updates: &[HostParameterUpdate],
        _auxiliary: HostedAuxOutputs<'_>,
    ) {
        self.process_with_midi_and_parameters(
            inputs,
            outputs,
            num_samples,
            midi_events,
            parameter_updates,
        );
    }

    /// Tell the plugin's editor about a parameter the host wrote. Control path
    /// only, and never the audio thread.
    ///
    /// A host-side write reaches the processor through the audio thread's own
    /// queue, which the editor never sees. A format that keeps its editor in a
    /// separate object therefore has to be told a second time, or its knob keeps
    /// showing the value the user moved away from. The default is empty because a
    /// format whose editor reads the same object the processor writes has already
    /// been told.
    fn apply_host_parameter_write_to_editor(&mut self, _param_id: u32, _value: f64) {}

    /// Apply a latency change the plugin flagged, returning the new latency in
    /// frames, or `None` when nothing was pending. Control path only.
    fn poll_latency_change(&mut self) -> Result<Option<u32>, PluginError>;

    /// Run the deactivate/re-read/reactivate cycle the plugin asked for when it
    /// changed its buses or its whole component, and report whether one ran.
    /// **Control path, on the host's UI thread**, under the runtime owner's
    /// exclusive claim: the cycle is the plugin's own lifecycle, which its
    /// format binds to the UI thread.
    ///
    /// A layout the host cannot route is an `Err`, and the instance is left
    /// out of service on its slot rather than processed with the geometry it
    /// had before. The default answers that nothing was asked for, for a
    /// format whose restart requests arrive some other way.
    fn apply_component_restart(&mut self) -> Result<bool, PluginError> {
        Ok(false)
    }

    /// Read again what the host keeps from the plugin's controller, if a state
    /// restore or the plugin asked for it, with no lifecycle call: a waiting
    /// bus change or reload stays waiting. **Control path, on the host's UI
    /// thread.** The default does nothing, for a format whose host keeps none.
    fn re_read_controller(&mut self) {}

    /// Whether [`Self::re_read_controller`] has anything to read, so a caller
    /// takes the hop to the UI thread only when it does.
    fn controller_re_read_pending(&self) -> bool {
        false
    }

    /// Whether scheduling a main-thread callback visit would have work to do.
    fn has_pending_main_thread_callback(&self) -> bool {
        false
    }

    /// Answer the plugin's request that the host call `on_main_thread` on it,
    /// making that call if one is pending. Host UI thread under exclusive access.
    ///
    /// One method rather than a take and a call, because the ask and the call
    /// belong together: the plugin raised the request precisely so this call
    /// would happen, and a flag drained without the call would drop a request
    /// the plugin is waiting on. The default is empty because a
    /// format with no such ask has nothing pending, which is an answer rather
    /// than a gap.
    fn service_main_thread_callback(&mut self) {}

    /// Reported latency in milliseconds, at the rate the plugin was activated
    /// with. Milliseconds because that rate is known here and nowhere upstream.
    fn latency_ms(&self) -> f64;

    /// Reported latency in frames of the plugin's own activation rate.
    fn latency_samples(&self) -> u32;

    /// Reported processing tail in frames of the plugin's own activation rate —
    /// how long the plugin keeps sounding after its input goes quiet.
    ///
    /// Frames rather than the milliseconds latency is reported in, because both
    /// formats define a sentinel at the top of the range for an infinite tail —
    /// CLAP's "any value greater or equal to `INT32_MAX`", VST3's
    /// `kInfiniteTail` — and a sentinel does not survive a conversion.
    ///
    /// Zero means no tail, which is also what a plugin that declares nothing
    /// reports. Control path only.
    fn tail_samples(&self) -> u32;

    /// Take a tail change the plugin flagged, answering the tail it reports now,
    /// or `None` when nothing was pending. Control path only.
    ///
    /// Defaults to `None` for a format that has no way for a plugin to announce
    /// one: VST3 defines `getTailSamples` as a question the host asks and
    /// carries no tail-changed callback, so nothing there is ever pending.
    fn take_tail_change(&mut self) -> Option<u32> {
        None
    }

    /// Whether the plugin is actively draining a tail it declared right now.
    /// Control path only.
    ///
    /// The signal comes from a format's own process result — CLAP answers
    /// `CLAP_PROCESS_TAIL` and leaves the question to `clap.tail` — so a backend
    /// whose process call carries no status has no moment it could ever observe.
    /// The default is `false` for that reason: VST3's processor call answers
    /// nothing about its state, and a format that gains an equivalent overrides
    /// this.
    fn is_tail_active(&self) -> bool {
        false
    }

    /// Say out loud what the audio thread recorded about this plugin.
    ///
    /// The audio thread may not allocate or take the I/O lock, so a plugin that
    /// failed a process call is latched as a flag, a lost parameter value is
    /// counted, and both are reported from here. Latched, so a plugin failing
    /// every block still produces one line. Control path only, and cheap for a
    /// plugin that recorded nothing: the recurring visit driven by
    /// [`crate::traits::take_pending_process_refusal_signal`] calls it on every instance, and
    /// only one that recorded something has anything to say.
    fn report_plugin_observations(&mut self) {}

    /// Whether the plugin has failed a process call since it was created — the
    /// latch [`Self::report_plugin_observations`] reports from. Control path
    /// only. A block it failed passed through dry or silent, so a caller that
    /// needs every block processed (an offline print) refuses on it. The
    /// default is `false`: a backend with no failure signal has none to latch.
    fn has_failed_a_process_call(&self) -> bool {
        false
    }

    /// Whether a block was passed through untouched because the plugin was not
    /// in the processing state the host asked it into — it refused to start
    /// processing. A block after a requested stop does not count. Control path
    /// only; a realtime host keeps passing such blocks through, and a caller
    /// that needs every block processed refuses on it. The default is `false`,
    /// for a backend with no processing state to refuse.
    fn has_passed_a_block_unprocessed(&self) -> bool {
        false
    }

    /// Take the change in whether the host has taken this instance out of
    /// service, answering it once per change: the reason it is out now, or that
    /// it is back. `None` while the answer is the one last given. Control path
    /// only.
    ///
    /// The audio thread latches the states behind this and raises
    /// [`crate::traits::signal_pending_service_change`]; this is the answer a control-path
    /// visit reads afterwards. The default is `None`, for a backend that never
    /// takes an instance out of service.
    fn take_service_change(&mut self) -> Option<ServiceChange> {
        None
    }
}
