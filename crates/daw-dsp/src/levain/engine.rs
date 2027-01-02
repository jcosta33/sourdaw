//! Top-level levain engine.
//!
//! Manages instrument state, voice pool, expression, articulations,
//! legato, mic mixing, and humanization. The section + voice engine
//! processes MIDI events and renders audio blocks.
//!
//! Every note plays every loaded mic position together: each voice renders
//! one stream per position, and each enabled position's sum runs through its
//! own realism and tone stages before the mic mixer places it in the stereo
//! field.

use std::sync::Arc;

use super::articulation::ArticulationState;
use super::expression::ExpressionState;
use super::fallback::FallbackToneEngine;
use super::humanize::Humanizer;
use super::legato::{LegatoEngine, LegatoTransitionStore};
use super::mic::{MicMixer, MAX_MIC_POSITIONS};
use super::performance::{AutoArticulation, AutoDivisi, EnsembleTiming};
use super::realism::StereoRealism;
use super::release::{DeferredRelease, PedalDeferredRelease, ReleaseTracker};
use super::tone::ToneTilt;
use super::types::*;
use super::voice::{VibratoSettings, VoicePool};
use super::zone::{SamplePool, ZoneMap, ZoneTableStaging};

mod bank_configuration;
mod controls;
mod dynamic_layers;
mod notes;
mod release_triggers;
mod rendering;
mod sample_bank;

#[cfg(test)]
mod tests;

/// Maximum staggered pedal releases in flight at once (matches
/// `PedalDeferredRelease`'s own `MAX_DEFERRED`).
const MAX_STAGGERED_RELEASES: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct PendingStaggeredRelease {
    pub release: DeferredRelease,
    pub remaining_samples: u32,
}

impl PendingStaggeredRelease {
    pub const EMPTY: Self = Self {
        release: DeferredRelease::EMPTY,
        remaining_samples: 0,
    };
}

/// Round-robin candidates one mic position's lookup offers a note-on.
const MAX_ROUND_ROBIN_CANDIDATES: usize = 16;

/// A sample whose storage was reserved whole when it began and whose PCM is
/// still arriving, one bounded chunk per host message. It joins the pool only
/// when `seal_sample` finds every float written.
struct OpenSample {
    id: SampleId,
    data: Vec<f32>,
    frame_count: u32,
    channels: u8,
    sample_rate: f32,
    total_floats: usize,
}

struct PendingSampleBank {
    zone_map: ZoneMap,
    sample_pool: Arc<SamplePool>,
    /// The sample being uploaded in chunks, if any. It lives with the staged
    /// bank so an abort retires it together with the bank.
    open_sample: Option<OpenSample>,
    /// Zone tables arriving in chunks, from their reservation on. They live
    /// with the staged bank so an abort retires the reservation with it, and
    /// once installed this keeps the zone map's previous (empty) tables so a
    /// commit frees nothing.
    zone_tables: Option<ZoneTableStaging>,
    instrument_id: String,
    num_articulations: usize,
    num_mics: usize,
    built: bool,
    /// Legato transition samples staged alongside the zone map so a bank
    /// reload can't have transitions from the new bank pointing at zones (or
    /// sample ids) still belonging to the sounding one. Held as the store the
    /// engine reads, so committing swaps storage instead of pushing into a
    /// fresh `Vec` on the audio thread.
    legato_transitions: LegatoTransitionStore,
}

/// A bank waiting to be freed: what a commit displaced (the previous bank's
/// storage, plus the committed bank's leftover instrument id) or a staged bank
/// an abort discarded. Retiring only moves these into the engine's single
/// retired slot, so it neither allocates nor frees; `release_retired_bank`
/// (or the next `begin_sample_bank`) frees them off the render path.
///
/// The underscored fields are never read: they exist so their storage is
/// freed when the slot empties, not when the commit runs.
struct RetiredBank {
    _zone_map: ZoneMap,
    /// A sample an abort caught mid-upload; the first release step frees it.
    open_sample: Option<OpenSample>,
    /// Zone-table storage an abort caught mid-staging, or what installing
    /// staged tables left behind; freed when the slot empties.
    _zone_tables: Option<ZoneTableStaging>,
    /// `None` once the pool has been taken for release.
    sample_pool: Option<Arc<SamplePool>>,
    /// A uniquely owned pool being drained a bounded number of entries at a time.
    draining: Option<SamplePool>,
    _legato_transitions: LegatoTransitionStore,
    _instrument_id: String,
}

// ---------------------------------------------------------------------------
// LevainEngine
// ---------------------------------------------------------------------------

#[derive(Default)]
struct RenderQuantum {
    remaining: usize,
    prepared: bool,
    cc1_target: f32,
    cc11_value: u8,
    /// State each smoother was advanced from at its last anchor (the quantum
    /// start, or the last interior target change), and the quantum frames
    /// remaining at that anchor. An interior change uses them to continue the
    /// exact elapsed-frame trajectory instead of replaying from the start.
    cc1_anchor: f32,
    cc11_anchor: f32,
    cc1_anchor_remaining: usize,
    cc11_anchor_remaining: usize,
    realism_cc1: f32,
    vibrato: VibratoSettings,
    pending_pedal_releases: bool,
    fallback_active: bool,
}

pub struct LevainEngine {
    /// Voice pool for sample playback.
    voice_pool: VoicePool,
    /// Zone map for O(1) sample lookup.
    zone_map: ZoneMap,
    /// Sample pool (in-memory PCM data).
    sample_pool: Arc<SamplePool>,
    pending_sample_bank: Option<PendingSampleBank>,
    /// The one bank a commit displaced, waiting to be freed off the commit path.
    retired_bank: Option<RetiredBank>,
    /// Member channel a channel-narrowed note-off is currently running for
    /// (audit MD-2). `note_off` has a long body — keyswitches, release
    /// triggers, pedal deferral — so `note_off_on_channel` sets this for the
    /// duration of one call rather than duplicating that body.
    pending_note_off_channel: Option<u8>,
    /// Expression state (CC1/CC11/velocity/vibrato).
    expression: ExpressionState,
    /// Articulation state machine.
    articulation: ArticulationState,
    /// Legato engine.
    legato: LegatoEngine,
    /// Level, pan and on/off per mic position.
    mic_mixer: MicMixer,
    /// Humanizer.
    humanizer: Humanizer,
    /// Release trigger tracker.
    release_tracker: ReleaseTracker,
    /// Deferred releases during sustain pedal hold.
    pedal_deferred: PedalDeferredRelease,
    /// Auto-divisi for ensemble patches.
    auto_divisi: AutoDivisi,
    /// Auto-articulation selection.
    auto_articulation: AutoArticulation,
    /// Ensemble timing simulation.
    ensemble_timing: EnsembleTiming,
    /// Fallback tone generator (used when no samples are loaded).
    fallback: FallbackToneEngine,
    /// Orchestral realism augmentation layer, one stereo pair per mic position
    /// so each position's chain keeps its own filter and noise state.
    realism: [StereoRealism; MAX_MIC_POSITIONS],
    /// Tone macro — a brightness tilt over the whole instrument output, one
    /// section per mic position.
    tone: [ToneTilt; MAX_MIC_POSITIONS],
    /// Attack/Release macro scaling applied over each zone's own ADSR.
    envelope_scaling: EnvelopeScaling,
    /// Modelled-release scaling for the loaded instrument's family, held apart
    /// from `envelope_scaling` so the Release macro and the family model
    /// compose instead of overwriting one another
    /// (`InstrumentFamily::release_scale`).
    family_release_scale: f32,

    /// Audio settings.
    sample_rate: f32,

    /// Master gain.
    master_gain: f32,

    /// Number of configured articulations.
    num_articulations: usize,
    /// Number of mic positions the loaded bank declares.
    num_mics: usize,

    render_quantum: RenderQuantum,

    /// Pedal-release note-offs waiting for their staggered delay to elapse.
    /// Fixed-size so staggering costs no audio-thread allocation.
    pending_staggered_releases: [PendingStaggeredRelease; MAX_STAGGERED_RELEASES],
    pending_staggered_count: usize,

    /// Monotonic counter assigning a unique nonzero identity to each note-on.
    next_note_generation: u64,

    /// Samples rendered since construction — the engine's clock, feeding the
    /// auto-articulation runs detector (`AutoArticulation::record_note_on`).
    elapsed_samples: u64,
}

impl LevainEngine {
    pub fn new(sample_rate: f32, max_voices: usize) -> Self {
        let config = ExpressionConfig::default();

        Self {
            voice_pool: VoicePool::new(max_voices, sample_rate),
            zone_map: ZoneMap::new(),
            sample_pool: Arc::new(SamplePool::new()),
            pending_sample_bank: None,
            retired_bank: None,
            pending_note_off_channel: None,
            expression: ExpressionState::new(sample_rate, &config),
            articulation: ArticulationState::new(),
            legato: LegatoEngine::new(sample_rate),
            mic_mixer: MicMixer::default(),
            humanizer: Humanizer::new(HumanizeConfig::default()),
            release_tracker: ReleaseTracker::new(sample_rate),
            pedal_deferred: PedalDeferredRelease::new(),
            auto_divisi: AutoDivisi::new(16),
            auto_articulation: AutoArticulation::new(),
            ensemble_timing: EnsembleTiming::new(),
            fallback: FallbackToneEngine::new(sample_rate),
            realism: std::array::from_fn(|_| StereoRealism::new(sample_rate)),
            tone: std::array::from_fn(|_| ToneTilt::new(sample_rate)),
            envelope_scaling: EnvelopeScaling::IDENTITY,
            family_release_scale: 1.0,
            sample_rate,
            master_gain: 0.8,
            num_articulations: 1,
            num_mics: 1,
            render_quantum: RenderQuantum::default(),
            pending_staggered_releases: [PendingStaggeredRelease::EMPTY; MAX_STAGGERED_RELEASES],
            pending_staggered_count: 0,
            next_note_generation: 1,
            elapsed_samples: 0,
        }
    }

    pub fn clear_zones(&mut self) {
        self.pending_sample_bank = None;
        self.zone_map.clear();
        self.sample_pool = Arc::new(SamplePool::new());
        for voice in &mut self.voice_pool.voices {
            voice.active = false;
            voice.cancel_pending_attack();
        }
        self.auto_divisi.clear();
        self.fallback.enabled = true;
        for realism in self.realism.iter_mut() {
            realism.reset();
        }
        // Legato transitions reference sample ids from the bank being
        // cleared; carrying them into whatever loads next would let a
        // transition resolve to the wrong (or now-invalid) sample.
        self.legato.transitions = LegatoTransitionStore::new();
        self.pending_staggered_count = 0;
    }

    /// Mic positions the loaded bank declares, bounded by the mixer's size.
    #[inline]
    fn loaded_mics(&self) -> usize {
        self.num_mics.min(MAX_MIC_POSITIONS)
    }

    pub(super) fn allocate_note_generation(&mut self) -> u64 {
        let generation = self.next_note_generation;
        self.next_note_generation = generation.wrapping_add(1).max(1);
        generation
    }
}
