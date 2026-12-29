//! The processing core every registered built-in body inhabits, constructed on the control thread.

use crate::plugin_slot::NativePlugin;
use crate::scheduler::devices::builtin_type::BuiltinEffectType;
use crate::scheduler::devices::effects::bacteria::BacteriaBody;
use crate::scheduler::devices::effects::crust::CrustBody;
use crate::scheduler::devices::effects::dutch_oven::DutchOvenBody;
use crate::scheduler::devices::effects::gluten::GlutenBody;
use crate::scheduler::devices::effects::grinder::GrinderBody;
use crate::scheduler::devices::effects::proof::ProofBody;
use crate::scheduler::devices::effects::stock::StockGainBody;
use crate::scheduler::devices::effects::transient_shaper::TransientShaperBody;
use crate::scheduler::devices::instruments::fermenter::FermenterBody;
use crate::scheduler::devices::instruments::grand_boule::GrandBouleBody;
use crate::scheduler::devices::instruments::levain::LevainBody;
use crate::scheduler::devices::instruments::levain::LEVAIN_MAX_VOICES;
use crate::scheduler::devices::instruments::toaster::ToasterBody;
use crate::scheduler::devices::scoring::ScoringBody;
use crate::stock_bitcrusher::StockBitcrusherBody;
use crate::stock_delay::StockDelayBody;
use crate::stock_eq::StockEqBody;
use crate::stock_filter::StockFilterBody;
use crate::stock_modulation::StockModulationBody;
use crate::stock_modulation::StockModulationKind;
use crate::timeline::BuiltinParamName;
use daw_dsp::bacteria::crossover::LinearCrossoverRevision;
use daw_dsp::knead::engine::KneadEngine;
use daw_dsp::levain::LevainInstance;
use daw_dsp::toaster::transient::TransientShaperError;

/// A processing instance the graph can run: a built-in engine or a hosted
/// native plugin.
///
/// Public only because [`GraphCommand::AddEffect`] and
/// [`GraphCommand::AddDetachedEffect`] carry it across the command ring, so
/// a control-side caller builds one before pushing. The instance is
/// constructed on the control thread against the stream's negotiated sample
/// rate — `KneadEngine::new` alone performs some twenty zero-filled heap
/// allocations — and the audio thread that receives it may neither construct
/// one nor free it (ADR 0020): it installs the instance into the effect
/// table, or hands it back over the retirement channel, and nothing else.
pub enum PluginCore {
    Knead(Box<KneadEngine>),
    Fermenter(Box<FermenterBody>),
    GrandBoule(Box<GrandBouleBody>),
    Gluten(Box<GlutenBody>),
    Crust(Box<CrustBody>),
    Grinder(Box<GrinderBody>),
    Bacteria(Box<BacteriaBody>),
    Proof(Box<ProofBody>),
    DutchOven(Box<DutchOvenBody>),
    Toaster(Box<ToasterBody>),
    Levain(Box<LevainBody>),
    Scoring(Box<ScoringBody>),
    TransientShaper(Box<TransientShaperBody>),
    StockEq(Box<StockEqBody>),
    StockFilter(Box<StockFilterBody>),
    StockGain(StockGainBody),
    StockDelay(Box<StockDelayBody>),
    StockBitcrusher(StockBitcrusherBody),
    StockModulation(StockModulationBody),
    Native(Box<dyn NativePlugin>),
}

impl PluginCore {
    /// Build the built-in instance `plugin_type` names, on the control
    /// thread. This is the constructor side of the
    /// [`BuiltinEffectType`] name mapping: every sender that resolves a wire
    /// name builds its instance here, against the sample rate the stream
    /// actually opened at, so no two producers can construct the same
    /// built-in against different clocks. Fails when the body refuses the
    /// sample rate.
    pub fn builtin(
        plugin_type: BuiltinEffectType,
        sample_rate: f32,
    ) -> Result<Self, TransientShaperError> {
        Ok(match plugin_type {
            BuiltinEffectType::Knead => Self::Knead(Box::new(KneadEngine::new(sample_rate))),
            BuiltinEffectType::Fermenter => Self::fermenter_with_patch(sample_rate, &[]),
            BuiltinEffectType::GrandBoule => Self::grand_boule_with_patch(sample_rate, &[]),
            BuiltinEffectType::Gluten => Self::gluten_with_patch(sample_rate, &[]),
            BuiltinEffectType::Crust => Self::crust_with_patch(sample_rate, &[]),
            BuiltinEffectType::Grinder => Self::grinder_with_patch(sample_rate, &[]),
            BuiltinEffectType::Bacteria => Self::bacteria_with_patch(sample_rate, &[], &[]),
            BuiltinEffectType::Proof => Self::proof_with_patch(sample_rate, &[]),
            BuiltinEffectType::DutchOven => Self::dutch_oven_with_patch(sample_rate, &[]),
            BuiltinEffectType::Toaster => Self::toaster_with_patch(sample_rate, &[]),
            // The one arm this constructor cannot finish building. A sampler
            // sounds the bank loaded into its instance and nothing else, and a
            // bank is a control-thread load this signature carries no source
            // for ([`Self::levain_with_patch`]), so the instance built here
            // holds none and the body renders digital silence
            // (`tests/levain_unloaded_instance_is_silent.rs`, `daw-dsp`).
            //
            // Silence is the honest answer for a producer with no bank to
            // give: a sampler holding no recordings has nothing to sound, and
            // standing a tone in for the missing content is exactly what the
            // instrument's own fallback is disarmed at construction to
            // prevent. So a name-resolved Levain stays silent until a caller
            // with a bank uses the door below, rather than singing a sine.
            BuiltinEffectType::Levain => {
                Self::levain_with_patch(LevainInstance::new(sample_rate, LEVAIN_MAX_VOICES), &[])
            }
            BuiltinEffectType::Scoring => Self::scoring_with_patch(sample_rate, &[]),
            BuiltinEffectType::TransientShaper => {
                Self::transient_shaper_with_patch(sample_rate, &[])?
            }
            BuiltinEffectType::StockEq => Self::stock_eq_with_patch(sample_rate, &[]),
            BuiltinEffectType::StockFilter => Self::stock_filter_with_patch(sample_rate, &[]),
            BuiltinEffectType::StockGain => Self::stock_gain_with_patch(&[]),
            BuiltinEffectType::StockDelay => Self::stock_delay_with_patch(sample_rate, &[]),
            BuiltinEffectType::StockBitcrusher => Self::stock_bitcrusher_with_patch(&[]),
            BuiltinEffectType::StockModulation(kind) => {
                Self::stock_modulation_with_patch(kind, sample_rate, &[])
            }
        })
    }

    /// Build a Fermenter carrying `patch`, on the control thread.
    ///
    /// A patch is dozens of the instrument's own parameters per strip and the
    /// command ring is finite, so the initial patch is written into the
    /// instance before it crosses the ring rather than sent as that many
    /// commands behind the registration.
    pub fn fermenter_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = FermenterBody::new(sample_rate);
        body.load_patch(patch);
        Self::Fermenter(Box::new(body))
    }

    /// Build a Grand Boule carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: a piano's patch is dozens of
    /// the instrument's own parameters per strip and the command ring is
    /// finite. There is no ordering law over the writes — the instrument has
    /// no layer selection routing later writes, so every entry addresses the
    /// one instrument whatever order the record is read in.
    pub fn grand_boule_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = GrandBouleBody::new(sample_rate);
        body.load_patch(patch);
        Self::GrandBoule(Box::new(body))
    }

    /// Build a Gluten carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: a bus compressor's patch is
    /// some forty-five of the compressor's own parameters per strip and the
    /// command ring is finite. The ordering law here is
    /// [`GLUTEN_MACRO_KEYS`]: `style`, `topology`, `amount` and `vca_type`
    /// each rewrite other names the same patch may carry, so
    /// [`GlutenBody::load_patch`] brings them to the front, in that order,
    /// through
    /// [`BuiltinEffectType::patch_precedence`] — the same mechanism
    /// [`FermenterBody::load_patch`] uses for its own routing key.
    pub fn gluten_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = GlutenBody::new(sample_rate);
        body.load_patch(patch);
        Self::Gluten(Box::new(body))
    }

    /// Build a Crust carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: a mastering limiter's patch
    /// is some thirty of the limiter's own parameters per strip and the
    /// command ring is finite. The ordering law here is
    /// [`CRUST_PATCH_PRECEDENCE`], which [`CrustBody::load_patch`] applies
    /// through [`BuiltinEffectType::patch_precedence`] — the same mechanism
    /// [`FermenterBody::load_patch`] uses for its own routing key.
    pub fn crust_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = CrustBody::new(sample_rate);
        body.load_patch(patch);
        Self::Crust(Box::new(body))
    }

    /// Build a Grinder carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: an amp's patch is dozens of
    /// the engine's own parameters per strip and the command ring is finite.
    /// The ordering law here is [`GRINDER_PATCH_PRECEDENCE`], which
    /// [`GrinderBody::load_patch`] applies through
    /// [`BuiltinEffectType::patch_precedence`] — the same mechanism
    /// [`FermenterBody::load_patch`] uses for its own routing key.
    pub fn grinder_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = GrinderBody::new(sample_rate);
        body.load_patch(patch);
        Self::Grinder(Box::new(body))
    }

    /// Build a Bacteria carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: a multi-effect's patch is its
    /// globals plus six bands' worth of the engine's own parameters per strip,
    /// and the command ring is finite. One of those names allocates when it
    /// lands ([`BACTERIA_CONTROL_THREAD_ONLY`]), which is a second reason this
    /// is where the record is applied: this is the only thread allowed to run
    /// it, and [`BacteriaBody::load_patch`] is the only door that does.
    ///
    /// The ordering law here is [`BACTERIA_PATCH_PRECEDENCE`], which is empty
    /// — applied through [`BuiltinEffectType::patch_precedence`] all the same,
    /// so the record build is one code path with the other bodies'.
    ///
    /// `assignments` is the modulation-routing table the patch opens with,
    /// each row a `(source_id, target_param, amount)` triple in the engine's
    /// own numeric grammar. Applied on the control thread the same way the
    /// scalar patch is — cleared then re-added, mirroring
    /// [`GraphCommand::ClearModAssignments`] followed by
    /// [`GraphCommand::AddModAssignment`] — so a body built with rows already
    /// carries them across the ring rather than opening empty and waiting for
    /// a live write to populate it.
    pub fn bacteria_with_patch(
        sample_rate: f32,
        patch: &[(BuiltinParamName, f32)],
        assignments: &[(u8, u16, f32)],
    ) -> Self {
        Self::bacteria_with_patch_and_linear_revision(
            sample_rate,
            patch,
            assignments,
            LinearCrossoverRevision::Legacy,
        )
    }

    pub fn bacteria_with_patch_and_linear_revision(
        sample_rate: f32,
        patch: &[(BuiltinParamName, f32)],
        assignments: &[(u8, u16, f32)],
        revision: LinearCrossoverRevision,
    ) -> Self {
        let mut body = BacteriaBody::with_linear_revision(sample_rate, revision);
        body.load_patch(patch);
        body.clear_mod_assignments();
        for &(source_id, target_param, amount) in assignments {
            body.add_mod_assignment(source_id, target_param, amount);
        }
        Self::Bacteria(Box::new(body))
    }

    /// Build a Proof carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: a mastering chain's patch is
    /// eight EQ bands, four dynamics bands, four exciter bands, the imager, the
    /// limiter, the ditherer and the five keys spelling the module order, and
    /// the command ring is finite.
    ///
    /// The ordering law here is [`PROOF_PATCH_PRECEDENCE`], which is empty —
    /// applied through [`BuiltinEffectType::patch_precedence`] all the same, so
    /// the record build is one code path with the other bodies'.
    pub fn proof_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = ProofBody::new(sample_rate);
        body.load_patch(patch);
        Self::Proof(Box::new(body))
    }

    /// Build a Dutch Oven carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: a reverb's patch is the
    /// engine selection, the vintage stage, six decay-rate EQ bands and some
    /// twenty of the selected engine's own parameters per strip, and the
    /// command ring is finite.
    ///
    /// The ordering law here is [`DUTCH_OVEN_PATCH_PRECEDENCE`], which is empty
    /// — applied through [`BuiltinEffectType::patch_precedence`] all the same,
    /// so the record build is one code path with the other bodies'.
    pub fn dutch_oven_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = DutchOvenBody::new(sample_rate);
        body.load_patch(patch);
        Self::DutchOven(Box::new(body))
    }

    /// Build a Toaster carrying `patch`, on the control thread.
    ///
    /// Written into the instance before it crosses the ring for the same
    /// reason as [`Self::fermenter_with_patch`]: a kit's patch is the
    /// machine's own globals plus some twenty parameters for each of sixteen
    /// pads, and the command ring is finite.
    ///
    /// The ordering law here is [`TOASTER_PATCH_PRECEDENCE`]: a pad's
    /// `engine_type` resets that pad's own engine parameters, so the sixteen
    /// selections are brought to the front through
    /// [`BuiltinEffectType::patch_precedence`] — the same mechanism
    /// [`GlutenBody::load_patch`] uses for its macro keys.
    pub fn toaster_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = ToasterBody::new(sample_rate);
        body.load_patch(patch);
        Self::Toaster(Box::new(body))
    }

    /// Build a Levain carrying `patch` around an instance the caller has
    /// already loaded, on the control thread.
    ///
    /// The one door here that takes an instance rather than a sample rate,
    /// because a sampler is its bank: a Levain holding none renders silence
    /// whatever its patch says, and loading one is `begin_sample_bank`, an
    /// `add_sample` per recording, an `add_zone` per zone, `build_zone_map`
    /// and `commit_sample_bank` (`crates/daw-dsp/src/levain/mod.rs`) — every
    /// one of them an allocation the audio thread may not perform (ADR 0020),
    /// and the last of them a replacement of the zone map, the sample pool and
    /// the mic mixer. So the caller loads on this thread and hands the loaded
    /// instance over, and the body never learns where a bank comes from.
    ///
    /// The patch is written into the instance before it crosses the ring for
    /// the same reason as [`Self::fermenter_with_patch`]: a sampler's patch is
    /// the master gain, the humanization model, the legato thresholds, the
    /// expression and vibrato ranges, the performance-intelligence keys, the
    /// three macro knobs and three names per mic position, and the command
    /// ring is finite.
    ///
    /// The ordering law here is [`LEVAIN_PATCH_PRECEDENCE`], which is empty —
    /// applied through [`BuiltinEffectType::patch_precedence`] all the same, so
    /// the record build is one code path with the other bodies'.
    pub fn levain_with_patch(instance: LevainInstance, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = LevainBody::new(instance);
        body.load_patch(patch);
        Self::Levain(Box::new(body))
    }

    /// Build a Tuner carrying `patch`, on the control thread.
    ///
    /// Built here rather than on the audio thread for the reason
    /// [`ScoringBody::new`] states: the detector's analysis window and its two
    /// autocorrelation buffers are allocations the callback may not perform
    /// (ADR 0020).
    ///
    /// There is no ordering law over the writes — no name in this vocabulary
    /// rewrites another, so every entry the body admits addresses the one
    /// analyser whatever order the record is read in — and the patch is
    /// applied through [`ScoringBody::load_patch`] all the same, so the record
    /// build is one code path with the other bodies'. That door drops the two
    /// [`SCORING_NATIVE_REFUSED`] names, so a record naming the poly tracker
    /// still builds the monophonic analyser this device is.
    pub fn scoring_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = ScoringBody::new(sample_rate);
        body.load_patch(patch);
        Self::Scoring(Box::new(body))
    }

    pub fn transient_shaper_with_patch(
        sample_rate: f32,
        patch: &[(BuiltinParamName, f32)],
    ) -> Result<Self, TransientShaperError> {
        let mut body = TransientShaperBody {
            engine: daw_dsp::toaster::transient::TransientShaperInstance::new(sample_rate)?,
            attack_gain: 1.0,
            sustain_gain: 1.0,
        };
        for (name, value) in patch {
            let Some(name) = name.as_str() else {
                continue;
            };
            body.set_param(name, *value);
        }
        Ok(Self::TransientShaper(Box::new(body)))
    }

    pub fn stock_eq_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = StockEqBody::new(sample_rate);
        for (name, value) in patch {
            if let Some(name) = name.as_str() {
                body.set_param(name, *value);
            }
        }
        Self::StockEq(Box::new(body))
    }

    pub fn stock_filter_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = StockFilterBody::new(sample_rate);
        for (name, value) in patch {
            if let Some(name) = name.as_str() {
                body.set_param(name, *value);
            }
        }
        Self::StockFilter(Box::new(body))
    }

    pub fn stock_gain_with_patch(patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = StockGainBody { amplitude: 1.0 };
        for (name, value) in patch {
            if let Some(name) = name.as_str() {
                body.set_param(name, *value);
            }
        }
        Self::StockGain(body)
    }

    pub fn stock_delay_with_patch(sample_rate: f32, patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = StockDelayBody::new(sample_rate);
        for (name, value) in patch {
            if let Some(name) = name.as_str() {
                body.set_param(name, *value);
            }
        }
        Self::StockDelay(Box::new(body))
    }

    pub fn stock_bitcrusher_with_patch(patch: &[(BuiltinParamName, f32)]) -> Self {
        let mut body = StockBitcrusherBody::new();
        for (name, value) in patch {
            if let Some(name) = name.as_str() {
                body.set_param(name, *value);
            }
        }
        Self::StockBitcrusher(body)
    }

    pub fn stock_modulation_with_patch(
        kind: StockModulationKind,
        sample_rate: f32,
        patch: &[(BuiltinParamName, f32)],
    ) -> Self {
        let mut body = StockModulationBody::new(kind, sample_rate);
        for (name, value) in patch {
            if let Some(name) = name.as_str() {
                body.set_param(name, *value);
            }
        }
        Self::StockModulation(body)
    }
}
