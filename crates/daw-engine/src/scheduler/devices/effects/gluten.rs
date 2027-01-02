//! The hosted Gluten compressor body.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::timeline::BuiltinParamName;
use daw_dsp::gluten::engine::GlutenEngine;
use daw_dsp::primitives::sanitize::sanitize_block;

/// Frames one run of the Gluten body renders, which is the render quantum
/// the web runtime hands its own instance (an
/// `AudioWorkletProcessor` whose `process` is called with 128 frames).
///
/// [`GlutenEngine::process_block`] keeps block-scoped state — the
/// gain-reduction history ring it pushes one entry per call, the per-block
/// meters, and the crest and correlation accumulators it resets per call — so
/// a callback split into runs this size advances that state exactly as the
/// worklet does rather than once for a device buffer of whatever length the
/// driver chose. It also keeps every run inside the engine's 4096-frame
/// external-sidechain buffers, which `process_block` indexes per frame.
pub(in crate::scheduler::devices) const GLUTEN_RUN_FRAMES: usize = 128;

/// The Gluten patch keys that rewrite other names when written, in the
/// order they must land ahead of a patch's remaining entries.
///
/// `style` loads a whole style onto the topology it implies (threshold, ratio,
/// attack, release, knee, range, auto_release, mix, and the active topology
/// itself); `topology` selects the active topology and rewrites no other name;
/// `amount` writes threshold and ratio on every topology; `vca_type` presets
/// `vca_character` to 0, 0.003 or 0.008. `style` leads `topology` because its
/// write also selects a topology: landing first, it lets an explicit
/// `topology` entry behind it win, so the engine runs the topology the patch
/// stores — reversed, every replay would resurrect the style's own topology
/// and a stored `topology` could never disagree with it. `amount`
/// follows `topology` so its threshold and ratio beat the style's, and
/// `vca_type` lands last of the four so an explicit `vca_character` behind it
/// wins on every host (a Color turned after the type).
/// The web host names the same order, which
/// replays a device's record through `orderDeviceParametersForReplay`.
/// Matching that order here is what lets the
/// native body build the same compressor from the same record the worklet
/// would.
pub(in crate::scheduler::devices) const GLUTEN_MACRO_KEYS: &[&str] =
    &["style", "topology", "amount", "vca_type"];

/// The Gluten bus compressor, hosted as a built-in effect body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's four
/// topologies, its four sidechain chains and its two lookahead delay lines
/// would set the size of every command the engine sends.
///
/// This hosts [`GlutenEngine`] rather than `daw_dsp::gluten::GlutenInstance`,
/// which is the wasm binding: the instance owns raw-pointer input, output and
/// sidechain buffers so a worklet can write through them, and a host that is
/// handed the callback's own pair has nothing to do with any of them.
pub struct GlutenBody {
    engine: GlutenEngine,
    vca_release_ms: f32,
    fet_release_ms: f32,
    diode_release_ms: f32,
    auto_release: bool,
    topology: u8,
    blend_topology: u8,
    blend_amount: f32,
}

impl GlutenBody {
    /// Build the compressor on the control thread — it allocates its
    /// sidechain buffers and its lookahead lines, neither of which the audio
    /// thread may do.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            engine: GlutenEngine::new(sample_rate),
            vca_release_ms: 300.0,
            fet_release_ms: 300.0,
            diode_release_ms: 400.0,
            auto_release: true,
            topology: 0,
            blend_topology: 1,
            blend_amount: 0.0,
        }
    }

    #[inline]
    fn topology_release(&self, topology: u8) -> (f32, bool) {
        match topology {
            1 => (0.0, true),
            2 => (self.fet_release_ms, false),
            3 => (self.diode_release_ms, false),
            _ => {
                let release_ms = if self.auto_release {
                    self.vca_release_ms.max(619.0)
                } else {
                    self.vca_release_ms
                };
                (release_ms, false)
            }
        }
    }

    pub(in crate::scheduler::devices) fn quiet_holdover_frames(&self, sample_rate: f32) -> usize {
        let (mut active_release_ms, mut opto_active) = self.topology_release(self.topology);
        if self.blend_amount > 0.001 {
            let (blend_release_ms, blend_opto) = self.topology_release(self.blend_topology);
            active_release_ms = active_release_ms.max(blend_release_ms);
            opto_active |= blend_opto;
        }
        let mut seconds = (active_release_ms * 0.001 * 24.0 + 0.25).max(1.0);
        if opto_active {
            seconds = seconds.max(48.5);
        }
        (sample_rate.max(1.0) * seconds).ceil() as usize
    }

    /// Compress the block in place.
    ///
    /// Written rather than summed because an effect transforms the signal it
    /// was handed: what it produces stands where its input stood, and summing
    /// would leave the uncompressed programme underneath the compressed one.
    ///
    /// The block is split into runs of at most [`GLUTEN_RUN_FRAMES`], each one
    /// a whole `process_block` call, and each run's output is scrubbed of
    /// non-finite samples exactly as the worklet scrubs its own output buffer
    /// before returning it. The scrubbed count is dropped here: the web path
    /// reports it as device health over a port this body does not have, and a
    /// counter no reader can reach would be state carried for nobody.
    ///
    /// The external sidechain is never set. The web runtime leaves
    /// `GlutenNode`'s second input unconnected, so the worklet hands its
    /// instance silence there; the engine's own buffers are silent from
    /// construction and nothing here disturbs them, which is the same
    /// detector source by a shorter route.
    ///
    /// Nothing here allocates: the runs are subslices of the callback's own
    /// pair, and the compressor's state is all preallocated.
    pub(in crate::scheduler::devices) fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        let frames = left.len().min(right.len());
        let mut rendered = 0;
        while rendered < frames {
            let run_end = rendered + (frames - rendered).min(GLUTEN_RUN_FRAMES);
            self.engine
                .process_block(&mut left[rendered..run_end], &mut right[rendered..run_end]);
            sanitize_block(&mut left[rendered..run_end]);
            sanitize_block(&mut right[rendered..run_end]);
            rendered = run_end;
        }
    }

    /// Write one of the compressor's own parameters by name.
    ///
    /// Real-time safe: the name arrives inline in the command
    /// ([`BuiltinParamName`]) and the compressor resolves it by comparison,
    /// allocating nothing.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        if value.is_finite() {
            match name {
                "release" => {
                    let clamped = value.clamp(25.0, 5000.0);
                    self.vca_release_ms = clamped;
                    self.fet_release_ms = clamped;
                }
                "auto_release" => self.auto_release = value > 0.5,
                "recovery" => {
                    self.diode_release_ms = match (value as u8).clamp(1, 5) {
                        1 => 50.0,
                        2 => 100.0,
                        3 => 400.0,
                        4 => 800.0,
                        _ => 1500.0,
                    };
                }
                "topology" => {
                    self.topology = match value as u8 {
                        1 => 1,
                        2 => 2,
                        3 => 3,
                        _ => 0,
                    };
                }
                "blend_topology" => {
                    self.blend_topology = match value as u8 {
                        0 => 0,
                        2 => 2,
                        3 => 3,
                        _ => 1,
                    };
                }
                "blend_amount" => self.blend_amount = value.clamp(0.0, 1.0),
                "style" => match value as u8 {
                    1 => {
                        self.topology = 2;
                        self.fet_release_ms = 250.0;
                    }
                    2 => self.topology = 1,
                    3 => {
                        self.topology = 0;
                        self.vca_release_ms = 800.0;
                        self.auto_release = false;
                    }
                    _ => {
                        self.topology = 0;
                        self.auto_release = true;
                    }
                },
                _ => {}
            }
        }
        self.engine.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses
    /// the command ring.
    ///
    /// [`GLUTEN_MACRO_KEYS`] land first, in that order, through
    /// [`BuiltinEffectType::patch_precedence`] and [`precedence_first`]: a
    /// patch is an unordered record, and each of those keys rewrites
    /// other names the same record may also carry — applied anywhere else,
    /// a macro could silently undo a more specific entry the record placed
    /// ahead of it by nothing more than an accident of draw order.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Gluten.patch_precedence(),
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
