//! The hosted Crust mastering limiter body.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::timeline::BuiltinParamName;
use daw_dsp::crust::engine::CrustEngine;
use daw_dsp::crust::params::Algorithm;
use daw_dsp::primitives::sanitize::sanitize_block;

/// Frames one run of the Crust body renders, which is the render quantum the
/// web runtime hands its own instance (an
/// `AudioWorkletProcessor` whose `process` is called with 128 frames).
///
/// [`CrustEngine::process_block`] caps a single call at its own `MAX_BLOCK`
/// of 4096 frames, so a device buffer longer than that would be silently cut
/// short; and its input and output peak meters are per-call figures decayed
/// once per block, so a callback split into runs this size advances them as
/// the worklet does rather than once for a buffer of whatever length the
/// driver chose. The output samples themselves do not show the split: the
/// limiting path is per-sample, the gain state carries across calls, and the
/// look-ahead ring is untouched by a block boundary.
pub(in crate::scheduler::devices) const CRUST_RUN_FRAMES: usize = 128;

/// The Crust patch keys that must land before every other entry, in the order
/// they must land.
///
/// `style` and `algorithm` are two names for one thing: both arms of
/// [`CrustEngine::set_param`] write the engine's single `algorithm` field,
/// `style` through `Algorithm::from_style_index` (the panel's three-way PLAY
/// control) and `algorithm` through `Algorithm::from_index` (the eight-way
/// SHAPE list). Leading with `style` leaves the exact pick, `algorithm`, to
/// land with the rest of the record, so a record carrying both builds the
/// algorithm it names outright rather than the simplification of it.
///
/// This is the body's own law rather than a mirror of the web host's: neither
/// name is a device descriptor parameter id, and the web host applies a
/// device's record in first-insertion order
/// (`Object.entries(device.parameterValues)`)
/// over an open record, so there is no order there to mirror. A PLAY tile
/// persists `style` and the algorithm it derives, in that order;
/// a SHAPE pill
/// refines `algorithm` alone. `algorithm` is therefore always the engine's
/// own pick, and this law exists so the exact pick lands last whatever order
/// a `HashMap` record draws; a record written before this contract (stale
/// `algorithm` beside a newer `style`) resolves to its exact pick rather than
/// the simplification of it.
pub(in crate::scheduler::devices) const CRUST_PATCH_PRECEDENCE: &[&str] = &["style"];

/// Crust, the true-peak mastering limiter, hosted as a built-in effect body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's five
/// band limiters, its safety stage, its oversampled saturator and its dry
/// delay line would set the size of every command the engine sends.
///
/// This hosts [`CrustEngine`] rather than `daw_dsp::crust::CrustInstance`,
/// which is the wasm binding: the instance owns raw-pointer input and output
/// buffers so a worklet can write through them, and a host that is handed the
/// callback's own pair has nothing to do with any of them.
///
/// ## Why this body declares no latency
///
/// Crust's look-ahead is real delay, and it is already compensated for the
/// strip the native engine carries. A native-carried strip's Web Audio chain
/// is built and gated shut rather than torn down, so its `CrustNode` goes on
/// receiving `latency-changed` from the worklet and `crustDescriptor` goes on
/// reporting the figure through `reportLatency` into `externalLatencyRegistry`
/// on ready and on every change. `getTrackLatency` and `getCompensationDelay`
/// turn that into the strip's `compensationDelaySeconds`, which
/// `projectLiveGraphProgramme` and `projectLiveAutomationWrites` fold into what
/// the native engine is told to play.
///
/// Declaring Crust's figure through [`GraphCommand::SetEffectLatency`] as well
/// would therefore compensate one delay twice and push every other device on
/// the strip late by exactly that figure. That command is not reserved for
/// hosted plugins — [`BacteriaBody`] declares through it too — but Crust's
/// figure still travels the registry, so this body declares nothing.
pub struct CrustBody {
    engine: CrustEngine,
    algorithm_release_ms: f32,
    release_ms: f32,
    release_auto: bool,
    lookahead_ms: f32,
}

impl CrustBody {
    /// Build the limiter on the control thread — it allocates its look-ahead
    /// rings, its dry delay line, its block scratch and its loudness meters,
    /// none of which the audio thread may do.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            engine: CrustEngine::new(sample_rate),
            algorithm_release_ms: Algorithm::Transparent.profile().release_ms,
            release_ms: 0.0,
            release_auto: true,
            lookahead_ms: 2.0,
        }
    }

    pub(in crate::scheduler::devices) fn quiet_holdover_frames(&self, sample_rate: f32) -> usize {
        let release_auto = self.release_auto || self.release_ms <= 0.0;
        let effective_release_ms = if release_auto {
            self.algorithm_release_ms
        } else {
            self.release_ms
        };
        let lookahead_secs = self.lookahead_ms * 0.001;
        let holdover_secs = effective_release_ms * 0.001 * 18.0 + lookahead_secs + 0.15;
        (holdover_secs * sample_rate.max(1.0)).ceil() as usize
    }

    /// Limit the block in place.
    ///
    /// Written rather than summed because an effect transforms the signal it
    /// was handed: what it produces stands where its input stood, and summing
    /// would leave the unlimited programme underneath the limited one.
    ///
    /// The block is split into runs of at most [`CRUST_RUN_FRAMES`], each one
    /// a whole `process_block` call, and each run's output is scrubbed of
    /// non-finite samples exactly as `CrustInstance::process` scrubs its own
    /// output buffers before handing them back. The scrubbed count is dropped
    /// here: the web path reports it as device health over a port this body
    /// does not have, and a counter no reader can reach would be state carried
    /// for nobody.
    ///
    /// Nothing here allocates: the runs are subslices of the callback's own
    /// pair, and the limiter's state is all preallocated.
    pub(in crate::scheduler::devices) fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        let frames = left.len().min(right.len());
        let mut rendered = 0;
        while rendered < frames {
            let run_end = rendered + (frames - rendered).min(CRUST_RUN_FRAMES);
            self.engine
                .process_block(&mut left[rendered..run_end], &mut right[rendered..run_end]);
            sanitize_block(&mut left[rendered..run_end]);
            sanitize_block(&mut right[rendered..run_end]);
            rendered = run_end;
        }
    }

    /// Write one of the limiter's own parameters by name.
    ///
    /// Real-time safe: the name arrives inline in the command
    /// ([`BuiltinParamName`]) and the limiter resolves it by comparison,
    /// allocating nothing. The engine's own `bypass` name is one of those
    /// parameters and is forwarded like any other; the device's bypass is the
    /// graph's own [`GraphCommand::SetBypass`], as it is for every other body.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        if value.is_finite() {
            match name {
                "style" => {
                    let profile = Algorithm::from_style_index(value.max(0.0) as u32).profile();
                    self.algorithm_release_ms = profile.release_ms;
                }
                "algorithm" => {
                    let profile = Algorithm::from_index(value.max(0.0) as u32).profile();
                    self.algorithm_release_ms = profile.release_ms;
                }
                "release" => self.release_ms = value.clamp(0.0, 1_000.0),
                "release_auto" => self.release_auto = value > 0.5,
                "lookahead" => self.lookahead_ms = value.clamp(0.0, 10.0),
                _ => {}
            }
        }
        self.engine.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses
    /// the command ring.
    ///
    /// [`CRUST_PATCH_PRECEDENCE`] lands first through
    /// [`BuiltinEffectType::patch_precedence`] and [`precedence_first`]: a
    /// patch is an unordered record, and `style` writes the same algorithm
    /// slot `algorithm` does — applied anywhere else, the simplified
    /// three-way pick could silently undo the exact one the record also
    /// carries by nothing more than an accident of draw order.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Crust.patch_precedence(),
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
