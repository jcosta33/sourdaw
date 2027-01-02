//! The hosted Dutch Oven reverb body.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::timeline::BuiltinParamName;
use proof_chamber::ProofChamberInstance;
use proof_chamber::PROOF_CHAMBER_BLOCK_FRAMES;

/// The Dutch Oven patch keys that must land before every other entry — none.
///
/// Every other body's law exists because one of its names rewrites another the
/// same record may carry, so a record drawn in the wrong order settles on the
/// wrong device. The reverb has two names that look like that pair and are not.
///
/// `algorithm` puts the engine it selects back to its constructor state, which
/// does discard what an earlier write left on it — and then replays the
/// instance's own parameter cache into it (`ProofChamberInstance::set_param`,
/// `replay_cached_parameters`). Every
/// forwarded name is cached at the moment it is written, so a value written
/// before the selection reaches the selected engine as surely as one written
/// after it. `fdn_damping_version` acts on the current engine at once
/// (`apply_fdn_damping_version`) *and* is re-applied on every later selection,
/// so it is not lost by arriving first either — and the FDN arms it and `decay`
/// both touch each recompute the whole absorptive filter set from the current
/// state (`FdnReverb::update_absorptive_filters`)
/// rather than from the state at their own write time.
///
/// So a record builds the same device whatever order it is drawn in, and
/// [`precedence_first`] with this empty law is the identity over it.
///
/// Kept as a law rather than special-cased at the call site so the record build
/// stays one code path with the other bodies': a reverb name that does come to
/// alias another is answered here, where every other body answers it.
pub(in crate::scheduler::devices) const DUTCH_OVEN_PATCH_PRECEDENCE: &[&str] = &[];

/// Dutch Oven, the multi-engine reverb, hosted as a built-in effect body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's five
/// preallocated engines — a plate, two FDN tanks, a spring and a reverse
/// buffer, each with its own delay lines, pre-delay buffer and decay-rate EQ —
/// would set the size of every command the engine sends.
///
/// This hosts [`ProofChamberInstance`] rather than `ProofChamber`, the plate
/// engine underneath it, and that choice is what makes the native render the
/// web render. The instance owns everything the plate does not: the `algorithm`
/// selection across five preallocated engines, the `vintage` character stage
/// that survives a selection, the `fdn_damping_version` curve the two FDN tanks
/// read, the parameter cache that re-forwards every written value into an
/// engine a selection has just reset, and the sanitize pass over both output
/// channels. A body wrapping the bare plate would answer `algorithm` and
/// `vintage` with silence and would render a project's FDN patch on a plate.
///
/// ## Names the graph owns
///
/// None. Every name reaches the instance. The device's bypass arrives as the
/// record's own `bypassed` field and travels as [`GraphCommand::SetBypass`],
/// never as a parameter — the `dutch-oven` descriptor
/// declares no `bypass` row, and `ProofChamberInstance::set_param` has no arm
/// for one — so there is no graph-owned name to withhold. Nor is
/// there a record-door refusal like [`PROOF_RECORD_REFUSED`]: no wire name
/// engages a session-only audition here, and the one internal name the record
/// carries beyond the descriptor's automatable rows,
/// `fdn_damping_version`, is exactly the one a record *must* carry — `addDevice`
/// merges the
/// descriptor's `internalParameterValues` into `parameterValues` at creation, so
/// a project that never sees the name in a panel still persists it, and
/// withholding it would open every saved FDN patch on the legacy damping curve.
///
/// ## How this body is compensated
///
/// `ProofChamberInstance::get_latency` reports 0 for every engine an
/// `algorithm` write can select, and 128 for the two convolution-backed engines
/// no wire value reaches (`select_unexposed_engine` is Rust-only and nothing
/// ships an impulse response). So in production this body declares 0 — a
/// declaration all the same, not a refusal to declare
/// ([`PluginCore::declared_latency_frames`]), which leaves the graph already
/// holding a figure the next write to the body can move
/// ([`ActiveEffect::refresh_declared_latency`]) if an IR transport ever makes a
/// latent engine reachable. [`Self::latency_samples`] reads the instance rather
/// than returning that 0 as a literal for the same reason: the figure is the
/// instance's to state.
///
/// It ships and holds no dry line, on the law [`ProofBody`] states: a dry line
/// is read on the bypassed pass alone, and that is the pass on which this body
/// declares 0.
pub struct DutchOvenBody {
    instance: ProofChamberInstance,
    mod_depth: f32,
    algorithm: u8,
}

impl DutchOvenBody {
    /// Build the reverb on the control thread.
    ///
    /// `ProofChamberInstance::new` builds all five selectable engines up front
    /// — the plate's diffusion and tank buffers, both FDN tanks' delay lines
    /// sized for their longest reachable delay, the spring's chirp allpasses,
    /// the reverse buffer, each engine's decay-rate EQ and output stage, the
    /// vintage processor and the two 1024-frame output buffers. Those are
    /// allocations the audio thread may not perform, which is why
    /// every engine is built here and a later `algorithm` write selects and
    /// resets one rather than constructing it.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            instance: ProofChamberInstance::new(sample_rate),
            mod_depth: 0.3,
            algorithm: 0,
        }
    }

    /// Whether chorus/tank modulation is active; modulated reverbs stay awake
    /// so FDN LFO phase never drifts across silence.
    #[inline]
    pub(in crate::scheduler::devices) fn has_modulation(&self) -> bool {
        self.mod_depth.abs() > 0.0
    }

    /// Whether the reverse algorithm (`algorithm == 6`) is selected, which
    /// buffers up to 3.0s before emitting its reversed grain.
    #[inline]
    pub(in crate::scheduler::devices) fn is_reverse(&self) -> bool {
        self.algorithm == 6
    }

    /// Process the block in place.
    ///
    /// Written rather than summed because an effect transforms the signal it
    /// was handed: what it produces stands where its input stood, and summing
    /// would leave the dry programme underneath the reverberated one. The
    /// instance's own `mix` control is what decides how much dry survives.
    ///
    /// The block is split into runs of at most [`PROOF_CHAMBER_BLOCK_FRAMES`],
    /// each one a whole `process` call, and each run is copied back out of the
    /// instance's buffers before the next call overwrites them. A single call
    /// for a longer block would render one run's worth and leave the remainder
    /// of the callback carrying its dry input — the reverb would cut out for
    /// every frame past the first 1024 of a long callback. The instance carries
    /// no block-scoped state across a call, so a callback rendered in runs and
    /// the same callback rendered in one call — where the instance could take
    /// one — produce identical samples.
    ///
    /// Nothing here allocates: the runs render into buffers the instance
    /// already owns and the copies are between slices that already exist.
    pub(in crate::scheduler::devices) fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        let frames = left.len().min(right.len());
        let mut rendered = 0;
        while rendered < frames {
            let run_end = rendered + (frames - rendered).min(PROOF_CHAMBER_BLOCK_FRAMES);
            self.render_run(&mut left[rendered..run_end], &mut right[rendered..run_end]);
            rendered = run_end;
        }
    }

    /// Render one run through the instance and copy both channels back.
    pub(in crate::scheduler::devices) fn render_run(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let run = left.len();
        // The right pointer is derived after the render, never before, for the
        // reason given on [`FermenterBody::render_run`]: the render takes a
        // mutable reborrow of the instance, which under the aliasing model
        // retires any pointer derived from an earlier shared borrow of it.
        let rendered_left = self.instance.process(left, right, run as u32);
        let rendered_right = self.instance.get_right_ptr();
        // SAFETY: both pointers were derived after the render and name the
        // instance's own output buffers. `ProofChamberInstance::new` sizes
        // both output buffers at `PROOF_CHAMBER_BLOCK_FRAMES` and `process`
        // clamps to it, so the host's `run` bound and the instance's capacity
        // are one exported fact; no method resizes the buffers, so each slice
        // is inside the allocation it names. The two buffers are separate heap
        // allocations, so the pair of slices aliases nothing, and neither
        // aliases the callback's own `left`/`right`. Nothing mutates the
        // instance between the render and this copy.
        let rendered_left = unsafe { std::slice::from_raw_parts(rendered_left, run) };
        // SAFETY: `rendered_right` names the instance's separate `out_right`,
        // sized and bounded exactly as `out_left` above, and nothing mutates
        // the instance before this copy.
        let rendered_right = unsafe { std::slice::from_raw_parts(rendered_right, run) };
        left.copy_from_slice(rendered_left);
        right.copy_from_slice(rendered_right);
    }

    /// Write one of the reverb's own parameters by name, from the audio thread.
    ///
    /// Every name is forwarded, because this body withholds none — see the
    /// struct doc for why the graph owns no name in this vocabulary.
    ///
    /// Real-time safe. `ProofChamberInstance::set_param` resolves the name by
    /// comparison and its three instance-level arms allocate nothing:
    /// `algorithm` selects one of the engines the constructor already built and
    /// `reset`s it in place, `vintage` stores a mode on a processor that
    /// outlives the selection, and `fdn_damping_version` recomputes the two FDN
    /// tanks' absorptive filters in place. Everything else is recorded into the
    /// instance's fixed-capacity parameter cache — which evicts rather than
    /// grows — and forwarded to the selected engine.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        if name == "mod_depth" && value.is_finite() {
            self.mod_depth = value.clamp(0.0, 1.0);
        } else if name == "algorithm" && value.is_finite() {
            self.algorithm = value.clamp(0.0, 255.0) as u8;
        }
        self.instance.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses the
    /// command ring.
    ///
    /// Every entry lands through [`Self::set_param`], the same door a live write
    /// arrives at: there is no name this thread may run and the audio thread may
    /// not, and none a saved record must be refused, so there is no reason to
    /// reach past that door.
    ///
    /// Ordered through [`precedence_first`] and
    /// [`BuiltinEffectType::patch_precedence`] like every other body's patch,
    /// even though [`DUTCH_OVEN_PATCH_PRECEDENCE`] is empty and the ordering is
    /// the identity: one code path, so a future aliasing pair is answered where
    /// the others are.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::DutchOven.patch_precedence(),
        ) {
            let Some(name) = name.as_str() else {
                continue;
            };
            self.set_param(name, value);
        }
    }

    /// The group delay the instance reports for the engine this body currently
    /// runs.
    ///
    /// Read off the instance rather than tracked here, so the figure the mapper
    /// publishes through [`PluginCore::declared_latency_frames`] and the one the
    /// audio thread re-reads through [`ActiveEffect::refresh_declared_latency`]
    /// are both the instance's own answer — 0 for every engine a wire value
    /// selects, and the convolution head size for the two it does not.
    pub fn latency_samples(&self) -> u32 {
        self.instance.get_latency()
    }
}

#[cfg(test)]
mod tests;
