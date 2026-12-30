//! The hosted Bacteria multi-effect body and its control-thread-only names.

use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::patch::precedence_first;
use crate::timeline::BuiltinParamName;
use daw_dsp::bacteria::crossover::LinearCrossoverRevision;
use daw_dsp::bacteria::engine::BacteriaEngine;
use daw_dsp::primitives::sanitize::sanitize_block;

/// The Bacteria patch keys that must land before every other entry — none.
///
/// Every other body's law exists because one of its names rewrites another
/// the same record may carry, so a record drawn in the wrong order settles on
/// the wrong device. Bacteria has no such pair. Its vocabulary is spelled
/// twice over (`bitDepth` and `sampleRateReduce` each reach the distortion
/// waveshaper in `distortion.rs` *and* the lo-fi codec in `lofi.rs`, because
/// the engine broadcasts an unprefixed name to every sub-processor), but those
/// are two stages reading one written value rather than two names writing one
/// stage: both landings are wanted, and neither is undone by the other. Every
/// remaining arm — global, per band, or per step — stores, clamps or rebuilds
/// exactly one field of one stage. So a record builds the same device whatever
/// order it is drawn in, and [`precedence_first`] with this empty law is the
/// identity over it.
///
/// Kept as a law rather than special-cased at the call site so the record
/// build stays one code path with the other bodies': a Bacteria name that does
/// come to alias another is answered here, where every other body answers it.
pub(in crate::scheduler::devices) const BACTERIA_PATCH_PRECEDENCE: &[&str] = &[];

/// The Bacteria parameter names whose `set_param` arms allocate, and which
/// [`BacteriaBody::set_param`] therefore refuses on the audio thread.
///
/// `phaserStages` calls `resize_with` on both all-pass chains for a count the
/// parameter admits up to 12 where the constructor built 6, so any count above
/// 6 reallocates (`crates/daw-dsp/src/bacteria/chorus.rs`). Every other arm in
/// the engine's vocabulary is a scalar store, a clamp, a coefficient
/// recompute, or an allocation-free rebuild over storage the constructor
/// already sized — `convolutionIr` among them: the convolver synthesizes every
/// built-in body when it is built and a write only chooses which one it reads
/// (`crates/daw-dsp/src/bacteria/convolution.rs`), so the body a musician picks
/// lands on the audio thread like any other control.
///
/// The name reaches the engine two ways — bare, because an unmatched name is
/// broadcast to all six bands, and as `band{digit}_…` for one band — so the
/// refusal compares [`bare_bacteria_param_name`] rather than the name as
/// written.
///
/// The refusal is the body's own boundary and not the wire's: no producer
/// emits this name today, but `set-device-parameters` admits any name of the
/// right shape, so the door a command actually arrives at is the only place
/// that can hold the line. The control thread is where it is allowed to land,
/// and [`BacteriaBody::load_patch`] applies it there like any other name.
///
/// A live single-key write of it takes two different routes, neither of which
/// is "held on the Web Audio fallback" as a whole. An automation write is kept
/// off the native door entirely: `addressesParameter`
/// (`src/modules/AudioEngine/useCases/livePlayback/nativeBuiltinBodies.ts`)
/// refuses the name, and `readLiveAutomationWrites.ts` gates on that answer
/// before it ever builds a native `SetParam`. A panel write is not gated the
/// same way — `updateDeviceParam.ts` sends every live write natively through
/// `nativeBuiltinWriteTarget` without consulting `addressesParameter` at all
/// — so it does reach this door, and [`BacteriaBody::set_param`] is what
/// drops it there. Either route leaves the parameter holding whatever value
/// the record's own patch gave it.
pub(in crate::scheduler::devices) const BACTERIA_CONTROL_THREAD_ONLY: &[&str] = &["phaserStages"];
/// `name` with an optional `band{digit}` prefix stripped: the bare name the
/// engine resolves once it has picked a band.
///
/// The same reading `BacteriaEngine::apply_param`
/// (`crates/daw-dsp/src/bacteria/engine.rs`) performs: four bytes of `band`,
/// one decimal digit, then one byte the engine skips without reading —
/// historically the underscore, but nothing in `apply_param` checks that it
/// is. This helper exists only to decide whether
/// [`BACTERIA_CONTROL_THREAD_ONLY`] would refuse the name the engine is
/// about to route, so it has to agree with the engine's reading exactly
/// rather than a stricter one of its own: a version that required the
/// underscore would read `band00phaserStages` and `band0XphaserStages` as
/// unmatched bare names and let both through, while `apply_param` reads
/// both as band 0's `phaserStages` all the same — digit `0`, skipped byte
/// `0` or `X`. Not checking the sixth byte is therefore
/// not a gap this helper introduces; it is the engine's own gap, and the
/// only way to close this door on it is to stop pretending the byte is
/// checked.
///
/// Borrowed rather than built: the comparison this feeds runs on the audio
/// thread, where an owned name would be an allocation.
pub(in crate::scheduler::devices) fn bare_bacteria_param_name(name: &str) -> &str {
    let Some(rest) = name.strip_prefix("band") else {
        return name;
    };
    match rest.as_bytes().first() {
        Some(digit) if digit.is_ascii_digit() && rest.len() > 1 => &rest[2..],
        _ => name,
    }
}
/// Bacteria, the multi-band creative multi-effect, hosted as a built-in
/// effect body.
///
/// Boxed inside [`PluginCore`] for the reason given on [`FermenterBody`]: a
/// `GraphCommand` moves through a fixed-size ring, and inline this body's six
/// band chains — each with its own oversampler, waveshaper, filters, granular
/// ring, STFT workspaces, Hilbert network, codec frames and convolver — would
/// set the size of every command the engine sends.
///
/// This hosts [`BacteriaEngine`] rather than
/// `daw_dsp::bacteria::BacteriaInstance`, which is the wasm binding: the
/// instance owns raw-pointer input, output and meter buffers so a worklet can
/// write through them, and a host handed the callback's own pair has nothing
/// to do with any of them. It is the same choice [`GrinderBody`] makes.
///
/// ## How this body is compensated
///
/// Bacteria is the first built-in whose engine reports a real,
/// parameter-dependent figure: `BacteriaEngine::latency_samples`
/// (`crates/daw-dsp/src/bacteria/engine.rs`) answers the oversampler's
/// 6.5/9.75/11.375 base samples at 2x/4x/8x, Smudge's 2048-sample overlap-add
/// window divided by the running factor, the lo-fi codec's 256-sample frame
/// once `codecArtifact` passes 0.01, and the spectral stage's 2048-sample
/// window while `spectralEnabled` — summed across bands under `Serial` and
/// maxed under `Parallel`/`MidSide`. So this body is compensated the way an
/// externally hosted plugin is: inside the engine, by the graph, against the
/// figure the instance itself reports.
///
/// - **The mapper publishes the opening figure.** `map_device`
///   (`crates/sourdaw-native/src/commands/graph.rs`) reads
///   [`PluginCore::declared_latency_frames`] off the body it just built from
///   the persisted record, and sends a [`GraphCommand::SetEffectLatency`]
///   behind the registration carrying that figure — 0 where the record is
///   bypassed — and no dry line.
/// - **This body ships and holds no dry line.** A dry line is read on the
///   bypassed pass alone (`run_dry_delay`), and that is the pass on which this
///   body declares 0: the pass hands the block on untouched, which is exactly
///   the identity a line aimed at 0 would be. So there is no pass on which a
///   line here could hold anything, and one shipped anyway would be fed on
///   every block the body ran and read on none of them.
/// - **The audio thread keeps it current.** Every write that lands on this
///   body — the `SetParam` drain arm and the automation queue's `Builtin`
///   apply — is followed by [`ActiveEffect::refresh_declared_latency`], which
///   re-reads the engine and dirties the compensation pass. `update_graph`
///   recomputes on the next block, so a mid-roll `oversampling`,
///   `distortionMode`, `codecArtifact`, `spectralEnabled` or `globalRouting`
///   change re-aims every route meeting this strip within one block of the
///   write rather than at the next Stop/Play.
///
/// A bypassed Bacteria declares nothing, which is where this body parts from a
/// hosted plugin: a plugin keeps its latency through bypass so an A/B never
/// moves the mix, and this one does not. Both carriers have to agree about the
/// same device, and both read a bypassed one as delaying nothing — the
/// renderer's own reading drops a bypassed device on every carrier
/// (`getTrackLatency.ts`), and the web body is a true bypass that hands the
/// block on without the engine or a delay
/// (`BacteriaEngine::process_block`, `crates/daw-dsp/src/bacteria/engine.rs`).
/// Declaring the figure anyway would hold a natively carried strip back by a
/// window nothing in it is waiting for, and flam every web strip beside it by
/// exactly that. So [`ActiveEffect::refresh_declared_latency`] reads the bypass
/// with the parameters and [`GraphCommand::SetBypass`] re-aims the pass. The
/// cost is a one-block re-aim of the native mix on an A/B, which is the same
/// re-aim the web schedule already takes when the same device is bypassed
/// there.
///
/// The figure can outrun the compensation ceiling, and this is the first
/// built-in for which that is reachable. `BacteriaEngine::latency_samples`
/// sums its per-band figures under `Serial`, so six bands each running the
/// spectral stage's 2048-sample window, Smudge's 2048-sample window at 1x and
/// the codec's 256-sample frame report 26112 frames — past
/// [`MAX_COMPENSATION_FRAMES`]'s 16384. Every sibling route then clamps at the
/// ceiling, and the clamp is counted through the `pdc_clamped_routes`
/// diagnostic rather than silently obeyed or silently dropped, which is the
/// convention that constant's own documentation states.
/// The `externalLatencyRegistry` path this replaces had no ceiling at all: it
/// asked Web Audio for whatever delay was reported, so a patch this deep is
/// newly a clamped alignment rather than an exact one.
///
/// Both hosts run the same `BacteriaEngine` over the same key stream, so the
/// figure the audio thread reads is the figure the sound has:
/// `updateDeviceParam` sends every write to both, and the only name one host
/// admits and the other does not — [`BACTERIA_CONTROL_THREAD_ONLY`] — moves no
/// latency at all, since the phaser is an all-pass network with no group delay
/// term in the report.
///
/// The TypeScript side is what stops this being counted twice. A carried
/// strip's Web Audio chain is gated shut rather than torn down
/// (`startNativeLiveGraphSession.ts`), so its `BacteriaNode` goes on posting
/// `latency-changed` and `wasmDeviceRegistry.ts` goes on filling
/// `externalLatencyRegistry` for the same device id. `getCompensationDelay`
/// (`useCases/latencyCompensation/compensation/`) therefore takes the set of
/// engine-hosted strips and skips a device whose type is
/// `latencyCompensatedByEngine` on one of them — the same exclusion
/// `getDeviceLatencyMs` already makes for `external-plugin` — and then
/// subtracts the deepest such figure once from every native strip's delay,
/// because `Timeline::compensate` has already brought the whole native mix to
/// that depth on its own. The web fallback
/// keeps the worklet's figure: a strip Web Audio is still carrying is not in
/// that set, and the delay it reports is a delay Web Audio really has.
pub struct BacteriaBody {
    engine: BacteriaEngine,
}

impl BacteriaBody {
    /// Build the multi-effect on the control thread.
    ///
    /// `BacteriaEngine::new` builds all six band chains up front — the
    /// granular delay rings, the STFT and Smudge analysis workspaces, the
    /// codec frames, the crossover's full point topology, the per-band and dry
    /// alignment rings, and the modulation and macro tables at their
    /// capacities — and nothing on the process path grows any of them
    /// afterwards. Those are allocations the audio thread may not perform
    /// (ADR 0020), which is why the constructor runs here and the engine is
    /// handed across the ring already built.
    #[cfg(test)]
    pub(in crate::scheduler::devices) fn new(sample_rate: f32) -> Self {
        Self::with_linear_revision(sample_rate, LinearCrossoverRevision::Legacy)
    }

    pub(in crate::scheduler::devices) fn with_linear_revision(
        sample_rate: f32,
        revision: LinearCrossoverRevision,
    ) -> Self {
        Self {
            engine: BacteriaEngine::with_linear_revision(sample_rate, revision),
        }
    }

    /// Process the block in place.
    ///
    /// Written rather than summed because an effect transforms the signal it
    /// was handed: what it produces stands where its input stood, and summing
    /// would leave the dry programme underneath the processed one.
    ///
    /// Handed the whole callback in one call, unlike [`GrinderBody::process`]
    /// and the instrument bodies, which split into the worklet's 128-frame
    /// quantum. `BacteriaEngine::process_block` is a per-sample loop carrying
    /// no block-scoped state — its one per-block statement is
    /// `publish_band_levels`, a copy of each band's current meter — so a
    /// callback rendered in one call and the same callback rendered in runs
    /// produce identical samples, and a run length here would be a constant
    /// nothing reads. That equivalence is pinned by
    /// `a_bacteria_body_renders_the_same_whatever_the_callback_length` rather
    /// than asserted, because it is what licenses the single call.
    ///
    /// Both channels are then scrubbed of non-finite samples exactly as
    /// `BacteriaInstance::process` (`crates/daw-dsp/src/bacteria/mod.rs`)
    /// scrubs its own output buffers before handing them back. The scrubbed
    /// count is dropped here: the web path reports it as device health over a
    /// port this body does not have, and a counter no reader can reach would
    /// be state carried for nobody.
    ///
    /// Nothing here allocates: the slices are the callback's own pair, and the
    /// engine's state is all preallocated.
    pub(in crate::scheduler::devices) fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        self.engine.process_block(left, right);
        sanitize_block(left);
        sanitize_block(right);
    }

    /// Write one of the multi-effect's own parameters by name, from the audio
    /// thread.
    ///
    /// Real-time safe, and this is the door that makes it so. The name arrives
    /// inline in the command ([`BuiltinParamName`]) and the engine resolves it
    /// by comparison, but one of its arms allocates when it lands, so a name
    /// in [`BACTERIA_CONTROL_THREAD_ONLY`] is dropped here rather than
    /// forwarded — with or without a `band{digit}_` prefix. Dropping it is the
    /// conservative half of the trade: the parameter keeps the value the patch
    /// gave it, where forwarding would abort the callback under the allocation
    /// guard and, in the field, allocate on the audio thread.
    ///
    /// Everything else is forwarded unchanged, including the engine's own
    /// `bypass` name; the device's bypass is the graph's own
    /// [`GraphCommand::SetBypass`], as it is for every other body. The
    /// engine's `set_param` re-derives the band alignment and clears the
    /// inactive bands' meters after every write, both allocation-free passes
    /// over at most six bands.
    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) {
        if BACTERIA_CONTROL_THREAD_ONLY.contains(&bare_bacteria_param_name(name)) {
            return;
        }
        self.engine.set_param(name, value);
    }

    /// Apply a whole patch, on the control thread, before this body crosses
    /// the command ring.
    ///
    /// Every entry lands, including the [`BACTERIA_CONTROL_THREAD_ONLY`] name
    /// [`Self::set_param`] refuses: this is the thread its allocating arm is
    /// allowed to run on, so the engine is written directly rather than
    /// through that door. A persisted record naming a phaser stage count
    /// therefore builds the device it names.
    ///
    /// Ordered through [`precedence_first`] and
    /// [`BuiltinEffectType::patch_precedence`] like every other body's patch,
    /// even though [`BACTERIA_PATCH_PRECEDENCE`] is empty and the ordering is
    /// the identity: one code path, so a future aliasing pair is answered
    /// where the others are.
    pub(in crate::scheduler::devices) fn load_patch(&mut self, patch: &[(BuiltinParamName, f32)]) {
        for (name, value) in precedence_first(
            patch,
            BuiltinParamName::as_str,
            BuiltinEffectType::Bacteria.patch_precedence(),
        ) {
            let Some(name) = name.as_str() else {
                continue;
            };
            self.engine.set_param(name, value);
        }
    }

    /// The group delay the engine reports for the patch this body carries.
    ///
    /// The whole of what this body declares, read twice on two threads: the
    /// mapper reads it through [`PluginCore::declared_latency_frames`] to
    /// publish the opening figure, and the audio thread re-reads it through
    /// [`ActiveEffect::refresh_declared_latency`] after every write. Reading
    /// the engine rather than tracking a figure of its own is what keeps the
    /// two agreeing with the sound: the engine derives it from the same
    /// alignment pass that pads the bands.
    pub fn latency_samples(&self) -> u32 {
        self.engine.latency_samples()
    }

    /// Drop the whole modulation-assignment table, on either thread.
    ///
    /// Forwards to [`BacteriaEngine::clear_mod_assignments`] verbatim: that
    /// method only clears a `Vec` already sized to its ceiling and rebuilds
    /// the bounded `modulated_targets` scratch from the (now empty) table, so
    /// nothing here allocates or locks.
    pub(in crate::scheduler::devices) fn clear_mod_assignments(&mut self) {
        self.engine.clear_mod_assignments();
    }

    /// Add one row to the modulation-assignment table, on either thread.
    ///
    /// Forwards to [`BacteriaEngine::add_mod_assignment`] verbatim, which is
    /// itself the allocation-free refusal door: a source or target id outside
    /// the engine's tables, or a row past its 64-row ceiling, is silently
    /// dropped there rather than here, so a caller oversending a table still
    /// lands as many rows as the engine holds room for.
    pub(in crate::scheduler::devices) fn add_mod_assignment(
        &mut self,
        source_id: u8,
        target_param: u16,
        amount: f32,
    ) {
        self.engine
            .add_mod_assignment(source_id, target_param, amount);
    }
}

#[cfg(test)]
mod tests;
