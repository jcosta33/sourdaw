//! The hosted Proof mastering-chain body.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::timeline::BuiltinParamName;
use daw_dsp::primitives::sanitize::sanitize_block;
use daw_dsp::proof::chain::ProofChain;
use daw_dsp::proof::parameter_registry::NativeAdmission;
use daw_dsp::proof::parameter_registry::{self as proof_parameters};

/// The Proof patch keys that must land before every other entry — none.
///
/// Every other body's law exists because one of its names rewrites another the
/// same record may carry, so a record drawn in the wrong order settles on the
/// wrong device. Proof has no such pair. `ProofChain::set_param`
/// routes on a leading prefix — `eq_`,
/// `dyneq_`, `match_`, `dyn_`, `img_`, `exc_`, `lim_`, `dither_` — and each
/// stage's own arm stores, clamps or redesigns exactly one field of one stage,
/// so no two names in the vocabulary write one slot. The module order is
/// spelled five keys at a time and every one of them writes its own slot of
/// [`ProofBody::order`], never another's. So a record builds the same device
/// whatever order it is drawn in, and [`precedence_first`] with this empty law
/// is the identity over it.
///
/// Kept as a law rather than special-cased at the call site so the record build
/// stays one code path with the other bodies': a Proof name that does come to
/// alias another is answered here, where every other body answers it.
pub(in crate::scheduler::devices) const PROOF_PATCH_PRECEDENCE: &[&str] = &[];

/// The Proof parameter name a persisted patch record must not carry, refused
/// only at the record door in [`ProofBody::load_patch`]. A live
/// [`ProofBody::set_param`] still forwards it: the arm it engages there is a
/// session gesture, not a saved value.
///
/// `ab_bypass` is the mastering panel's A/B compare, which `ProofChain::process`
/// answers by bypassing the entire chain at input (including input gain, all
/// processing stages, dither, and output gain) and returning the raw input
/// delayed by the latency the chain reports at unity gain; a compare pressed
/// while the session rolls natively is a gesture on the carrier that is
/// sounding. A project's device row can still carry
/// `ab_bypass: 1`, because the panel persisted it into the row like any other
/// control. Feeding that value through `load_patch`
/// would engage the compare and map the body dry for the whole session while
/// the panel chip and the web twin read wet. Refusing the name at the door a
/// saved record crosses leaves a natively carried body opening on the runtime
/// default (inactive), exactly like a project that never had the field.
pub(in crate::scheduler::devices) const PROOF_RECORD_REFUSED: &[&str] = &["ab_bypass"];

/// Modules [`ProofChain`] reorders: Eq, Dynamics, Imager, Exciter, Limiter.
///
/// `ProofChain::reorder` takes exactly this many slots and refuses anything
/// that is not a permutation of `0..5`, so the count is the chain's and is
/// mirrored here only to size [`ProofBody::order`] and to bound the slot a
/// `chain_order_{n}` key names.
pub(in crate::scheduler::devices) const PROOF_MODULES: usize = 5;

/// The order `ProofChain::new` builds: EQ, dynamics, imager, exciter, limiter.
pub(in crate::scheduler::devices) const PROOF_DEFAULT_ORDER: [u8; PROOF_MODULES] = [0, 1, 2, 3, 4];

/// The persisted spelling of one module-order slot.
pub(in crate::scheduler::devices) const PROOF_CHAIN_ORDER_PREFIX: &str = "chain_order_";

/// The order slot a `chain_order_{n}` key names, or `None` for any other name.
///
/// Read from the name's own bytes rather than parsed into a number: this runs
/// on the audio thread, where building an owned digit would be an allocation.
/// One byte follows the prefix, and the subtraction wraps rather than panicking
/// on a byte below `b'0'`, so every non-digit lands outside `0..PROOF_MODULES`
/// and reads as "not an order key" — which is also the answer for
/// `chain_order_5` and above, slots the chain has no module for.
pub(in crate::scheduler::devices) fn proof_chain_order_slot(name: &str) -> Option<usize> {
    let rest = name.strip_prefix(PROOF_CHAIN_ORDER_PREFIX)?;
    let [digit] = rest.as_bytes() else {
        return None;
    };
    let slot = digit.wrapping_sub(b'0') as usize;
    (slot < PROOF_MODULES).then_some(slot)
}

/// Proof, the mastering suite, hosted as a built-in effect body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's eight
/// EQ bands, linear-phase FIR workspaces, four-band dynamics and exciter
/// crossovers, look-ahead delay lines and the loudness meters' multi-second ring
/// buffers would set the size of every command the engine sends.
///
/// This hosts [`ProofChain`] rather than `daw_dsp::proof::ProofInstance`, which
/// is the wasm binding: the instance owns raw-pointer input, output and meter
/// buffers so a worklet can write through them, and a host handed the callback's
/// own pair has nothing to do with any of them. It is the same choice
/// [`GrinderBody`] and [`BacteriaBody`] make.
///
/// ## Why this body owns the module order
///
/// Proof is the one built-in whose modules can be reordered, and the two
/// carriers spell that order differently. Project truth persists it as five
/// keys, `chain_order_0` through `chain_order_4`, each holding the module id
/// standing in that slot (`getProofPatchParameterValues`). The web twin does
/// not read those keys at all:
/// `ProofChain::set_param` has no `chain_order_` arm, and the worklet is
/// reordered by a message of its own instead (`bridge.reorderModules`). So a
/// record's order reaches the chain here or
/// nowhere, and this body is what translates the five keys into the one
/// `ProofChain::reorder` call the chain answers.
///
/// The translation is per key, because that is the shape a key arrives in: a
/// patch entry, or a single `SetParam` off the wire. Each write stores its own
/// slot and re-offers the whole array, and `ProofChain::reorder` refuses
/// anything that is not a permutation of `0..5` — so an order arriving one key
/// at a time applies exactly when the five keys form one, and a half-written
/// array is refused rather than partially installed. A live rewrite that passes
/// through a transient valid permutation on its way to the intended one applies
/// that permutation for the blocks until the last key lands: the bounded cost of
/// a per-key write route, and the same cost the persisted record's own
/// key-by-key application takes on the control thread before the body ever
/// crosses the ring.
///
/// A value outside `0..5` is stored as written and refused by the chain's own
/// permutation check, so this body keeps no second range rule that could
/// disagree with the one the chain enforces.
///
/// ## Names the graph owns
///
/// `bypass` is dropped here rather than forwarded (the parameter registry
/// admits it as graph-owned), because the device's bypass is
/// [`GraphCommand::SetBypass`]. `ab_bypass` is not dropped, and reaches the chain
/// like any other control, so the panel's A/B compare is audible on a natively
/// carried strip.
///
/// ## How this body is compensated
///
/// `ProofChain::latency_samples` reports
/// the limiter's look-ahead delay line plus the linear-phase EQ's FIR group
/// delay. The FIR term is 0 in production — `LinearPhaseEq` is built needing a
/// rebuild, `eq_linear_phase` only marks it dirty, and nothing outside its own
/// tests ever designs it, so `is_active` stays false and the stage reports the
/// nothing it delays — which leaves `lim_lookahead` as the one control that
/// moves the figure. So this body is compensated the way an externally hosted
/// plugin is: inside the engine, by the graph, against the figure the instance
/// itself reports.
///
/// - **The mapper publishes the opening figure.** `map_device` reads
///   [`PluginCore::declared_latency_frames`] off the body it just built from the
///   persisted record, and sends a [`GraphCommand::SetEffectLatency`] behind the
///   registration carrying that figure — 0 where the record is bypassed — and no
///   dry line.
/// - **This body ships and holds no dry line.** A dry line is read on the
///   bypassed pass alone (`run_dry_delay`), and that is the pass on which this
///   body declares 0: the pass hands the block on untouched, which is exactly
///   the identity a line aimed at 0 would be. So there is no pass on which a
///   line here could hold anything, and one shipped anyway would be fed on every
///   block the body ran and read on none of them.
/// - **The audio thread keeps it current.** Every write that lands on this body
///   is followed by [`ActiveEffect::refresh_declared_latency`], which re-reads
///   the instance and dirties the compensation pass. `update_graph` recomputes
///   on the next block, so a mid-roll `lim_lookahead` change re-aims every route
///   meeting this strip within one block of the write rather than at the next
///   Stop/Play.
/// - **A bypassed Proof declares nothing**, on the law
///   [`ActiveEffect::refresh_declared_latency`] states for every body the engine
///   reads a figure off: both carriers read a bypassed device as delaying
///   nothing, so a native declaration standing through bypass would flam every
///   web strip beside it by the whole figure.
///
/// The figure cannot reach the compensation ceiling. `lim_lookahead` is clamped
/// to 10 ms (`MAX_LOOKAHEAD_MS`), which is
/// 1920 frames at 192 kHz — the highest rate the product opens a stream at — well
/// under [`MAX_COMPENSATION_FRAMES`], so unlike a Bacteria this body never puts a
/// route on the clamp.
///
/// Meters stay on the web twin. `ProofChain` carries momentary, short-term and
/// integrated loudness, true peak, loudness range and six inline taps, and the
/// mastering panel reads every one of them off the worklet's own instance over a
/// port this body does not have. So this body exposes none of them: a counter no
/// reader can reach would be state carried for nobody, exactly as
/// [`BacteriaBody::process`] drops its scrubbed-sample count.
pub struct ProofBody {
    chain: ProofChain,
    /// The module order the five `chain_order_{n}` keys have written so far, as
    /// `ProofChain::reorder` takes it. Held here rather than read back off the
    /// chain because the chain only ever holds a permutation it accepted, and
    /// the array a partial write is building is not one yet.
    order: [u8; PROOF_MODULES],
    release_ms: [f32; 9],
}

impl ProofBody {
    /// Build the mastering chain on the control thread.
    ///
    /// `ProofChain::new` builds every stage up front — the eight EQ bands'
    /// smoothed coefficient state, the linear-phase FIR and its overlap-add
    /// buffers, the dynamics and exciter crossovers, the limiter's look-ahead
    /// rings sized for the longest look-ahead the control admits, the ditherer,
    /// six meter taps and the loudness meters' multi-second history — and
    /// nothing on the process path grows any of them afterwards. Those are
    /// allocations the audio thread may not perform, which is why the
    /// constructor runs here and the chain is handed across the ring already
    /// built.
    ///
    /// The chain is built against the `f64` rate its filter design works in;
    /// the engine negotiates and carries the rate as `f32`, and one conversion
    /// at the boundary is what keeps both readings of "the rate this device
    /// runs at" the same number.
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self {
            chain: ProofChain::new(f64::from(sample_rate)),
            order: PROOF_DEFAULT_ORDER,
            release_ms: [100.0; 9],
        }
    }

    pub(in crate::scheduler::devices) fn quiet_holdover_frames(&self, sample_rate: f32) -> usize {
        let max_release_ms = self.release_ms.iter().copied().fold(0.0_f32, f32::max);
        let holdover_secs = max_release_ms * 0.001 * 18.0 + 0.25;
        self.latency_samples() as usize + (sample_rate.max(1.0) * holdover_secs).ceil() as usize
    }

    /// Process the block in place.
    ///
    /// Written rather than summed because an effect transforms the signal it was
    /// handed: what it produces stands where its input stood, and summing would
    /// leave the dry programme underneath the mastered one.
    ///
    /// Handed the whole callback in one call: every stage in `ProofChain::process`
    /// walks the slice it is given sample by sample and carries no block-scoped
    /// state across the call, so a callback rendered in one call and the same
    /// callback rendered in runs produce identical samples.
    ///
    /// Both channels are then scrubbed of non-finite samples exactly as
    /// `ProofInstance::process` scrubs its own
    /// output buffers before handing them back. The scrubbed count is dropped
    /// here for the reason given on [`BacteriaBody::process`]: the web path
    /// reports it as device health over a port this body does not have.
    ///
    /// Nothing here allocates: the slices are the callback's own pair, and the
    /// chain's state is all preallocated.
    pub(in crate::scheduler::devices) fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        self.chain.process(left, right);
        sanitize_block(left);
        sanitize_block(right);
    }

    /// Apply only canonical scalar targets or integral order slots. Order slots
    /// stage independently; only a complete permutation changes the chain.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) -> bool {
        let Some(NativeAdmission::Apply { value, .. }) =
            proof_parameters::admit_native(name, value, false)
        else {
            return false;
        };
        if let Some(slot) = proof_chain_order_slot(name) {
            self.order[slot] = value as u8;
            self.chain.reorder(self.order);
            // The slot was admitted even when its tuple is still incomplete.
            // Returning false here would increment unmapped-write diagnostics.
            return true;
        }
        let applied = self.chain.set_param(name, value);
        if applied && value.is_finite() {
            if let Some(slot) = proof_release_slot(name) {
                let max_ms = if slot == 0 { 500.0 } else { 2000.0 };
                self.release_ms[slot] = value.clamp(10.0, max_ms);
            }
        }
        applied
    }

    /// Apply a whole patch, on the control thread, before this body crosses the
    /// command ring.
    ///
    /// A name in [`PROOF_RECORD_REFUSED`] is refused before it reaches
    /// [`Self::set_param`] at all: a record is allowed to carry a value the
    /// live arm would still accept. Every other entry lands through
    /// [`Self::set_param`], the same door a live write arrives at, so the five
    /// `chain_order_{n}` keys a record carries reach the order the same way
    /// one written mid-session does — and a record's `bypass` is dropped there
    /// exactly as a live write of it is. Unlike [`BacteriaBody::load_patch`]
    /// there is no name this thread may run and the audio thread may not, so
    /// there is no reason to reach past that door.
    ///
    /// Ordered through [`precedence_first`] and
    /// [`BuiltinEffectType::patch_precedence`] like every other body's patch,
    /// even though [`PROOF_PATCH_PRECEDENCE`] is empty and the ordering is the
    /// identity: one code path, so a future aliasing pair is answered where the
    /// others are.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Proof.patch_precedence(),
        ) {
            let Some(name) = name.as_str() else {
                continue;
            };
            if PROOF_RECORD_REFUSED.contains(&name) {
                continue;
            }
            self.set_param(name, value);
        }
    }

    /// The group delay the chain reports for the patch this body carries.
    ///
    /// The whole of what this body declares, read twice on two threads: the
    /// mapper reads it through [`PluginCore::declared_latency_frames`] to publish
    /// the opening figure, and the audio thread re-reads it through
    /// [`ActiveEffect::refresh_declared_latency`] after every write. Reading the
    /// chain rather than tracking a figure of its own is what keeps the two
    /// agreeing with the sound: the chain derives it from the very look-ahead
    /// line the limiter delays through.
    pub fn latency_samples(&self) -> u32 {
        self.chain.latency_samples() as u32
    }
}

#[cfg(test)]
mod tests;

fn proof_release_slot(name: &str) -> Option<usize> {
    match name {
        "lim_release" => Some(0),
        "dyn_band0_release" => Some(1),
        "dyn_band1_release" => Some(2),
        "dyn_band2_release" => Some(3),
        "dyn_band3_release" => Some(4),
        "dyneq_band0_release" => Some(5),
        "dyneq_band1_release" => Some(6),
        "dyneq_band2_release" => Some(7),
        "dyneq_band3_release" => Some(8),
        _ => None,
    }
}
