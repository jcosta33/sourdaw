//! The hosted Grinder amp body and its model-update payload.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::scheduler::devices::resting::EffectRestPolicy;
use crate::timeline::BuiltinParamName;
use crate::timeline::DeviceParam;
use daw_dsp::grinder::engine::GrinderEngine;
use daw_dsp::grinder::nam::native_admission::NativeGrinderModelRequest;
use daw_dsp::grinder::nam::native_admission::NativePreparedNam;
use daw_dsp::primitives::sanitize::sanitize_block;

/// The prepared network and ordered parameter writes share one callback admission.
pub struct GrinderModelUpdate {
    pub admission: NativeGrinderModelRequest,
    /// Resolved, ordered and bounded by the control-side graph mapper.
    pub parameters: Box<[(DeviceParam, f32)]>,
    /// Constructor defaults that have no equivalent numeric write.
    pub reset_parameter_ids: Box<[BuiltinParamName]>,
}
/// Frames one run of the Grinder body renders, which is the render quantum
/// the web runtime hands its own instance (an
/// `AudioWorkletProcessor` whose `process` is called with 128 frames).
///
/// [`GrinderEngine::process_block`] is a per-sample loop with no internal
/// block-scoped state — unlike Crust's look-ahead meters, nothing here
/// advances differently for a callback split into runs versus one call over
/// the whole buffer — so the split is inaudible in the samples this body
/// produces. The run exists so the sanitize boundary lands exactly where
/// `GrinderInstance::process` puts its
/// own, rather than for any state the engine itself carries in blocks.
pub(in crate::scheduler::devices) const GRINDER_RUN_FRAMES: usize = 128;

/// The Grinder patch keys that must land before every other entry, in the
/// order they must land.
///
/// `neuralEnabled` and `engineMode` are two names for one thing: both arms of
/// [`NeuralCapture::set_param`](daw_dsp::grinder) write the neural stage's
/// single `engine_mode` field, `neuralEnabled` through a
/// boolean simplification — Hybrid above 0.5, Circuit at or below it — and
/// `engineMode` through the exact three-way index (Circuit, Capture, Hybrid).
/// Leading with `neuralEnabled` leaves the exact pick, `engineMode`, to land
/// with the rest of the record, so a record carrying both builds the mode it
/// names outright rather than the simplification of it.
///
/// This law governs the build from a persisted record: the mapper
/// (`name_ordered_keys`) sorts
/// a record's keys by name before applying it, which would put `engineMode`
/// before `neuralEnabled` and let the simplification win, so `neuralEnabled`
/// leads and the exact pick lands last.
///
/// Live single-key writes reach the body one command at a time in the
/// bridge's own order and are outside this law — every live door
/// (`updateDeviceParam`, `sendNativeDeviceParameters`) delivers one key per
/// command in bridge order, engineMode first, so live writes never meet this
/// precedence. The web host's replay of a record has no ordering law of its
/// own either.
pub(in crate::scheduler::devices) const GRINDER_PATCH_PRECEDENCE: &[&str] = &["neuralEnabled"];

/// Grinder, the guitar-amp modeller, hosted as a built-in effect body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's
/// preamp, tone stack, power amp, cabinet convolver and neural-capture stage
/// would set the size of every command the engine sends.
///
/// This hosts [`GrinderEngine`] rather than `daw_dsp::grinder::GrinderInstance`,
/// which is the wasm binding: the instance owns raw-pointer input, output and
/// automation-SAB buffers so a worklet can write through them, and a host
/// that is handed the callback's own pair has nothing to do with any of them.
///
/// ## Why this body declares no latency
///
/// Grinder's DSP reports delay from its circuit stages. A native-carried
/// strip's Web Audio chain is built and gated shut rather than torn down, so
/// its `GrinderNode` goes on receiving `latency-changed` from the worklet and
/// `grinderDescriptor` goes on reporting the figure through `reportLatency`
/// into `externalLatencyRegistry` on ready and on every change.
/// `getTrackLatency` and `getCompensationDelay` turn that into the strip's
/// `compensationDelaySeconds`, which `projectLiveGraphProgramme` and
/// `projectLiveAutomationWrites` fold into what the native engine is told to
/// play.
///
/// Declaring a figure through [`GraphCommand::SetEffectLatency`] as well would
/// therefore compensate one delay twice and push every other device on the
/// strip late by exactly that figure. That command is not reserved for hosted
/// plugins — [`BacteriaBody`] declares through it too — but Grinder's figure
/// still travels the registry, so this body declares nothing.
pub struct GrinderBody {
    engine: GrinderEngine,
    gate_enabled: bool,
    gate_release_ms: f32,
    pre_comp_enabled: bool,
    pre_comp_release_ms: f32,
    post_comp_enabled: bool,
    post_comp_release_ms: f32,
    sag_recovery_ms: f32,
}

impl GrinderBody {
    /// Build the amp on the control thread — it allocates its cabinet
    /// convolution rings, its neural-capture buffers and its pedal state,
    /// none of which the audio thread may do.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            engine: GrinderEngine::new(sample_rate),
            gate_enabled: false,
            gate_release_ms: 90.0,
            pre_comp_enabled: false,
            pre_comp_release_ms: 200.0,
            post_comp_enabled: false,
            post_comp_release_ms: 200.0,
            sag_recovery_ms: 200.0,
        }
    }

    pub(in crate::scheduler::devices) fn rest_policy(&self, sample_rate: f32) -> EffectRestPolicy {
        let rate = sample_rate.max(1.0);
        let max_tau_ms = [
            self.sag_recovery_ms * 2.10,
            if self.gate_enabled {
                self.gate_release_ms.max(5.0)
            } else {
                0.0
            },
            if self.pre_comp_enabled {
                self.pre_comp_release_ms
            } else {
                0.0
            },
            if self.post_comp_enabled {
                self.post_comp_release_ms
            } else {
                0.0
            },
        ]
        .into_iter()
        .fold(0.0_f32, f32::max);
        if max_tau_ms > 5000.0 {
            return EffectRestPolicy::AlwaysActive;
        }
        let secs = (max_tau_ms * 0.001 * 18.0 + 0.1).max(1.0);
        EffectRestPolicy::QuietHoldover {
            holdover_frames: (rate * secs).ceil() as usize,
        }
    }

    pub fn swap_native_model(
        &mut self,
        model: Option<NativePreparedNam>,
    ) -> Option<NativePreparedNam> {
        self.engine.swap_native_neural_model(model)
    }

    pub fn has_native_model(&self) -> bool {
        self.engine.native_neural_model().is_some()
    }

    /// Retire a stale native model at registration, or activate the current
    /// one; answers the model that was displaced.
    pub(in crate::scheduler::devices) fn activate_or_retire_stale_model(
        &mut self,
    ) -> Option<NativePreparedNam> {
        if self
            .engine
            .native_neural_model()
            .is_some_and(|model| !model.lease.is_current())
        {
            let stale = self.swap_native_model(None);
            if let Some(model) = &stale {
                model.lease.retire();
            }
            stale
        } else {
            self.activate_native_model();
            None
        }
    }

    /// Restore one constructor default the prepared model update names.
    pub(in crate::scheduler) fn restore_parameter_default(&mut self, name: &str) {
        if name == "gateRelease" {
            self.gate_release_ms = 90.0;
        }
        self.engine.restore_parameter_default(name);
    }

    pub(in crate::scheduler) fn activate_native_model(&self) {
        if let Some(model) = self.engine.native_neural_model() {
            model.lease.activate();
        }
    }

    /// Amplify the block in place.
    ///
    /// Written rather than summed because an effect transforms the signal it
    /// was handed: what it produces stands where its input stood, and summing
    /// would leave the dry programme underneath the amplified one.
    ///
    /// The block is split into runs of at most [`GRINDER_RUN_FRAMES`], each
    /// one a whole `process_block` call, and each run's output is scrubbed of
    /// non-finite samples exactly as `GrinderInstance::process` scrubs its own
    /// output buffers before handing them back. The scrubbed count is dropped
    /// here: the web path reports it as device health over a port this body
    /// does not have, and a counter no reader can reach would be state carried
    /// for nobody.
    ///
    /// Nothing here allocates: the runs are subslices of the callback's own
    /// pair, and the amp's state is all preallocated.
    pub(in crate::scheduler::devices) fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        let frames = left.len().min(right.len());
        let mut rendered = 0;
        while rendered < frames {
            let run_end = rendered + (frames - rendered).min(GRINDER_RUN_FRAMES);
            self.engine
                .process_block(&mut left[rendered..run_end], &mut right[rendered..run_end]);
            sanitize_block(&mut left[rendered..run_end]);
            sanitize_block(&mut right[rendered..run_end]);
            rendered = run_end;
        }
    }

    /// Write one of the amp's own parameters by name.
    ///
    /// Real-time safe: the name arrives inline in the command
    /// ([`BuiltinParamName`]) and the amp resolves it by comparison,
    /// allocating nothing. The engine's own `bypass` name is one of those
    /// parameters and is forwarded like any other; the device's bypass is the
    /// graph's own [`GraphCommand::SetBypass`], as it is for every other body.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        if value.is_finite() {
            match name {
                "gateEnabled" => self.gate_enabled = value > 0.5,
                "gateRelease" => self.gate_release_ms = value.max(5.0),
                "preCompressorEnabled" => self.pre_comp_enabled = value > 0.5,
                "preCompressorRelease" => self.pre_comp_release_ms = value.max(1.0),
                "postCompressorEnabled" => self.post_comp_enabled = value > 0.5,
                "postCompressorRelease" => self.post_comp_release_ms = value.max(1.0),
                "sagRecovery" => self.sag_recovery_ms = value.max(1.0),
                _ => {}
            }
        }
        self.engine.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses
    /// the command ring.
    ///
    /// [`GRINDER_PATCH_PRECEDENCE`] lands first through
    /// [`BuiltinEffectType::patch_precedence`] and [`precedence_first`]: a
    /// patch is an unordered record, and `neuralEnabled` writes the same
    /// `engine_mode` slot `engineMode` does — applied anywhere else, the
    /// simplified boolean could silently undo the exact three-way pick the
    /// record also carries by nothing more than an accident of draw order.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Grinder.patch_precedence(),
        ) {
            let Some(name) = name.as_str() else {
                continue;
            };
            self.set_param(name, value);
        }
    }
}

#[cfg(test)]
mod tests;
