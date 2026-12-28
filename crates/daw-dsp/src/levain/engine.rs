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

use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::{Arc, Weak};

use super::articulation::ArticulationState;
use super::expression::ExpressionState;
use super::fallback::FallbackToneEngine;
use super::humanize::Humanizer;
use super::legato::{LegatoEngine, LegatoResult, LegatoTransitionStore};
use super::mic::{MicMixer, MAX_MIC_POSITIONS};
use super::performance::{AutoArticulation, AutoDivisi, EnsembleTiming};
use super::realism::RealismEngine;
use super::release::{PedalDeferredRelease, ReleaseTracker};
use super::tone::ToneTilt;
use super::types::*;
use super::voice::{NoteOnEvent, NoteZones, VibratoSettings, VoicePool};
use super::zone::{SamplePool, ZoneMap, ZoneMapBuildError, ZoneTableStaging};
use super::LEVAIN_SAMPLE_CHUNK_FLOATS;
use crate::params::{ATTACK, MASTER_GAIN, RELEASE, TONE};

thread_local! {
    static SHARED_SAMPLE_BANKS: RefCell<HashMap<String, Weak<SamplePool>>> =
        RefCell::new(HashMap::new());
}

/// Maximum staggered pedal releases in flight at once (matches
/// `PedalDeferredRelease`'s own `MAX_DEFERRED`).
const MAX_STAGGERED_RELEASES: usize = 128;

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

impl OpenSample {
    fn remaining(&self) -> usize {
        self.total_floats - self.data.len()
    }

    /// Floats the host may write next: what is left, capped at one chunk.
    fn window(&self) -> usize {
        self.remaining().min(LEVAIN_SAMPLE_CHUNK_FLOATS)
    }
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

impl PendingSampleBank {
    fn new(instrument_id: &str) -> Self {
        Self {
            zone_map: ZoneMap::new(),
            sample_pool: Arc::new(SamplePool::new()),
            open_sample: None,
            zone_tables: None,
            instrument_id: instrument_id.to_owned(),
            num_articulations: 0,
            num_mics: 0,
            built: false,
            legato_transitions: LegatoTransitionStore::new(),
        }
    }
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

impl RetiredBank {
    /// Take the sounding bank's storage, whole, leaving the caller's empty
    /// replacements in place. Frees nothing.
    fn from_live(
        zone_map: ZoneMap,
        sample_pool: Arc<SamplePool>,
        legato_transitions: LegatoTransitionStore,
    ) -> Self {
        Self {
            _zone_map: zone_map,
            open_sample: None,
            _zone_tables: None,
            sample_pool: Some(sample_pool),
            draining: None,
            _legato_transitions: legato_transitions,
            _instrument_id: String::new(),
        }
    }

    /// Take a staged bank's storage, whole, without allocating or freeing.
    fn from_pending(pending: PendingSampleBank) -> Self {
        Self {
            _zone_map: pending.zone_map,
            open_sample: pending.open_sample,
            _zone_tables: pending.zone_tables,
            sample_pool: Some(pending.sample_pool),
            draining: None,
            _legato_transitions: pending.legato_transitions,
            _instrument_id: pending.instrument_id,
        }
    }

    /// Free up to `max_entries` PCM entries. Returns true once nothing PCM-sized remains.
    ///
    /// A pool a sibling instance still holds is only released by decrementing
    /// its count: the PCM stays alive for the sibling. A uniquely owned pool is
    /// unwrapped first (a registry `Weak` does not block that, and once
    /// unwrapped it can no longer be attached), then drained in steps.
    fn release_step(&mut self, max_entries: usize) -> bool {
        let mut remaining = max_entries.max(1);
        if let Some(open) = self.open_sample.take() {
            drop(open);
            remaining -= 1;
        }
        if let Some(shared) = self.sample_pool.take() {
            match Arc::try_unwrap(shared) {
                Ok(pool) => self.draining = Some(pool),
                Err(still_shared) => drop(still_shared),
            }
        }
        match self.draining.as_mut() {
            // release_entries normalizes zero to one, so an exhausted budget
            // only observes the pool; it must not ask it to release anything.
            Some(pool) if remaining == 0 => pool.is_empty(),
            Some(pool) => pool.release_entries(remaining) == 0,
            None => true,
        }
    }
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
    /// Orchestral realism augmentation layer, one per mic position so each
    /// position's chain keeps its own filter and noise state.
    realism: [RealismEngine; MAX_MIC_POSITIONS],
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

    /// Pedal-release note-offs waiting for their staggered delay to elapse:
    /// (note, cc1_at_noteoff, articulation, velocity, remaining_samples).
    /// Fixed-size so staggering costs no audio-thread allocation.
    pending_staggered_releases: [(u8, f32, ArticulationId, u8, u32); MAX_STAGGERED_RELEASES],
    pending_staggered_count: usize,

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
            realism: std::array::from_fn(|_| RealismEngine::new(sample_rate)),
            tone: std::array::from_fn(|_| ToneTilt::new(sample_rate)),
            envelope_scaling: EnvelopeScaling::IDENTITY,
            family_release_scale: 1.0,
            sample_rate,
            master_gain: 0.8,
            num_articulations: 1,
            num_mics: 1,
            render_quantum: RenderQuantum::default(),
            pending_staggered_releases: [(0, 0.0, 0, 0, 0); MAX_STAGGERED_RELEASES],
            pending_staggered_count: 0,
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

    // -----------------------------------------------------------------------
    // Sample loading (call from main thread before audio starts)
    // -----------------------------------------------------------------------

    /// Add a sample to the uniquely-owned loading bank. Returns `None` once
    /// the bank is shared or its identifiers/byte count exceed the ABI, and
    /// while a chunked upload is open: that sample already holds the next id,
    /// so adding another would take it and leave the upload unsealable.
    pub fn add_sample(
        &mut self,
        data: Vec<f32>,
        frame_count: u32,
        channels: u8,
        sample_rate: f32,
    ) -> Option<SampleId> {
        let sample_pool = match self.pending_sample_bank.as_mut() {
            Some(pending) if pending.open_sample.is_some() => return None,
            Some(pending) => &mut pending.sample_pool,
            None => &mut self.sample_pool,
        };
        Arc::get_mut(sample_pool)?.add(data, frame_count, channels, sample_rate)
    }

    /// Start uploading a sample into the staged bank, reserving storage for all
    /// of its PCM now. Returns the id it will have once sealed.
    ///
    /// The reservation is the only allocation an upload makes (plus the pool's
    /// entry table growing by one slot, amortised): the chunks that follow copy
    /// into it and allocate nothing, so no single host message copies more than
    /// `LEVAIN_SAMPLE_CHUNK_FLOATS` floats. Refuses, with nothing reserved,
    /// when no bank is staged, a sample is already open, the bank's pool is
    /// shared, the id or byte count exceeds the ABI, `channels` is zero, or the
    /// storage cannot be had.
    pub fn begin_sample(
        &mut self,
        frame_count: u32,
        channels: u8,
        sample_rate: f32,
    ) -> Option<SampleId> {
        let pending = self.pending_sample_bank.as_mut()?;
        if pending.open_sample.is_some() || channels == 0 {
            return None;
        }
        let total_floats = usize::try_from(frame_count)
            .ok()?
            .checked_mul(usize::from(channels))?;
        let id = Arc::get_mut(&mut pending.sample_pool)?.admit(total_floats)?;
        let mut data = Vec::new();
        data.try_reserve_exact(total_floats).ok()?;
        pending.open_sample = Some(OpenSample {
            id,
            data,
            frame_count,
            channels,
            sample_rate,
            total_floats,
        });
        Some(id)
    }

    /// Where the host writes the next chunk of the open sample, and how many
    /// floats it may write there: what is left, at most one chunk. `None` when
    /// `sample_id` is not the open sample. The pointer is valid until the next
    /// call that touches the staged bank; nothing is written until the host
    /// writes it and calls `commit_sample_frames`.
    pub fn sample_write_window(&mut self, sample_id: SampleId) -> Option<(*mut f32, usize)> {
        let open = self.open_sample_mut(sample_id)?;
        let window = open.window();
        Some((open.data.spare_capacity_mut().as_mut_ptr().cast(), window))
    }

    /// Count `float_count` floats the host wrote at `sample_write_window`'s
    /// pointer as part of the open sample. Refuses (false), changing nothing,
    /// when `sample_id` is not the open sample or `float_count` exceeds the
    /// window.
    ///
    /// # Safety
    ///
    /// The caller must have initialised `float_count` floats starting at the
    /// pointer `sample_write_window` returned for this sample, and written
    /// nothing since the bank was last touched.
    pub unsafe fn commit_sample_frames(&mut self, sample_id: SampleId, float_count: usize) -> bool {
        let Some(open) = self.open_sample_mut(sample_id) else {
            return false;
        };
        if float_count > open.window() {
            return false;
        }
        // SAFETY: `float_count` fits the spare capacity (the window is at most
        // `total_floats - len`, and `try_reserve_exact` reserved at least
        // `total_floats`), and the caller promises it initialised those floats.
        // Every bit pattern is a valid `f32`.
        unsafe { open.data.set_len(open.data.len() + float_count) };
        true
    }

    /// Publish the open sample into the staged bank's pool once every float is
    /// written. Allocates and frees nothing: the table slot was reserved at
    /// `begin_sample`. Refuses (false) for another id, a short sample, or a
    /// pool that became shared; the sample then stays open.
    pub fn seal_sample(&mut self, sample_id: SampleId) -> bool {
        let Some(pending) = self.pending_sample_bank.as_mut() else {
            return false;
        };
        let Some(open) = pending.open_sample.as_ref() else {
            return false;
        };
        if open.id != sample_id || open.data.len() != open.total_floats {
            return false;
        }
        let Some(pool) = Arc::get_mut(&mut pending.sample_pool) else {
            return false;
        };
        // The id the pool would assign must still be the one begun; checked
        // before the sample is taken, so a refusal leaves it open untouched.
        if SampleId::try_from(pool.len()) != Ok(sample_id) {
            return false;
        }
        let Some(open) = pending.open_sample.take() else {
            return false;
        };
        pool.add(open.data, open.frame_count, open.channels, open.sample_rate) == Some(sample_id)
    }

    fn open_sample_mut(&mut self, sample_id: SampleId) -> Option<&mut OpenSample> {
        self.pending_sample_bank
            .as_mut()?
            .open_sample
            .as_mut()
            .filter(|open| open.id == sample_id)
    }

    /// Start staging a replacement bank. Frees any bank a previous commit
    /// retired, so the retired slot is empty again by the time this bank commits.
    pub fn begin_sample_bank(&mut self, instrument_id: &str) {
        self.retired_bank = None;
        self.pending_sample_bank = Some(PendingSampleBank::new(instrument_id));
    }

    /// Discard the staged bank without changing the sounding one. Runs on the
    /// audio thread in the worklet, so it neither allocates nor frees: the
    /// staged bank moves into the retired slot, whole, for
    /// `release_retired_bank` to free. A sample caught mid-upload goes with it
    /// (its first release step frees it). Returns true when it retired a bank.
    ///
    /// `begin_sample_bank` empties the slot and a commit consumes the staged
    /// bank, so the slot is empty here unless a host skipped its release. Then
    /// the older bank is freed in this call, as `begin_sample_bank` would.
    pub fn abort_sample_bank(&mut self) -> bool {
        let Some(pending) = self.pending_sample_bank.take() else {
            return false;
        };
        self.retired_bank = None;
        self.retired_bank = Some(RetiredBank::from_pending(pending));
        true
    }

    /// Attach immutable PCM already published by another instance in this
    /// rendering thread. Zones, voices, parameters, and realism stay local.
    /// Refuses once the staged bank holds PCM of its own, so attaching can
    /// never drop staged samples in one call.
    pub fn attach_sample_bank(&mut self, bank_key: &str) -> bool {
        let shared = SHARED_SAMPLE_BANKS.with(|banks| {
            let mut banks = banks.borrow_mut();
            banks.retain(|_, bank| bank.strong_count() > 0);
            let shared = banks.get(bank_key).and_then(Weak::upgrade);
            shared
        });
        let Some(shared) = shared else {
            return false;
        };
        let Some(pending) = self.pending_sample_bank.as_mut() else {
            return false;
        };
        if !pending.sample_pool.is_empty() || pending.open_sample.is_some() {
            return false;
        }
        pending.sample_pool = shared;
        true
    }

    /// Publish this instance's complete immutable PCM pool under `bank_key`.
    /// The registry stores a weak reference so it never owns bank lifetime.
    pub fn publish_sample_bank(&self, bank_key: &str) -> bool {
        let sample_pool = self
            .pending_sample_bank
            .as_ref()
            .map_or(&self.sample_pool, |pending| &pending.sample_pool);
        if bank_key.is_empty() || sample_pool.is_empty() {
            return false;
        }
        SHARED_SAMPLE_BANKS.with(|banks| {
            let mut banks = banks.borrow_mut();
            banks.retain(|_, bank| bank.strong_count() > 0);
            if let Some(existing) = banks.get(bank_key).and_then(Weak::upgrade) {
                return Arc::ptr_eq(&existing, sample_pool);
            }
            banks.insert(bank_key.to_owned(), Arc::downgrade(sample_pool));
            true
        })
    }

    /// Activate the staged bank. Runs on the audio thread in the worklet, so it
    /// neither allocates nor frees: every piece of storage is swapped with the
    /// staged bank's, and the displaced bank moves into the single retired slot
    /// for `release_retired_bank` (or the next `begin_sample_bank`) to free.
    /// Refuses, leaving the bank staged, while the slot is still occupied.
    pub fn commit_sample_bank(&mut self) -> bool {
        if self.retired_bank.is_some() {
            return false;
        }
        let Some(mut pending) = self.pending_sample_bank.take() else {
            return false;
        };
        if !pending.built || pending.sample_pool.is_empty() || pending.open_sample.is_some() {
            self.pending_sample_bank = Some(pending);
            return false;
        }

        for voice in &mut self.voice_pool.voices {
            voice.active = false;
            voice.cancel_pending_attack();
        }
        self.auto_divisi.clear();
        std::mem::swap(&mut self.zone_map, &mut pending.zone_map);
        std::mem::swap(&mut self.sample_pool, &mut pending.sample_pool);
        std::mem::swap(
            &mut self.legato.transitions,
            &mut pending.legato_transitions,
        );
        self.num_articulations = pending.num_articulations;
        // Mic position settings are left alone: hosts send them before the
        // bank loads, and a bank swap is not a mixer reset.
        self.num_mics = pending.num_mics;
        self.apply_instrument(&pending.instrument_id);
        for (realism, tone) in self.realism.iter_mut().zip(self.tone.iter_mut()) {
            realism.reset();
            tone.reset();
        }
        self.fallback.enabled = false;
        self.retired_bank = Some(RetiredBank::from_pending(pending));
        true
    }

    /// Move the sounding bank into the retired slot so `release_retired_bank`
    /// can free it in bounded steps before the engine itself is dropped.
    /// Only for an engine that will never render again: the voices are
    /// silenced and the engine is left with an empty bank. Frees nothing and
    /// allocates only the empty replacement pool's `Arc`, whatever the bank's
    /// size. Refuses (false) while the slot is occupied, so no bank is dropped
    /// here, or when the sounding pool holds no PCM, so there is nothing to
    /// retire.
    pub fn retire_sample_bank(&mut self) -> bool {
        if self.retired_bank.is_some() || self.sample_pool.is_empty() {
            return false;
        }
        for voice in &mut self.voice_pool.voices {
            voice.active = false;
            voice.cancel_pending_attack();
        }
        self.auto_divisi.clear();
        let zone_map = std::mem::take(&mut self.zone_map);
        let sample_pool = std::mem::replace(&mut self.sample_pool, Arc::new(SamplePool::new()));
        let legato_transitions = std::mem::take(&mut self.legato.transitions);
        self.retired_bank = Some(RetiredBank::from_live(
            zone_map,
            sample_pool,
            legato_transitions,
        ));
        true
    }

    /// Whether a committed-over bank is still waiting to be freed.
    pub fn has_retired_bank(&self) -> bool {
        self.retired_bank.is_some()
    }

    /// Free the retired bank in bounded steps. Each call frees at most
    /// `max_entries` PCM entries (at least one, so every call progresses) and
    /// returns true once the slot is empty. A pool a sibling instance still
    /// shares is only released by decrementing its count.
    pub fn release_retired_bank(&mut self, max_entries: usize) -> bool {
        let Some(retired) = self.retired_bank.as_mut() else {
            return true;
        };
        if !retired.release_step(max_entries) {
            return false;
        }
        self.retired_bank = None;
        true
    }

    pub fn sample_bank_bytes(&self) -> usize {
        self.sample_pool.decoded_bytes()
    }

    /// Add a zone to the zone map. Call `build_zone_map()` after all zones are added.
    pub fn add_zone(&mut self, zone: Zone) {
        if let Some(pending) = self.pending_sample_bank.as_mut() {
            pending.zone_map.add_zone(zone);
            return;
        }
        self.zone_map.add_zone(zone);
    }

    /// Register a legato transition sample so `note_on`'s true-legato lookup
    /// (audit F7) can find it by `(interval, dynamic, transition_type)`.
    /// Staged alongside a pending bank the same way `add_zone` is, so a
    /// reload can't leave a transition pointing at the previous bank's
    /// zones. Call from the main thread while loading, like `add_zone`.
    pub fn add_legato_transition(&mut self, transition: LegatoTransition) {
        if let Some(pending) = self.pending_sample_bank.as_mut() {
            pending.legato_transitions.add(transition);
            return;
        }
        self.legato.transitions.add(transition);
    }

    /// Register one articulation switch with the articulation map — the
    /// configuration the note-on/CC routing already consults. Bank loading
    /// calls this per authored switch:
    ///
    /// - `kind` 0: keyswitch — `a` is the switch note, `b` unused,
    ///   `momentary` reverts on release instead of latching.
    /// - `kind` 1: velocity split — `a`/`b` are the inclusive velocity bounds.
    /// - `kind` 2: CC split — `a`/`b` are the inclusive value bounds of the
    ///   map's switch CC (default 32).
    ///
    /// Keyswitches are baseline orchestral-sampler behaviour: dedicated notes
    /// below the playable range that change which articulation layer sounds.
    pub fn add_articulation_switch(
        &mut self,
        kind: u8,
        a: u8,
        b: u8,
        articulation: ArticulationId,
        momentary: bool,
    ) {
        match kind {
            0 => self
                .articulation
                .map
                .add_keyswitch(a, articulation, momentary),
            1 => self.articulation.map.add_velocity_split(a, b, articulation),
            2 => self.articulation.map.add_cc_split(a, b, articulation),
            _ => {}
        }
    }

    /// Tell the engine which instrument id (e.g. `violin-1`, `cello`,
    /// `trumpet`) is now loaded. The realism layer uses this to pick its
    /// body modes, sympathetic strings, and breath/bow noise colour.
    /// It also selects the modelled release: with no recorded release samples
    /// in any shipped bank, how a note stops has to come from somewhere, and
    /// the instrument id is the only thing that knows a marimba from a horn.
    pub fn set_instrument(&mut self, instrument_id: &str) {
        self.apply_instrument(instrument_id);
    }

    /// Everything the loaded instrument id decides. `commit_sample_bank` calls
    /// this rather than `realism.configure_for` directly, because committing a
    /// staged bank is the only route the worklet drives — nothing in `src/`
    /// calls the `set_instrument` export, so anything wired only to that would
    /// be dead on arrival.
    fn apply_instrument(&mut self, instrument_id: &str) {
        for realism in self.realism.iter_mut() {
            realism.configure_for(instrument_id);
        }
        self.family_release_scale =
            InstrumentFamily::from_instrument_id(instrument_id).release_scale();
        self.voice_pool
            .set_envelope_scaling(self.effective_envelope_scaling());
    }

    /// The Attack/Release macros and the family release model, composed into
    /// the one scaling a voice applies over its zone's ADSR.
    fn effective_envelope_scaling(&self) -> EnvelopeScaling {
        EnvelopeScaling {
            attack: self.envelope_scaling.attack,
            release: self.envelope_scaling.release * self.family_release_scale,
        }
    }

    /// Reserve storage for the staged bank's zone tables, which an off-thread
    /// builder computed: the staging's only allocation. Refuses (false),
    /// reserving nothing, with no staged bank, a sample open, tables already
    /// reserved or built, or sizes `ZoneTableStaging::reserve` refuses.
    pub fn reserve_zone_tables(
        &mut self,
        num_articulations: usize,
        num_mics: usize,
        lut_entries: usize,
        arena_entries: usize,
    ) -> bool {
        let Some(pending) = self.pending_sample_bank.as_mut() else {
            return false;
        };
        if pending.open_sample.is_some() || pending.zone_tables.is_some() || pending.built {
            return false;
        }
        pending.zone_tables =
            ZoneTableStaging::reserve(num_articulations, num_mics, lut_entries, arena_entries);
        pending.zone_tables.is_some()
    }

    /// Append one chunk of interleaved (offset, count) LUT words to the
    /// reserved tables. Allocates nothing; see `ZoneTableStaging::write_lut_chunk`.
    pub fn write_zone_lut_chunk(&mut self, start: usize, words: &[u32]) -> bool {
        self.pending_sample_bank
            .as_mut()
            .and_then(|pending| pending.zone_tables.as_mut())
            .is_some_and(|staging| staging.write_lut_chunk(start, words))
    }

    /// Append one chunk of zone ids to the reserved arena, each checked
    /// against the zones the staged bank holds. Allocates nothing.
    pub fn write_zone_arena_chunk(&mut self, start: usize, ids: &[ZoneId]) -> bool {
        let Some(pending) = self.pending_sample_bank.as_mut() else {
            return false;
        };
        let zone_count = pending.zone_map.zone_count();
        pending
            .zone_tables
            .as_mut()
            .is_some_and(|staging| staging.write_arena_chunk(start, ids, zone_count))
    }

    /// Install the staged zone tables into the staged bank's zone map once
    /// every entry is written, and mark the bank built, as `build_zone_map`
    /// does. O(1); allocates and frees nothing. Refuses (false) while any
    /// entry is missing.
    pub fn seal_zone_tables(&mut self) -> bool {
        let Some(pending) = self.pending_sample_bank.as_mut() else {
            return false;
        };
        let Some(staging) = pending.zone_tables.as_mut() else {
            return false;
        };
        if pending.built || !staging.install_into(&mut pending.zone_map) {
            return false;
        }
        pending.num_articulations = staging.num_articulations();
        pending.num_mics = staging.num_mics();
        pending.built = true;
        true
    }

    /// Build the zone lookup table. Must be called after all zones and samples are loaded.
    /// Disables the fallback tone since real samples are now available.
    ///
    /// Allocates and walks every zone; the worklet stages tables built off
    /// the render thread instead (`reserve_zone_tables`).
    pub fn build_zone_map(
        &mut self,
        num_articulations: usize,
        num_mics: usize,
    ) -> Result<(), ZoneMapBuildError> {
        self.build_zone_map_with_velocity_fallback(num_articulations, num_mics, false)
    }

    pub fn build_zone_map_with_velocity_fallback(
        &mut self,
        num_articulations: usize,
        num_mics: usize,
        velocity_fallback: bool,
    ) -> Result<(), ZoneMapBuildError> {
        if let Some(pending) = self.pending_sample_bank.as_mut() {
            pending.zone_map.build_lut_with_velocity_fallback(
                num_articulations,
                num_mics,
                velocity_fallback,
            )?;
            pending.num_articulations = num_articulations;
            pending.num_mics = num_mics;
            pending.built = true;
            return Ok(());
        }
        self.zone_map.build_lut_with_velocity_fallback(
            num_articulations,
            num_mics,
            velocity_fallback,
        )?;
        self.num_articulations = num_articulations;
        self.num_mics = num_mics;
        // Disable fallback — real samples are loaded
        self.fallback.enabled = false;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // MIDI event processing
    // -----------------------------------------------------------------------

    pub fn note_on(&mut self, note: u8, velocity: u8) {
        self.note_on_with_channel(note, velocity, 0);
    }

    /// Note-on carrying the MPE member channel that owns the note.
    /// Channel 0 is the non-MPE default and what `note_on` uses.
    pub fn note_on_with_channel(&mut self, note: u8, velocity: u8, channel: u8) {
        // Check if this is a keyswitch.
        if self.articulation.handle_note_on(note, velocity) {
            return; // consumed as keyswitch
        }

        // Auto-articulation: every note-on feeds the runs detector; when the
        // feature is enabled and no explicit articulation is active (no
        // keyswitch, CC split, velocity split, or authored override chose
        // one), the detector's suggestion decides which layer the note
        // plays. `suggest` at note-on can only see the overlap and the
        // recent speed — the duration half of its judgement has no note to
        // measure yet — so it returns Legato for overlapping notes, Runs for
        // fast passages, and Sustain otherwise. Banks that lack the
        // suggested layer degrade through the missing-articulation fallback,
        // so a suggestion the instrument can't play still sounds.
        self.auto_articulation
            .record_note_on(self.elapsed_samples as f32 / self.sample_rate);
        let mut articulation = self.articulation.current;
        if self.auto_articulation.enabled && !self.articulation.explicit {
            let has_overlap = self
                .voice_pool
                .voices
                .iter()
                .any(|voice| voice.active && voice.held);
            if let Some(suggested) = self.auto_articulation.suggest(has_overlap) {
                articulation = suggested as ArticulationId;
            }
        }

        self.note_on_with_channel_and_articulation(note, velocity, channel, articulation);
    }

    /// Note-on with an immutable per-note articulation selected by project truth.
    pub fn note_on_with_channel_and_articulation(
        &mut self,
        note: u8,
        velocity: u8,
        channel: u8,
        articulation: u16,
    ) {
        let mut art = articulation;

        // Track for release triggers.
        self.release_tracker.note_on(note);

        // Track for auto-divisi.
        self.auto_divisi.note_on(note);

        // Generate humanization for this note.
        let humanize = self.humanizer.generate();

        // Compute gain from velocity, expression, and divisi.
        let vel_gain = velocity as f32 / 127.0;
        let divisi_gain = self.auto_divisi.divisi_gain();
        let gain = vel_gain * humanize.dynamic_scale * divisi_gain;

        // Determine current dynamic from CC1 for legato transition lookup.
        let cc1_normalized = self.expression.crossfader.current_cc1();
        let current_dynamic = cc1_to_dynamic(cc1_normalized);

        // Resolve zones BEFORE allocating a voice (avoid stealing a voice for nothing).
        let mut zones = self.resolve_note_zones(art, note, velocity);

        // A per-note articulation is a fixed id from the project's 28-name
        // table, assigned without consulting the instrument the track is
        // pointed at, and every shipped bank is a subset of that table. An id
        // the bank has no zones for used to fall straight through to the
        // fallback tone below — which `commit_sample_bank` disables the moment
        // real samples load, so the note produced no voice and no sound at all.
        // Degrade to the articulation the channel is already on, which is what
        // the same note plays when it carries no per-note articulation.
        if zones.is_none() && art != self.articulation.current {
            art = self.articulation.current;
            zones = self.resolve_note_zones(art, note, velocity);
        }

        // The articulation the patch selects for the channel can itself name a
        // layer the loaded bank does not ship: the woodwinds defaults offer
        // Legato (16) and the shipped Flutes bank declares only Sustain (0)
        // and Staccato (8). Every note-on lookup for such a selection is
        // empty and the sine fallback is disabled on a committed bank, so the
        // note produced no voice and no sound. Degrade to the bank's playable
        // default, Sustain, only when the selected layer has no zones at all:
        // an articulation the bank ships keeps its own zones.
        let sustain = ArticulationType::Sustain as ArticulationId;
        if zones.is_none()
            && self.articulation.current != sustain
            && !self.zone_map.has_articulation(self.articulation.current)
        {
            art = sustain;
            zones = self.resolve_note_zones(art, note, velocity);
        }

        let Some(zones) = zones else {
            // No samples loaded — use fallback sine tone so the instrument isn't silent.
            self.fallback.note_on(note, gain);
            if self.render_quantum.prepared && self.fallback.active_count() > 0 {
                self.render_quantum.fallback_active = true;
            }
            for realism in self.realism.iter_mut() {
                realism.note_on(note);
            }
            return;
        };

        // Now allocate voice and check legato (after confirming we have a zone).
        let mut voice_idx = self.voice_pool.allocate();
        let mut sounding_mics = [false; MAX_MIC_POSITIONS];
        for (mic, sounding) in sounding_mics.iter_mut().enumerate() {
            *sounding = mic < zones.mic_count() && zones.zone(mic).is_some();
        }
        let legato_result =
            self.legato
                .note_on(note, velocity, voice_idx, current_dynamic, &sounding_mics);
        // A held key can outlive its recording or remember a recycled slot.
        // A real delay needs a fresh attack even at its last silent frame;
        // a zero-delay realism callback alone must not split a queued slur.
        let legato_result = match legato_result {
            result @ (LegatoResult::TrueTransition {
                from_note,
                from_voice,
                ..
            }
            | LegatoResult::SyntheticGlide {
                from_note,
                from_voice,
                ..
            }) => match self.voice_pool.voices.get(from_voice) {
                Some(voice) if voice.active && voice.note == from_note => {
                    if voice.delayed_attack_is_pending() {
                        // Trigger replaces this unheard attack in its own slot,
                        // cancelling its pending PCM and realism callback.
                        voice_idx = from_voice;
                        self.legato.rebind_last_held_voice(from_voice);
                        LegatoResult::Normal
                    } else if voice.is_sounding() {
                        result
                    } else {
                        LegatoResult::Normal
                    }
                }
                _ => LegatoResult::Normal,
            },
            result => result,
        };

        // Per-voice vibrato init — independent phase + rate scale for
        // ensemble decorrelation (spec §4.2). Captured once so each arm
        // below can apply them after triggering.
        let vibrato_phase = humanize.vibrato_phase;
        let vibrato_rate_scale = humanize.vibrato_rate_scale;

        let fresh_attack = matches!(&legato_result, LegatoResult::Normal);
        match legato_result {
            LegatoResult::Normal => {
                let voice = &mut self.voice_pool.voices[voice_idx];
                voice.trigger(
                    NoteOnEvent::new(note, channel, velocity),
                    &zones,
                    art,
                    gain,
                    &self.sample_pool,
                );
                voice.vibrato_phase = vibrato_phase;
                voice.vibrato_rate_scale = vibrato_rate_scale;
                voice.apply_note_humanization(&humanize, self.sample_rate, &self.sample_pool);
                // Ensemble attack spread offsets fresh attacks only: a legato
                // transition continues a sounding line and has no attack to spread.
                voice.delay_onset(
                    self.ensemble_timing
                        .onset_delay_samples(note, self.sample_rate),
                );
                voice.defer_realism_attack();
                self.attach_dynamic_layer(voice_idx, art, note, &zones, velocity);
                self.prepare_interior_voice(voice_idx);
            }
            LegatoResult::TrueTransition {
                from_voice,
                transitions,
                crossfade_out,
                ..
            } => {
                // Fade out the old voice. Its own release curve is the
                // "into the transition" ramp `crossfade_in` names — this
                // voice pool has no independent stream to apply a second,
                // separately-timed crossfade to that departing voice.
                self.voice_pool.voices[from_voice].release();
                let voice = &mut self.voice_pool.voices[voice_idx];
                voice.trigger(
                    NoteOnEvent::new(note, channel, velocity),
                    &zones,
                    art,
                    gain,
                    &self.sample_pool,
                );
                voice.vibrato_phase = vibrato_phase;
                voice.vibrato_rate_scale = vibrato_rate_scale;
                voice.apply_note_humanization(&humanize, self.sample_rate, &self.sample_pool);
                // Audit F7: play the looked-up transition sample and
                // crossfade into the sustain zone `trigger()` just set up,
                // instead of crossfading that zone against itself.
                // `root_key: note` plays it at its recorded pitch —
                // transition samples are captured per interval, unlike a
                // single-note zone that needs root-key pitch correction.
                let mut transition_samples = [None; MAX_MIC_POSITIONS];
                for (mic, transition) in transitions.iter().enumerate() {
                    if let Some(transition) = transition {
                        transition_samples[mic] = Some(SampleRef {
                            sample_id: transition.sample_id,
                            root_key: note,
                            tune_cents: 0,
                            start: 0,
                            end: 0,
                            loop_mode: LoopMode::NoLoop,
                            loop_start: 0,
                            loop_end: 0,
                            loop_crossfade: 0,
                        });
                    }
                }
                voice.start_legato_transition(
                    &transition_samples,
                    &crossfade_out,
                    note,
                    self.sample_rate,
                    &self.sample_pool,
                );
                self.reattach_dynamic_layer(voice_idx, art, note, &zones, velocity);
                self.prepare_interior_voice(voice_idx);
            }
            LegatoResult::SyntheticGlide {
                from_voice,
                glide_time,
                ..
            } => {
                // Reuse the existing voice and crossfade to the new zone.
                // The reused voice keeps its existing vibrato state (it's
                // a continuous slur, not a fresh attack).
                // The incoming zones enter at the outgoing streams' elapsed
                // time, so the slur adds no second attack even when mic
                // positions have different decoded sample rates.
                self.voice_pool.voices[from_voice].update_dynamic_layer_gains(cc1_normalized);
                self.voice_pool.voices[from_voice].start_crossfade(
                    &zones,
                    note,
                    glide_time,
                    self.sample_rate,
                    &self.sample_pool,
                );
                {
                    let voice = &mut self.voice_pool.voices[from_voice];
                    voice.note = note;
                    // A synthetic glide reuses the sounding voice, so it
                    // must inherit the new note's expression address.
                    voice.channel = channel;
                    voice.articulation = art;
                    voice.held = true;
                }
                self.reattach_dynamic_layer(from_voice, art, note, &zones, velocity);
                self.legato.rebind_last_held_voice(from_voice);
                if self.render_quantum.prepared {
                    let cc1 = self.expression.crossfader.current_cc1();
                    let voice = &mut self.voice_pool.voices[from_voice];
                    voice.apply_render_pitch();
                    voice.update_dynamic_layer_gains(cc1);
                }
            }
        }
        if !fresh_attack {
            for realism in self.realism.iter_mut() {
                realism.note_on(note);
            }
        }
    }

    pub fn note_off(&mut self, note: u8) {
        // Check if this was a keyswitch release.
        if self.articulation.handle_note_off(note) {
            return;
        }

        // A release tail is still active, but it belongs to an earlier
        // note-off and cannot make the current held attack count as heard.
        let matching_voices = self.voice_pool.voices.iter().filter(|voice| {
            voice.active
                && voice.held
                && voice.note == note
                && self
                    .pending_note_off_channel
                    .is_none_or(|channel| voice.channel == channel)
        });
        let mut has_pending_attack = false;
        let mut has_started_attack = false;
        let mut first_matching_voice = None;
        let mut started_voice = None;
        for voice in matching_voices {
            let started = !voice.attack_is_pending();
            if first_matching_voice.is_none() {
                first_matching_voice = Some((voice.articulation, voice.velocity));
            }
            has_pending_attack |= !started;
            has_started_attack |= started;
            if started && started_voice.is_none() {
                started_voice = Some((voice.articulation, voice.velocity));
            }
        }
        let (release_articulation, release_velocity) = started_voice
            .or(first_matching_voice)
            .unwrap_or((self.articulation.current, 100));
        let has_fallback_attack = self.fallback.has_started_note(note);
        let owns_attack = has_pending_attack || has_started_attack || has_fallback_attack;
        let sounds_release = has_started_attack || has_fallback_attack;
        // An obsolete key or member channel cannot lift the bow of the note
        // that replaced it, or make a never-heard attack emit a release burst.
        if sounds_release {
            for realism in self.realism.iter_mut() {
                realism.note_off(note);
            }
        }

        // Update legato tracking.
        self.legato.note_off(note);

        // Track auto-divisi.
        self.auto_divisi.note_off(note);

        // Check sustain pedal — defer release until pedal is lifted.
        let cc1 = self.expression.crossfader.current_cc1();
        if self.expression.sustain_pedal {
            if owns_attack {
                self.pedal_deferred.defer_note_off(
                    note,
                    cc1,
                    release_articulation,
                    release_velocity,
                );
            }
            return;
        }

        self.fallback.note_off(note);
        self.voice_pool
            .release_note_matching(note, self.pending_note_off_channel);
        // Fire release trigger if available (audit F5), after releasing sounding voices
        // so the new release-trigger voice is not immediately silenced by this note-off.
        if sounds_release {
            self.trigger_release_if_available(note, cc1, 0, release_articulation, release_velocity);
        } else if !self
            .voice_pool
            .voices
            .iter()
            .any(|voice| voice.active && voice.held && voice.note == note)
        {
            self.release_tracker.note_off(note, cc1);
        }
    }

    /// Note-off narrowed to one MPE member channel, so releasing a note on
    /// one member channel cannot silence a different note sounding the same
    /// pitch on another (audit MD-2).
    pub fn note_off_on_channel(&mut self, note: u8, channel: u8) {
        self.pending_note_off_channel = Some(channel);
        self.note_off(note);
        self.pending_note_off_channel = None;
    }

    /// Silent all-notes-off used by the transport on stop. Releases every
    /// active voice without firing per-note realism release transients —
    /// sending a `note_off` for all 128 MIDI notes to clear state would
    /// otherwise retrigger the bow-lift noise burst 128 times and sum into
    /// an audible "ksshh" on every stop.
    /// Keyswitch articulation selection is intentionally preserved.
    pub fn all_notes_off(&mut self) {
        self.voice_pool.release_all();
        self.fallback.release_all();
        self.legato.all_notes_off();
        self.auto_divisi.clear();
        self.release_tracker.clear_all();
        // Drop old pedal callbacks before a new note can reuse its pitch.
        self.pedal_deferred.clear();
        self.pending_staggered_count = 0;
        self.render_quantum.pending_pedal_releases = false;
    }

    /// Apply MPE per-note expression to the voices held on `channel` at
    /// `note` (audit MD-2). A divisi or legato-crossfading note can own more
    /// than one voice, so every match is addressed rather than the first.
    pub fn note_expression(
        &mut self,
        note: u8,
        channel: u8,
        bend_semitones: f32,
        pressure: f32,
        slide: f32,
    ) {
        self.voice_pool.set_note_expression(
            note,
            channel,
            bend_semitones,
            pressure,
            slide,
            self.render_quantum.prepared,
        );
    }

    pub fn handle_cc(&mut self, cc: u8, value: u8) {
        let was_pedal_held = self.expression.sustain_pedal;
        self.expression.handle_cc(cc, value);
        self.articulation.handle_cc(cc, value);

        // Update vibrato from CC2.
        if cc == 2 {
            self.expression.vibrato.set_depth_cc(value);
        }

        // Handle sustain pedal release: fire all deferred note-offs
        // with staggered timing to avoid coordinated stop.
        if cc == 64 && was_pedal_held && !self.expression.sustain_pedal {
            // Collect notes to release (can't borrow self mutably in the closure).
            let mut notes_to_release = [(0u8, 0.0f32, 0u16, 0u8, 0u32); 128];
            let mut release_count = 0usize;
            self.pedal_deferred.release_pedal(
                self.sample_rate,
                |note, cc1, articulation, velocity, stagger| {
                    if release_count < 128 {
                        notes_to_release[release_count] =
                            (note, cc1, articulation, velocity, stagger);
                        release_count += 1;
                    }
                },
            );
            // Audit F14: `stagger` used to be discarded (`_stagger`), so
            // every deferred note released in the same instant the pedal
            // lifted regardless of the timing `PedalDeferredRelease`
            // computed. A zero stagger (always the first note) still fires
            // synchronously; the rest queue into `pending_staggered_releases`
            // and fire from `process_block` once their delay elapses.
            for &(note, cc1, articulation, velocity, stagger) in
                notes_to_release.iter().take(release_count)
            {
                if stagger == 0 {
                    self.fire_deferred_release(note, cc1, 0, articulation, velocity);
                } else if self.pending_staggered_count < MAX_STAGGERED_RELEASES {
                    let delay = if self.render_quantum.prepared {
                        // The queue already counts from the quantum end.
                        // Staggers within its horizon become due at this span.
                        let delay = stagger.saturating_sub(self.render_quantum.remaining as u32);
                        self.render_quantum.pending_pedal_releases |= delay == 0;
                        delay
                    } else {
                        stagger
                    };
                    self.pending_staggered_releases[self.pending_staggered_count] =
                        (note, cc1, articulation, velocity, delay);
                    self.pending_staggered_count += 1;
                }
            }
        }
    }

    // -----------------------------------------------------------------------
    // Parameter setting
    // -----------------------------------------------------------------------

    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            // ── Master ───────────────────────────────────────────────
            MASTER_GAIN => self.master_gain = value.clamp(0.0, 2.0),

            // ── Humanization ─────────────────────────────────────────
            "humanize" | "humanize_amount" => self.humanizer.set_amount(value),
            "humanize_timing_max_ms" => self.humanizer.config.timing_max = value / 1000.0,
            "humanize_tuning_max_cents" => self.humanizer.config.tuning_max = value,
            "humanize_dynamic_max" => self.humanizer.config.dynamic_max = value.clamp(0.0, 1.0),
            "humanize_vibrato_var_max" => {
                self.humanizer.config.vibrato_var_max = value.clamp(0.0, 1.0)
            }

            // ── Articulation ─────────────────────────────────────────
            "current_articulation" => {
                self.articulation.current = value as u16;
                self.articulation.explicit = true;
            }

            // ── Legato ───────────────────────────────────────────────
            "legato_enabled" => self.legato.enabled = value > 0.5,
            "legato_adaptive_speed" => {
                // Not a separate flag currently — adaptive speed is always on when enabled
            }
            "legato_slow_threshold_ms" => self.legato.slow_threshold = (value / 1000.0).max(0.05),
            "legato_fast_threshold_ms" => self.legato.fast_threshold = (value / 1000.0).max(0.01),
            "legato_portamento_velocity_threshold" => {
                self.legato.portamento_velocity_threshold = (value as u8).clamp(0, 127)
            }

            // ── Expression / Vibrato ─────────────────────────────────
            "vibrato_depth" => self.expression.vibrato.set_depth_cc((value * 127.0) as u8),
            "expression_vibrato_depth_max" => self.expression.vibrato.set_depth_max(value),
            "expression_vibrato_rate_max" => self.expression.vibrato.set_rate_max(value),
            "expression_vibrato_rate_min" => self.expression.vibrato.set_rate_min(value),
            "expression_vibrato_onset_delay" => {
                self.expression.vibrato.onset_delay = value.clamp(0.0, 2.0)
            }
            "expression_dynamic_crossfade_time" => {
                self.expression
                    .crossfader
                    .set_crossfade_time(value.clamp(0.001, 2.0));
            }

            // ── Performance intelligence ─────────────────────────────
            "auto_divisi" => self.auto_divisi.enabled = value > 0.5,
            "auto_divisi_size" => self.auto_divisi.section_size = (value as u8).max(1),
            "auto_articulation" => self.auto_articulation.enabled = value > 0.5,
            "ensemble_timing" => self.ensemble_timing.enabled = value > 0.5,
            "attack_spread" => self.ensemble_timing.attack_spread_ms = value,
            "pitch_convergence" => self.ensemble_timing.initial_detune_cents = value,

            // ── Tone / Attack / Release (macro-mapped) ───────────────
            // All three take a 0..1 macro position whose centre, 0.5, is the
            // patch's own voicing — the panel's macro strip defaults them there
            // and resets them there, so a patch that never touches these knobs
            // renders exactly as it did before they existed.
            TONE => {
                for tone in self.tone.iter_mut() {
                    tone.set_position(value);
                }
            }
            ATTACK => {
                self.envelope_scaling.attack = macro_time_scale(value);
                self.voice_pool
                    .set_envelope_scaling(self.effective_envelope_scaling());
            }
            RELEASE => {
                self.envelope_scaling.release = macro_time_scale(value);
                self.voice_pool
                    .set_envelope_scaling(self.effective_envelope_scaling());
            }

            // ── Mic positions ─────────────────────────────────────────
            n if n.starts_with("mic_") => self.handle_mic_param(n, value),

            _ => {}
        }
    }

    fn handle_mic_param(&mut self, name: &str, value: f32) {
        // Parse "mic_N_param" format without allocating.
        let mut parts = name.splitn(4, '_');
        let _ = parts.next(); // "mic"
        let idx_str = match parts.next() {
            Some(s) => s,
            None => return,
        };
        let param = match parts.next() {
            Some(s) => s,
            None => return,
        };
        let mic_idx: usize = match idx_str.parse() {
            Ok(v) => v,
            Err(_) => return,
        };
        match param {
            "volume" => self.mic_mixer.set_mic_volume(mic_idx, value),
            "pan" => self.mic_mixer.set_mic_pan(mic_idx, value),
            "enabled" => self.set_mic_enabled(mic_idx, value > 0.5),
            _ => {}
        }
    }

    /// Switch a mic position on or off. A position's realism and tone stages
    /// are not fed while it is off, so switching it back on starts them from
    /// silence rather than from history left by signal long gone.
    fn set_mic_enabled(&mut self, mic: usize, enabled: bool) {
        let switching_on = enabled && !self.mic_mixer.is_enabled(mic);
        self.mic_mixer.set_mic_enabled(mic, enabled);
        if !switching_on {
            return;
        }
        if let (Some(realism), Some(tone)) = (self.realism.get_mut(mic), self.tone.get_mut(mic)) {
            realism.reset();
            tone.reset();
        }
    }

    /// Mic positions the loaded bank declares, bounded by the mixer's size.
    #[inline]
    fn loaded_mics(&self) -> usize {
        self.num_mics.min(MAX_MIC_POSITIONS)
    }

    /// Every loaded mic position's zone for one note-on, sharing one
    /// round-robin ordinal so all positions play the same take. The ordinal
    /// moves on once per note when any position offers a choice. `None` when
    /// no loaded position has a zone for the note.
    fn resolve_note_zones(
        &mut self,
        articulation: ArticulationId,
        note: u8,
        velocity: u8,
    ) -> Option<NoteZones> {
        let mics = self.loaded_mics();
        let round_robin = self.zone_map.round_robin_position(articulation, note);
        let mut zones = [None; MAX_MIC_POSITIONS];
        let mut round_robin_advances = false;
        for (mic, zone) in zones[..mics].iter_mut().enumerate() {
            let candidates =
                self.zone_map
                    .lookup_note_on(articulation, mic as MicId, note, velocity);
            let candidates = &candidates[..candidates.len().min(MAX_ROUND_ROBIN_CANDIDATES)];
            round_robin_advances |= candidates.len() > 1;
            *zone = self
                .zone_map
                .pick_round_robin(candidates, round_robin)
                .and_then(|zone_id| self.zone_map.get_zone(zone_id))
                .copied();
        }
        if round_robin_advances {
            self.zone_map.advance_round_robin(articulation, note);
        }
        NoteZones::new(zones, mics)
    }

    // -----------------------------------------------------------------------
    // Audio processing
    // -----------------------------------------------------------------------

    /// Render one block through the existing native and unsegmented WASM cadence.
    pub fn process_block(&mut self, left: &mut [f32], right: &mut [f32], _midi: &[u8]) {
        let frames = left.len().min(right.len());
        self.advance_render_clock(frames);
        let quantum = self.prepare_quantum(frames, 0);
        self.render_samples(
            left,
            right,
            self.expression.current_expression_gain(),
            quantum.fallback_active,
        );
    }

    pub(super) fn begin_render_quantum(&mut self, frames: usize) -> bool {
        if frames == 0 || self.render_quantum.remaining != 0 {
            return false;
        }
        self.render_quantum = RenderQuantum {
            remaining: frames,
            ..RenderQuantum::default()
        };
        true
    }

    pub(super) fn process_render_span(&mut self, left: &mut [f32], right: &mut [f32]) -> bool {
        let frames = left.len().min(right.len());
        let remaining = self.render_quantum.remaining;
        if frames == 0 || frames > remaining {
            return false;
        }

        if self.render_quantum.prepared {
            if self.render_quantum.pending_pedal_releases {
                self.advance_pedal_releases(0, remaining);
                self.render_quantum.pending_pedal_releases = false;
            }
            self.update_interior_controls();
        } else {
            self.render_quantum = self.prepare_quantum(remaining, remaining);
        }

        self.render_samples(
            left,
            right,
            self.expression.current_expression_gain(),
            self.render_quantum.fallback_active,
        );
        self.advance_render_clock(frames);
        self.render_quantum.remaining -= frames;
        if self.render_quantum.remaining == 0 {
            self.render_quantum.prepared = false;
        }
        true
    }

    fn prepare_quantum(&mut self, frames: usize, release_lookahead: usize) -> RenderQuantum {
        self.advance_pedal_releases(frames, release_lookahead);
        let cc1_start = self.expression.crossfader.current_cc1();
        let cc11_start = self.expression.cc11_gain.current;
        let quantum = RenderQuantum {
            remaining: frames,
            prepared: true,
            cc1_target: self.expression.crossfader.cc1_target(),
            cc11_value: self.expression.cc11,
            cc1_anchor: cc1_start,
            cc11_anchor: cc11_start,
            cc1_anchor_remaining: frames,
            cc11_anchor_remaining: frames,
            realism_cc1: cc1_start,
            vibrato: self.vibrato_settings(),
            fallback_active: self.fallback.active_count() > 0,
            pending_pedal_releases: false,
        };
        self.update_realism_expression(quantum.realism_cc1);
        for voice in &mut self.voice_pool.voices {
            voice.project_vibrato(quantum.vibrato, frames, self.sample_rate);
        }
        self.advance_expression_smoothers(frames);
        quantum
    }

    fn update_interior_controls(&mut self) {
        let cc1_target = self.expression.crossfader.cc1_target();
        let cc1_changed = cc1_target != self.render_quantum.cc1_target;
        let cc11_value = self.expression.cc11;
        let cc11_changed = cc11_value != self.render_quantum.cc11_value;
        let remaining = self.render_quantum.remaining;
        // A target that changes inside the quantum continues from the exact
        // state the elapsed frames reached: advance its anchor to this span
        // with the target that was in force, then carry the new target to the
        // quantum's end. The span keeps applying that end-of-quantum value, so
        // unrelated event spans add no smoothing step.
        if cc1_changed {
            let elapsed = self.render_quantum.cc1_anchor_remaining - remaining;
            let now = self.expression.crossfader.value_after(
                self.render_quantum.cc1_anchor,
                self.render_quantum.cc1_target,
                elapsed,
            );
            let end = self
                .expression
                .crossfader
                .value_after(now, cc1_target, remaining);
            self.expression.crossfader.reset_cc1_step(end);
            self.render_quantum.cc1_anchor = now;
            self.render_quantum.cc1_anchor_remaining = remaining;
            self.render_quantum.cc1_target = cc1_target;
            self.render_quantum.realism_cc1 = end;
            self.apply_dynamic_layer_gains(end);
        }
        if cc11_changed {
            let elapsed = self.render_quantum.cc11_anchor_remaining - remaining;
            let old_target = self.render_quantum.cc11_value as f32 / 127.0;
            let new_target = cc11_value as f32 / 127.0;
            let now = self.expression.cc11_gain.value_after(
                self.render_quantum.cc11_anchor,
                old_target,
                elapsed,
            );
            let end = self
                .expression
                .cc11_gain
                .value_after(now, new_target, remaining);
            self.expression.cc11_gain.current = end;
            self.render_quantum.cc11_anchor = now;
            self.render_quantum.cc11_anchor_remaining = remaining;
            self.render_quantum.cc11_value = cc11_value;
        }
        if cc1_changed || cc11_changed {
            self.update_realism_expression(self.render_quantum.realism_cc1);
        }

        let vibrato = self.vibrato_settings();
        if self.render_quantum.vibrato != vibrato {
            for voice in &mut self.voice_pool.voices {
                voice.reproject_vibrato(vibrato, self.render_quantum.remaining);
            }
            self.render_quantum.vibrato = vibrato;
        }
    }

    fn advance_render_clock(&mut self, frames: usize) {
        self.legato.advance(frames);
        self.release_tracker.advance(frames);
        self.elapsed_samples = self.elapsed_samples.wrapping_add(frames as u64);
    }

    fn advance_pedal_releases(&mut self, frames: usize, release_lookahead: usize) {
        // The existing pedal law fires a stagger at the head of the quantum
        // whose end reaches it. It measures release-layer gain at that end.
        let mut index = 0;
        while index < self.pending_staggered_count {
            let (note, cc1, articulation, velocity, remaining) =
                self.pending_staggered_releases[index];
            if remaining as usize <= frames {
                self.fire_deferred_release(note, cc1, release_lookahead, articulation, velocity);
                self.pending_staggered_count -= 1;
                self.pending_staggered_releases[index] =
                    self.pending_staggered_releases[self.pending_staggered_count];
            } else {
                self.pending_staggered_releases[index].4 = remaining - frames as u32;
                index += 1;
            }
        }
    }

    fn vibrato_settings(&self) -> VibratoSettings {
        VibratoSettings {
            depth_cents: self.expression.vibrato.depth_cents(),
            rate_hz: self.expression.vibrato.rate_hz(),
            onset_delay: self.expression.vibrato.onset_delay,
        }
    }

    fn update_realism_expression(&mut self, cc1: f32) {
        let cc11 = self.expression.cc11 as f32 / 127.0;
        for realism in &mut self.realism {
            realism.update_expression(cc1, cc11);
        }
    }

    /// Advance the CC11 volume and CC1 dynamic-crossfade smoothers over the
    /// `frames` a render quantum covers, then push the new CC1 position to
    /// every active voice. The smoothers' time constants are declared in
    /// seconds, so the step is over the quantum's frames rather than one
    /// per-sample step once per quantum.
    fn advance_expression_smoothers(&mut self, frames: usize) {
        self.expression.cc11_gain.advance(frames);
        let cc1 = self.expression.crossfader.advance(frames);
        self.apply_dynamic_layer_gains(cc1);
    }

    fn apply_dynamic_layer_gains(&mut self, cc1: f32) {
        for voice in &mut self.voice_pool.voices {
            if voice.layer_active {
                voice.update_dynamic_layer_gains(cc1);
            }
        }
    }

    fn prepare_interior_voice(&mut self, index: usize) {
        if !self.render_quantum.prepared {
            return;
        }
        let voice = &mut self.voice_pool.voices[index];
        voice.project_vibrato(
            self.render_quantum.vibrato,
            self.render_quantum.remaining,
            self.sample_rate,
        );
        if voice.layer_active {
            voice.update_dynamic_layer_gains(self.expression.crossfader.current_cc1());
        }
    }

    fn render_samples(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        expr_gain: f32,
        fallback_active: bool,
    ) {
        let len = left.len().min(right.len());
        let mics = self.loaded_mics();
        // The fallback stands in for the sample content a load in flight will
        // bring, so it rides the first enabled position — the path the
        // selected layer sounded through before the per-mic mix. With every
        // position disabled (or none loaded) it stays on mic 0, where the
        // mixer keeps it silent with the rest of that chain.
        let fallback_mic = (0..mics)
            .find(|&mic| self.mic_mixer.is_enabled(mic))
            .unwrap_or(0);
        for i in 0..len {
            let mut mic_sums = [0.0_f32; MAX_MIC_POSITIONS];

            let mut voices_active = fallback_active;
            // Count sounding voices on this frame, including a stolen tail,
            // while each fresh attack starts its realism on the sample clock.
            for voice in self.voice_pool.voices.iter_mut() {
                if !voice.active {
                    continue;
                }
                voices_active |= voice.is_sounding();
                if voice.take_realism_attack() {
                    for realism in self.realism.iter_mut() {
                        realism.note_on(voice.note);
                    }
                }
                let voice_mics = voice.tick(&self.sample_pool);
                for (sum, sample) in mic_sums[..mics].iter_mut().zip(voice_mics) {
                    *sum += sample;
                }
            }

            // Add fallback tone (armed while a load is in flight) to the
            // first enabled position's chain.
            mic_sums[fallback_mic] += self.fallback.tick();

            let mut left_sample = 0.0_f32;
            let mut right_sample = 0.0_f32;
            for (mic, &mic_sum) in mic_sums[..mics].iter().enumerate() {
                if !self.mic_mixer.is_enabled(mic) {
                    continue;
                }

                // Apply expression and master gain.
                let sample = mic_sum * (expr_gain * self.master_gain);

                // Orchestral realism augmentation (body resonance, sympathetic
                // strings, bow/breath noise, frequency-dependent damping).
                let sample = self.realism[mic].tick(sample, voices_active);

                // Tone macro. Last stage before the mic mix, so it voices the
                // whole position — the sampled body and the realism layer's
                // bow, breath and air alike — rather than only the sample
                // content.
                let sample = self.tone[mic].tick(sample);

                let (l, r) = self.mic_mixer.place(mic, sample);
                left_sample += l;
                right_sample += r;
            }

            left[i] = left_sample;
            right[i] = right_sample;
        }
    }

    /// Get the number of currently active voices.
    pub fn active_voice_count(&self) -> usize {
        self.voice_pool.active_count() + self.fallback.active_count()
    }

    // -----------------------------------------------------------------------
    // Release triggers, staggered pedal release, dynamic-layer crossfade
    // -----------------------------------------------------------------------

    /// Fire a note's release-trigger zones if the tracker judges one audible
    /// (audit F5). `should_trigger`/`release_vol` used to be computed and
    /// discarded; this looks up the matching `is_release` zone on every
    /// loaded mic position through the same lookup/trigger path `note_on`
    /// uses and plays them at
    /// `release_vol`, using the articulation and velocity of the voice that
    /// played the note so the release layer matches what was sounding.
    fn trigger_release_if_available(
        &mut self,
        note: u8,
        cc1: f32,
        lookahead: usize,
        articulation: ArticulationId,
        velocity: u8,
    ) {
        let (should_trigger, release_vol) = self
            .release_tracker
            .note_off_with_lookahead(note, cc1, lookahead);
        if !should_trigger {
            return;
        }

        let Some(zones) = self.resolve_release_zones(articulation, note, velocity) else {
            return;
        };

        let voice_idx = self.voice_pool.allocate();
        let voice = &mut self.voice_pool.voices[voice_idx];
        voice.trigger(
            NoteOnEvent::new(note, 0, velocity),
            &zones,
            articulation,
            release_vol,
            &self.sample_pool,
        );
        // A release trigger is a decorative one-shot, not a held note: it
        // must not be addressable by per-note (MPE) expression or bent by a
        // later legato transition at the same pitch.
        voice.held = false;
        self.prepare_interior_voice(voice_idx);
    }

    /// Every loaded mic position's release-trigger zone for a note: the first
    /// `is_release` zone its lookup offers. `None` when no position has one.
    fn resolve_release_zones(
        &self,
        articulation: ArticulationId,
        note: u8,
        velocity: u8,
    ) -> Option<NoteZones> {
        let mics = self.loaded_mics();
        let mut zones = [None; MAX_MIC_POSITIONS];
        for (mic, zone) in zones[..mics].iter_mut().enumerate() {
            *zone = self
                .zone_map
                .lookup(articulation, mic as MicId, note, velocity)
                .iter()
                .filter_map(|&zone_id| self.zone_map.get_zone(zone_id))
                .find(|zone| zone.is_release)
                .copied();
        }
        NoteZones::new(zones, mics)
    }

    /// Run the note-off steps a pedal release defers, once fired — either
    /// immediately (zero stagger) or from `process_block` once a staggered
    /// entry's delay elapses (audit F14).
    fn fire_deferred_release(
        &mut self,
        note: u8,
        cc1: f32,
        lookahead: usize,
        articulation: ArticulationId,
        velocity: u8,
    ) {
        self.auto_divisi.note_off(note);
        self.fallback.note_off(note);
        self.voice_pool.release_note(note);
        self.legato.note_off(note);
        self.trigger_release_if_available(note, cc1, lookahead, articulation, velocity);
    }

    /// Look up the authored zone beside a note's own velocity layer for the
    /// CC1 dynamic-layer crossfade (audit F6). The primary zone's own `vel`
    /// range is the layer boundary: the next layer is the nearest zone
    /// authoring a velocity past that boundary, found through the same
    /// articulation/mic/note lookup that chose the primary. The search walks
    /// outwards so a hole in the velocity ladder (a missing authored layer)
    /// does not hide a layer that exists beyond it. That reads the bank's
    /// real layer layout — shipped banks author two, three or four uneven
    /// velocity layers — instead of partitioning velocity into a fixed count
    /// of equal slots.
    ///
    /// Each mic position prefers its layer above the note's own, else the one
    /// below; a position whose primary is a borrowed velocity-gap alias has
    /// no authored layer and is skipped. Returns `None` when no loaded
    /// position has a different authored layer next to the note's own, so
    /// single-layer banks behave as before.
    fn find_adjacent_layer_zones(
        &self,
        articulation: ArticulationId,
        note: u8,
        primary: &NoteZones,
        velocity: u8,
    ) -> Option<[Option<Zone>; MAX_MIC_POSITIONS]> {
        let mut adjacent = [None; MAX_MIC_POSITIONS];
        for (mic, layer) in adjacent[..primary.mic_count()].iter_mut().enumerate() {
            let Some(primary_zone) = primary.zone(mic) else {
                continue;
            };
            // A borrowed attack has no authored layer at this velocity; another
            // take in its borrowed band must not become a CC1 blend.
            if self
                .zone_map
                .lookup(articulation, mic as MicId, note, velocity)
                .is_empty()
            {
                continue;
            }
            let mut found = None;
            if primary_zone.vel.hi < 127 {
                for candidate_velocity in (primary_zone.vel.hi + 1)..=127 {
                    found = self.adjacent_zone_at(
                        articulation,
                        mic as MicId,
                        note,
                        primary_zone,
                        candidate_velocity,
                    );
                    if found.is_some() {
                        break;
                    }
                }
            }
            if found.is_none() && primary_zone.vel.lo > 0 {
                for candidate_velocity in (0..primary_zone.vel.lo).rev() {
                    found = self.adjacent_zone_at(
                        articulation,
                        mic as MicId,
                        note,
                        primary_zone,
                        candidate_velocity,
                    );
                    if found.is_some() {
                        break;
                    }
                }
            }
            *layer = found;
        }
        if adjacent.iter().any(Option::is_some) {
            Some(adjacent)
        } else {
            None
        }
    }

    /// The zone at one mic position covering `candidate_velocity` that belongs
    /// to a different authored velocity layer than `primary`. A round-robin
    /// take in the same layer never becomes a CC1 blend.
    fn adjacent_zone_at(
        &self,
        articulation: ArticulationId,
        mic: MicId,
        note: u8,
        primary: &Zone,
        candidate_velocity: u8,
    ) -> Option<Zone> {
        self.zone_map
            .lookup(articulation, mic, note, candidate_velocity)
            .iter()
            .filter_map(|&zone_id| self.zone_map.get_zone(zone_id))
            .find(|zone| {
                !zone.is_release
                    && zone.id != primary.id
                    && zone.vel.contains(candidate_velocity)
                    && (zone.vel.lo != primary.vel.lo || zone.vel.hi != primary.vel.hi)
            })
            .copied()
    }

    /// Attach the velocity-adjacent zones (if any) found by
    /// `find_adjacent_layer_zones` to a freshly triggered voice.
    fn attach_dynamic_layer(
        &mut self,
        voice_idx: usize,
        articulation: ArticulationId,
        note: u8,
        primary: &NoteZones,
        velocity: u8,
    ) {
        self.attach_dynamic_layer_at(voice_idx, articulation, note, primary, velocity);
    }

    /// Re-attach the incoming note's velocity-adjacent zones after a legato
    /// path has reset or cleared the voice's dynamic layer. The incoming
    /// primary is already at the elapsed recording position; each reattached
    /// layer is sought to the same elapsed time through its own sample rate.
    fn reattach_dynamic_layer(
        &mut self,
        voice_idx: usize,
        articulation: ArticulationId,
        note: u8,
        primary: &NoteZones,
        velocity: u8,
    ) {
        self.attach_dynamic_layer_at(voice_idx, articulation, note, primary, velocity);
    }

    fn attach_dynamic_layer_at(
        &mut self,
        voice_idx: usize,
        articulation: ArticulationId,
        note: u8,
        primary: &NoteZones,
        velocity: u8,
    ) {
        self.voice_pool.voices[voice_idx].clear_dynamic_layer();
        let Some(adjacent) = self.find_adjacent_layer_zones(articulation, note, primary, velocity)
        else {
            return;
        };
        let voice = &mut self.voice_pool.voices[voice_idx];
        for (mic, zone) in adjacent.iter().enumerate() {
            if let (Some(zone), Some(primary_zone)) = (zone, primary.zone(mic)) {
                voice.set_dynamic_layer_following_primary(
                    mic,
                    zone,
                    primary_zone,
                    note,
                    &self.sample_pool,
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Map CC1 normalized value (0.0-1.0) to a Dynamic enum.
fn cc1_to_dynamic(cc1: f32) -> Dynamic {
    if cc1 < 0.167 {
        Dynamic::PP
    } else if cc1 < 0.333 {
        Dynamic::P
    } else if cc1 < 0.5 {
        Dynamic::MP
    } else if cc1 < 0.667 {
        Dynamic::MF
    } else if cc1 < 0.833 {
        Dynamic::F
    } else {
        Dynamic::FF
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::{LevainEngine, RetiredBank};
    use crate::levain::humanize::Humanizer;
    use crate::levain::legato::LegatoTransitionStore;
    use crate::levain::types::{
        AdsrParams, CcCurve, Dynamic, HumanizeConfig, KeyRange, LegatoTransition, LoopMode,
        SampleRef, TransitionType, VelRange, Zone, MAX_ARTICULATIONS,
    };
    use crate::levain::voice::crossfade_rate_for;
    use crate::levain::zone::ZoneMap;

    const SAMPLE_RATE: f32 = 48_000.0;
    const SAMPLE_FRAMES: u32 = 4_800;
    /// Sawtooth period in frames — 200 Hz at 48 kHz, and an exact divisor of
    /// `SAMPLE_FRAMES` so the loop point is click-free.
    const PERIOD_FRAMES: u32 = 240;

    /// A Levain engine holding one looped 200 Hz sawtooth zone across the whole
    /// keyboard. Real sample playback, so bend/pressure/timbre are measurable
    /// on the rendered output rather than on the fallback tone.
    fn engine_with_sawtooth_zone() -> LevainEngine {
        engine_with_sawtooth_zone_voices(8)
    }

    fn engine_with_sawtooth_zone_voices(max_voices: usize) -> LevainEngine {
        engine_with_sawtooth_envelope(
            max_voices,
            AdsrParams {
                attack: 0.001,
                decay: 0.001,
                sustain: 1.0,
                release: 0.2,
            },
            SAMPLE_FRAMES,
        )
    }

    /// The same single-zone sawtooth engine with a caller-chosen amplitude
    /// envelope, so the Attack/Release macros have a per-zone ADSR to offset,
    /// and a caller-chosen sample length. A released voice leaves its sustain
    /// loop and plays out what is left of the recording (SFZ `loop_sustain`),
    /// so a fixture that measures the *envelope's* fall has to hold enough
    /// recording for the envelope, not the sample end, to be what ends the
    /// note.
    fn engine_with_sawtooth_envelope(
        max_voices: usize,
        amp_env: AdsrParams,
        frames: u32,
    ) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, max_voices);
        let data: Vec<f32> = (0..frames)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, frames, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        engine.add_zone(Zone {
            id: 0,
            key: KeyRange { lo: 0, hi: 127 },
            vel: VelRange { lo: 0, hi: 127 },
            articulation: 0,
            rr_pos: 0,
            rr_len: 1,
            mic: 0,
            is_release: false,
            sample: SampleRef {
                sample_id,
                root_key: 60,
                tune_cents: 0,
                start: 0,
                end: frames,
                loop_mode: LoopMode::Forward,
                loop_start: 0,
                loop_end: frames,
                loop_crossfade: 0,
            },
            amp_env,
            gain_db: 0.0,
        });
        engine
            .build_zone_map(1, 1)
            .expect("test zone map should build");
        engine
    }

    fn render(engine: &mut LevainEngine, blocks: usize) -> Vec<f32> {
        let mut collected = Vec::with_capacity(blocks * 128);
        let mut left = [0.0f32; 128];
        let mut right = [0.0f32; 128];
        for _ in 0..blocks {
            left.fill(0.0);
            right.fill(0.0);
            engine.process_block(&mut left, &mut right, &[]);
            collected.extend_from_slice(&left);
        }
        collected
    }

    fn render_stereo(engine: &mut LevainEngine, blocks: usize) -> (Vec<f32>, Vec<f32>) {
        let mut left_out = Vec::with_capacity(blocks * 128);
        let mut right_out = Vec::with_capacity(blocks * 128);
        let mut left = [0.0f32; 128];
        let mut right = [0.0f32; 128];
        for _ in 0..blocks {
            left.fill(0.0);
            right.fill(0.0);
            engine.process_block(&mut left, &mut right, &[]);
            left_out.extend_from_slice(&left);
            right_out.extend_from_slice(&right);
        }
        (left_out, right_out)
    }

    fn render_expressive_note(expression: Option<(f32, f32, f32)>) -> Vec<f32> {
        let mut engine = engine_with_sawtooth_zone();
        engine.note_on(60, 100);
        if let Some((bend, pressure, slide)) = expression {
            engine.note_expression(60, 0, bend, pressure, slide);
        }
        render(&mut engine, 24)
    }

    fn zero_crossings(samples: &[f32]) -> usize {
        samples
            .windows(2)
            .filter(|pair| (pair[0] < 0.0) != (pair[1] < 0.0))
            .count()
    }

    fn rms(samples: &[f32]) -> f32 {
        let sum: f32 = samples.iter().map(|value| value * value).sum();
        (sum / samples.len() as f32).sqrt()
    }

    /// Amplitude of one tone in a window holding whole cycles of it.
    fn tone_amplitude(samples: &[f32], hz: f32) -> f32 {
        let omega = std::f32::consts::TAU * hz / SAMPLE_RATE;
        let (mut sine, mut cosine) = (0.0_f32, 0.0_f32);
        for (index, sample) in samples.iter().enumerate() {
            let phase = omega * index as f32;
            sine += sample * phase.sin();
            cosine += sample * phase.cos();
        }
        let magnitude = (sine * sine + cosine * cosine).sqrt();
        2.0 * magnitude / samples.len() as f32
    }

    fn high_band_rms(samples: &[f32]) -> f32 {
        let differences: Vec<f32> = samples.windows(2).map(|pair| pair[1] - pair[0]).collect();
        rms(&differences)
    }

    // ── Macro-mapped Tone / Attack / Release ───────────────────────────────

    /// The share of the rendered energy sitting in the high band. The
    /// first-difference RMS is an HF-weighted measure, and dividing by the
    /// broadband RMS takes the *level* back out of it — so this number moves
    /// only when the spectral balance moves. A tilt that merely made the
    /// instrument louder or quieter would leave it exactly where it was, which
    /// is what makes it a claim about tone rather than about gain.
    fn brightness(samples: &[f32]) -> f32 {
        high_band_rms(samples) / rms(samples)
    }

    fn render_with_tone(tone: Option<f32>) -> Vec<f32> {
        let mut engine = engine_with_sawtooth_zone();
        if let Some(value) = tone {
            engine.set_param("tone", value);
        }
        engine.note_on(60, 100);
        render(&mut engine, 24)
    }

    /// The envelope tests play two octaves above the zone's root key, so the
    /// 200 Hz sawtooth runs at 800 Hz and one cycle is exactly 60 frames. That
    /// is the window the amplitude is measured over: a whole cycle, so each
    /// window's peak is the true amplitude at that instant rather than wherever
    /// the waveform happened to be sitting, and short enough (1.25 ms) that a
    /// 12 ms rise is still resolved to a tenth of itself.
    const ENVELOPE_NOTE: u8 = 84;
    const ENVELOPE_WINDOW: usize = 60;
    /// Two octaves up runs the sample at 4x, and the longest fall these tests
    /// measure is a 0.1 s release stretched fourfold and followed to a tenth
    /// of its held level — about 0.92 s, or 177 k sample frames. An exact
    /// multiple of `PERIOD_FRAMES` so the loop stays click-free while held.
    const ENVELOPE_SAMPLE_FRAMES: u32 = 240 * 833;

    fn window_peaks(samples: &[f32]) -> Vec<f32> {
        samples
            .as_chunks::<ENVELOPE_WINDOW>()
            .0
            .iter()
            .map(|window| {
                window
                    .iter()
                    .fold(0.0_f32, |acc, value| acc.max(value.abs()))
            })
            .collect()
    }

    /// Seconds from note-on until the amplitude first reaches 90% of the level
    /// the note settles at — the envelope's measured rise time.
    fn rise_seconds(samples: &[f32]) -> f32 {
        let peaks = window_peaks(samples);
        let settled = peaks.iter().copied().fold(0.0_f32, f32::max);
        let index = peaks
            .iter()
            .position(|peak| *peak >= settled * 0.9)
            .expect("the note never reached its settled level");
        index as f32 * ENVELOPE_WINDOW as f32 / SAMPLE_RATE
    }

    /// Seconds from note-off until the amplitude falls to a tenth of the level
    /// it was holding — the envelope's measured fall time.
    fn fall_seconds(samples: &[f32]) -> f32 {
        let peaks = window_peaks(samples);
        let held = peaks[0];
        let index = peaks
            .iter()
            .position(|peak| *peak <= held * 0.1)
            .expect("the note never fell to a tenth of its held level");
        index as f32 * ENVELOPE_WINDOW as f32 / SAMPLE_RATE
    }

    fn render_attack(attack: Option<f32>) -> Vec<f32> {
        let mut engine = engine_with_sawtooth_envelope(
            8,
            AdsrParams {
                attack: 0.05,
                decay: 0.001,
                sustain: 1.0,
                release: 0.2,
            },
            ENVELOPE_SAMPLE_FRAMES,
        );
        if let Some(value) = attack {
            engine.set_param("attack", value);
        }
        engine.note_on(ENVELOPE_NOTE, 100);
        render(&mut engine, 96)
    }

    fn render_release(release: Option<f32>) -> Vec<f32> {
        let mut engine = engine_with_sawtooth_envelope(
            8,
            AdsrParams {
                attack: 0.001,
                decay: 0.001,
                sustain: 1.0,
                release: 0.1,
            },
            ENVELOPE_SAMPLE_FRAMES,
        );
        if let Some(value) = release {
            engine.set_param("release", value);
        }
        engine.note_on(ENVELOPE_NOTE, 100);
        render(&mut engine, 8);
        engine.note_off(ENVELOPE_NOTE);
        render(&mut engine, 400)
    }

    #[test]
    fn per_note_articulation_overrides_mutable_device_selection_at_voice_allocation() {
        let mut engine = engine_with_sawtooth_zone();
        engine.set_param("current_articulation", 8.0);

        engine.note_on_with_channel_and_articulation(60, 100, 3, 0);

        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active)
            .expect("the explicitly supported articulation should allocate a voice");
        assert_eq!(voice.articulation, 0);
        assert_eq!(voice.channel, 3);
    }

    #[test]
    fn the_tone_macro_tilts_the_spectrum_and_is_bit_identical_at_centre() {
        let baseline = render_with_tone(None);
        let centre = render_with_tone(Some(0.5));
        let bright = render_with_tone(Some(1.0));
        let dark = render_with_tone(Some(0.0));

        assert_eq!(
            centre, baseline,
            "a centred Tone macro is the patch's own voicing and must render bit-identically"
        );

        let flat = brightness(&baseline[1024..]);
        let raised = brightness(&bright[1024..]);
        let lowered = brightness(&dark[1024..]);

        assert!(
            raised > flat * 1.2,
            "Tone at its bright extreme must shift energy towards the high band: {flat} -> {raised}"
        );
        assert!(
            lowered < flat * 0.8,
            "Tone at its dark extreme must shift energy away from the high band: {flat} -> {lowered}"
        );
    }

    #[test]
    fn the_attack_macro_scales_the_patch_envelope_rise_time() {
        let baseline = render_attack(None);
        let centre = render_attack(Some(0.5));
        let slow = render_attack(Some(1.0));
        let fast = render_attack(Some(0.0));

        assert_eq!(
            centre, baseline,
            "a centred Attack macro must leave the patch's own envelope untouched"
        );

        let patch = rise_seconds(&baseline);
        let slowed = rise_seconds(&slow);
        let quickened = rise_seconds(&fast);

        assert!(
            (3.6..=4.4).contains(&(slowed / patch)),
            "Attack at its slow extreme must stretch the patch's 45 ms rise about fourfold, \
             got {patch} s -> {slowed} s"
        );
        assert!(
            (0.20..=0.30).contains(&(quickened / patch)),
            "Attack at its fast extreme must shorten the patch's 45 ms rise to about a quarter, \
             got {patch} s -> {quickened} s"
        );
    }

    #[test]
    fn the_release_macro_scales_the_patch_envelope_fall_time() {
        let baseline = render_release(None);
        let centre = render_release(Some(0.5));
        let long = render_release(Some(1.0));
        let short = render_release(Some(0.0));

        assert_eq!(
            centre, baseline,
            "a centred Release macro must leave the patch's own envelope untouched"
        );

        let patch = fall_seconds(&baseline);
        let lengthened = fall_seconds(&long);
        let shortened = fall_seconds(&short);

        assert!(
            (3.6..=4.4).contains(&(lengthened / patch)),
            "Release at its long extreme must stretch the patch's fall about fourfold, \
             got {patch} s -> {lengthened} s"
        );
        assert!(
            (0.20..=0.30).contains(&(shortened / patch)),
            "Release at its short extreme must shorten the patch's fall to about a quarter, \
             got {patch} s -> {shortened} s"
        );
    }

    #[test]
    fn the_release_macro_reaches_a_note_that_is_already_held() {
        // Note first, macro second — the order a player produces by holding a
        // chord and then reaching for the knob. A scaling that only landed at
        // trigger time would leave this chord on the patch's own release.
        let mut engine = engine_with_sawtooth_envelope(
            8,
            AdsrParams {
                attack: 0.001,
                decay: 0.001,
                sustain: 1.0,
                release: 0.1,
            },
            ENVELOPE_SAMPLE_FRAMES,
        );
        engine.note_on(ENVELOPE_NOTE, 100);
        render(&mut engine, 8);
        engine.set_param("release", 1.0);
        engine.note_off(ENVELOPE_NOTE);
        let held_through = render(&mut engine, 400);

        let patch = fall_seconds(&render_release(None));
        let lengthened = fall_seconds(&held_through);

        assert!(
            (3.6..=4.4).contains(&(lengthened / patch)),
            "a Release macro moved while the note was sounding must stretch that \
             note's fall, got {patch} s -> {lengthened} s"
        );
    }

    // ── MPE per-note expression (audit MD-2) ───────────────────────────────

    #[test]
    fn per_note_pitch_bend_repitches_sample_playback() {
        let plain = render_expressive_note(None);
        let bent = render_expressive_note(Some((12.0, 0.0, 0.0)));

        let ratio = zero_crossings(&bent[1024..]) as f32 / zero_crossings(&plain[1024..]) as f32;
        assert!(
            (1.8..=2.2).contains(&ratio),
            "a +12 st per-note bend must double sample playback rate, got {ratio}x"
        );
    }

    #[test]
    fn per_note_pressure_raises_the_rendered_level() {
        let plain = render_expressive_note(None);
        let pressed = render_expressive_note(Some((0.0, 1.0, 0.0)));

        let ratio = rms(&pressed[2048..]) / rms(&plain[2048..]);
        assert!(
            (1.8..=2.1).contains(&ratio),
            "full pressure must roughly double the voice gain, got {ratio}x"
        );
    }

    #[test]
    fn per_note_slide_tilts_the_voice_spectrum() {
        let neutral = render_expressive_note(None);
        let bright = render_expressive_note(Some((0.0, 0.0, 1.0)));
        let dark = render_expressive_note(Some((0.0, 0.0, -1.0)));

        let neutral_high = high_band_rms(&neutral[1024..]);
        let bright_high = high_band_rms(&bright[1024..]);
        let dark_high = high_band_rms(&dark[1024..]);

        assert!(
            bright_high > neutral_high * 1.2,
            "positive slide must brighten the voice: {neutral_high} -> {bright_high}"
        );
        assert!(
            dark_high < neutral_high * 0.8,
            "negative slide must darken the voice: {neutral_high} -> {dark_high}"
        );
    }

    #[test]
    fn per_note_expression_only_reaches_the_addressed_note() {
        let mut engine = engine_with_sawtooth_zone();
        engine.note_on(60, 100);
        engine.note_on(67, 100);
        // Address a note that is not sounding — nothing may change.
        engine.note_expression(72, 0, 12.0, 1.0, 1.0);
        let untouched = render(&mut engine, 24);

        let mut reference = engine_with_sawtooth_zone();
        reference.note_on(60, 100);
        reference.note_on(67, 100);
        let baseline = render(&mut reference, 24);

        assert_eq!(
            zero_crossings(&untouched[1024..]),
            zero_crossings(&baseline[1024..]),
            "expression addressed to a silent note must not touch sounding voices"
        );
    }

    // ── Per-note expression targeting (audit MD-2, review round 1) ─────────

    /// Every active voice at `note` as (channel, held, bend semitones).
    fn active_voices_at(engine: &LevainEngine, note: u8) -> Vec<(u8, bool, f32)> {
        engine
            .voice_pool
            .voices
            .iter()
            .filter(|voice| voice.active && voice.note == note)
            .map(|voice| (voice.channel, voice.held, voice.expr_bend_semitones))
            .collect()
    }

    // A cancelled humanized attack has no release tail. Observe the exact
    // note/channel starting before a release fixture claims it is ringing.
    fn render_until_target_attack_starts(engine: &mut LevainEngine, note: u8, channel: u8) {
        let humanize_frames =
            (engine.humanizer.config.timing_max * engine.humanizer.amount * SAMPLE_RATE).ceil()
                as usize;
        let ensemble_frames = engine
            .ensemble_timing
            .onset_delay_samples(note, SAMPLE_RATE) as usize;
        let max_blocks = (humanize_frames + ensemble_frames) / 128 + 2;
        for _ in 0..max_blocks {
            let output = render(engine, 1);
            let started = engine.voice_pool.voices.iter().any(|voice| {
                voice.active
                    && voice.held
                    && voice.note == note
                    && voice.channel == channel
                    && !voice.attack_is_pending()
                    && voice.amp_env.current_level() > 0.0
            });
            if started {
                assert!(output.iter().any(|sample| sample.abs() > 1e-6));
                return;
            }
        }
        panic!("note {note} on channel {channel} never started within its onset bound");
    }

    #[test]
    fn expression_skips_a_still_ringing_voice_at_the_same_pitch() {
        let mut engine = engine_with_sawtooth_zone();
        engine.note_on(60, 100);
        render_until_target_attack_starts(&mut engine, 60, 0);
        engine.note_off(60);
        engine.note_on(60, 100);

        let before = active_voices_at(&engine, 60);
        assert_eq!(
            before.len(),
            2,
            "the release tail and the retrigger must both be active"
        );
        assert_eq!((before[0].1, before[1].1), (false, true));

        engine.note_expression(60, 0, 12.0, 0.0, 0.0);

        assert_eq!(
            active_voices_at(&engine, 60),
            vec![(0, false, 0.0), (0, true, 12.0)],
            "only the held voice may take the bend; the ringing tail keeps its pitch"
        );
    }

    #[test]
    fn expression_addressed_to_another_member_channel_is_ignored() {
        let mut engine = engine_with_sawtooth_zone();
        engine.note_on_with_channel(60, 100, 2);

        // Same pitch, wrong member channel — a note this voice does not own.
        engine.note_expression(60, 3, 12.0, 1.0, 1.0);

        assert_eq!(
            active_voices_at(&engine, 60),
            vec![(2, true, 0.0)],
            "a voice must only take expression addressed to its own channel"
        );

        engine.note_expression(60, 2, 12.0, 0.0, 0.0);
        assert_eq!(active_voices_at(&engine, 60), vec![(2, true, 12.0)]);
    }

    /// Levain collapses a second note-on at a pitch it is already sounding into
    /// a legato transition, so unlike Fermenter it never holds two voices at one
    /// pitch from two member channels — the surviving voice carries the newer
    /// channel. Recorded because it is the reason the cross-channel coexistence
    /// case is untestable here, not because it is desirable.
    #[test]
    fn a_same_pitch_note_on_hands_the_voice_to_the_new_member_channel() {
        let mut engine = engine_with_sawtooth_zone();
        engine.note_on_with_channel(60, 100, 2);
        engine.note_on_with_channel(60, 100, 3);

        let voices = active_voices_at(&engine, 60);
        assert_eq!(voices.len(), 1, "legato collapses the pair into one voice");
        assert_eq!(
            voices[0].0, 3,
            "the surviving voice carries the newer channel"
        );

        engine.note_expression(60, 3, 12.0, 0.0, 0.0);
        assert_eq!(active_voices_at(&engine, 60), vec![(3, true, 12.0)]);
    }

    #[test]
    fn note_off_can_be_narrowed_to_one_member_channel() {
        let mut engine = engine_with_sawtooth_zone();
        // A retrigger over a ringing tail is how Levain ends up with two voices
        // at one pitch; give them distinct channels to narrow against.
        engine.note_on_with_channel(60, 100, 2);
        render_until_target_attack_starts(&mut engine, 60, 2);
        engine.note_off_on_channel(60, 2);
        engine.note_on_with_channel(60, 100, 3);
        render_until_target_attack_starts(&mut engine, 60, 3);

        engine.note_off_on_channel(60, 3);

        let held: Vec<(u8, bool)> = active_voices_at(&engine, 60)
            .into_iter()
            .map(|(channel, held, _)| (channel, held))
            .collect();
        assert_eq!(held, vec![(2, false), (3, false)]);
    }

    #[test]
    fn channel_agnostic_note_off_still_releases_every_voice_at_the_pitch() {
        let mut engine = engine_with_sawtooth_zone();
        engine.note_on_with_channel(60, 100, 2);
        render_until_target_attack_starts(&mut engine, 60, 2);
        engine.note_off(60);
        engine.note_on_with_channel(60, 100, 3);
        render_until_target_attack_starts(&mut engine, 60, 3);

        // Channel-unaware callers (scheduled playback, panic) must not be able
        // to leave a voice hanging.
        engine.note_off(60);

        let held: Vec<bool> = active_voices_at(&engine, 60)
            .into_iter()
            .map(|(_, held, _)| held)
            .collect();
        assert_eq!(held, vec![false, false]);
    }

    #[test]
    fn a_recycled_voice_starts_from_neutral_expression() {
        // One voice only, so the second note-on is guaranteed to steal and
        // re-trigger the very voice that carried the expression. Humanization
        // is off on both engines: its per-note tuning/timing/start offsets
        // are random per note by design, and the second note-on draws a
        // different offset than the baseline's first — this test compares two
        // notes' waveforms, so it must isolate the expression reset it is
        // about from that deliberate variation.
        let mut engine = engine_with_sawtooth_zone_voices(1);
        engine.set_param("humanize", 0.0);
        engine.note_on(60, 100);
        engine.note_expression(60, 0, 12.0, 1.0, 1.0);
        engine.note_off(60);
        engine.note_on(60, 100);
        let recycled = render(&mut engine, 24);

        let mut reference = engine_with_sawtooth_zone_voices(1);
        reference.set_param("humanize", 0.0);
        reference.note_on(60, 100);
        let baseline = render(&mut reference, 24);

        assert_eq!(
            zero_crossings(&recycled[2048..]),
            zero_crossings(&baseline[2048..]),
            "a stolen voice must not inherit the previous note's bend"
        );
        let ratio = rms(&recycled[2048..]) / rms(&baseline[2048..]);
        assert!(
            (0.95..=1.05).contains(&ratio),
            "a stolen voice must not inherit the previous note's pressure, got {ratio}x"
        );
    }

    /// The fallback's arming window, pinned at both ends.
    ///
    /// `clear_zones` is the only writer that arms it and `build_zone_map` the
    /// only one that disarms it, so the tone covers the interval between "a
    /// sample load has begun" and "zones exist" — and nothing wider. A bare
    /// engine is *outside* that window and must render digital silence.
    ///
    /// Arming at construction instead was tried and rejected: it makes an
    /// engine that never began a load sing a sine where the instrument's real
    /// content belongs, which is audible garbage that reads as working. The
    /// two halves are asserted together so neither can be "fixed" alone.
    #[test]
    fn the_fallback_is_armed_by_clear_zones_and_not_by_construction() {
        let mut bare = LevainEngine::new(SAMPLE_RATE, 8);
        bare.note_on(60, 100);
        let bare_level = rms(&render(&mut bare, 24));
        assert_eq!(
            bare_level, 0.0,
            "an engine that never began a sample load rendered RMS {bare_level:e}; \
             if the fallback is now armed at construction, note that a sine tone is \
             not a stand-in for missing sample content"
        );

        let mut loading = LevainEngine::new(SAMPLE_RATE, 8);
        loading.clear_zones();
        loading.note_on(60, 100);
        let loading_level = rms(&render(&mut loading, 24));
        assert!(
            loading_level > 1.0e-3,
            "once a load has begun the fallback must cover it, got RMS {loading_level:e}"
        );
    }

    #[test]
    fn published_sample_banks_are_shared_without_copying_pcm_between_engines() {
        let mut owner = LevainEngine::new(SAMPLE_RATE, 8);
        owner.begin_sample_bank("violin");
        assert_eq!(
            owner.add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE),
            Some(0)
        );
        owner
            .build_zone_map(0, 0)
            .expect("empty test zone map should build");
        assert!(owner.publish_sample_bank("levain-test-shared-bank"));
        assert!(owner.commit_sample_bank());

        let mut follower = LevainEngine::new(SAMPLE_RATE, 8);
        follower.begin_sample_bank("violin");
        assert!(follower.attach_sample_bank("levain-test-shared-bank"));
        follower
            .build_zone_map(0, 0)
            .expect("empty test zone map should build");
        assert!(follower.commit_sample_bank());

        assert!(std::sync::Arc::ptr_eq(
            &owner.sample_pool,
            &follower.sample_pool
        ));
        assert_eq!(owner.sample_bank_bytes(), 64 * std::mem::size_of::<f32>());
        assert_eq!(follower.sample_bank_bytes(), owner.sample_bank_bytes());
        assert_eq!(owner.add_sample(vec![0.5; 64], 64, 1, SAMPLE_RATE), None);

        owner.set_param("master_gain", 0.2);
        assert_eq!(owner.master_gain, 0.2);
        assert_eq!(follower.master_gain, 0.8);
    }

    #[test]
    fn shared_sample_bank_registry_does_not_retain_unused_pcm() {
        {
            let mut owner = LevainEngine::new(SAMPLE_RATE, 8);
            owner.begin_sample_bank("violin");
            owner
                .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
                .expect("test sample should fit the bank");
            assert!(owner.publish_sample_bank("levain-test-weak-bank"));
        }

        let mut fresh = LevainEngine::new(SAMPLE_RATE, 8);
        assert!(!fresh.attach_sample_bank("levain-test-weak-bank"));
        assert_eq!(fresh.sample_bank_bytes(), 0);
    }

    #[test]
    fn a_commit_refuses_while_the_retired_slot_is_occupied_and_leaves_the_bank_staged() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.begin_sample_bank("violin");
        engine
            .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
            .expect("sample should fit the staging bank");
        engine
            .build_zone_map(0, 0)
            .expect("empty test zone map should build");
        // `begin_sample_bank` always empties the slot, so only a bank retired
        // after the begin can occupy it: stand one in directly.
        engine.retired_bank = Some(RetiredBank {
            _zone_map: ZoneMap::new(),
            open_sample: None,
            _zone_tables: None,
            sample_pool: None,
            draining: None,
            _legato_transitions: LegatoTransitionStore::new(),
            _instrument_id: String::new(),
        });
        let sounding_pool = Arc::as_ptr(&engine.sample_pool);

        assert!(!engine.commit_sample_bank());
        assert_eq!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
        assert!(
            engine.pending_sample_bank.is_some(),
            "a refused commit must leave the bank staged"
        );

        assert!(engine.release_retired_bank(1));
        assert!(engine.commit_sample_bank());
        assert_ne!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
    }

    #[test]
    fn retiring_the_sounding_bank_refuses_while_the_retired_slot_is_occupied() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.begin_sample_bank("violin");
        engine
            .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
            .expect("sample should fit the staging bank");
        engine
            .build_zone_map(0, 0)
            .expect("empty test zone map should build");
        assert!(engine.commit_sample_bank());
        assert!(
            engine.has_retired_bank(),
            "the commit retires the placeholder"
        );
        let sounding_pool = Arc::as_ptr(&engine.sample_pool);

        assert!(!engine.retire_sample_bank());
        assert_eq!(
            Arc::as_ptr(&engine.sample_pool),
            sounding_pool,
            "a refused retire must leave the sounding bank in place"
        );

        assert!(engine.release_retired_bank(1));
        assert!(engine.retire_sample_bank());
        assert_ne!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
        assert_eq!(engine.sample_pool.len(), 0);
        assert!(engine.has_retired_bank());
    }

    #[test]
    fn retiring_with_no_sounding_pcm_retires_nothing() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);

        assert!(!engine.retire_sample_bank());
        assert!(!engine.has_retired_bank());
    }

    #[test]
    fn an_abort_with_the_retired_slot_full_frees_the_older_bank_and_retires_the_staged_one() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.begin_sample_bank("violin");
        for _ in 0..3 {
            engine
                .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
                .expect("sample should fit the staging bank");
        }
        // `begin_sample_bank` empties the slot and a commit consumes the staged
        // bank, so only a host that skipped its release can leave one here:
        // stand one in directly, with nothing PCM-sized left to free.
        engine.retired_bank = Some(RetiredBank {
            _zone_map: ZoneMap::new(),
            open_sample: None,
            _zone_tables: None,
            sample_pool: None,
            draining: None,
            _legato_transitions: LegatoTransitionStore::new(),
            _instrument_id: String::new(),
        });

        assert!(engine.abort_sample_bank());

        assert!(engine.pending_sample_bank.is_none());
        let retired = engine
            .retired_bank
            .as_ref()
            .expect("the staged bank should now be retired");
        assert_eq!(
            retired.sample_pool.as_ref().map(|pool| pool.len()),
            Some(3),
            "the slot should hold the staged bank, not the older one"
        );
        assert!(
            !engine.release_retired_bank(1),
            "three staged entries cannot be freed in one single-entry step"
        );
        while !engine.release_retired_bank(1) {}
        assert!(!engine.has_retired_bank());
    }

    #[test]
    fn an_abort_with_nothing_staged_retires_nothing() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);

        assert!(!engine.abort_sample_bank());
        assert!(!engine.has_retired_bank());
    }

    #[test]
    fn attaching_a_shared_bank_refuses_once_the_staged_bank_holds_pcm() {
        let mut owner = LevainEngine::new(SAMPLE_RATE, 8);
        owner.begin_sample_bank("violin");
        owner
            .add_sample(vec![0.25; 64], 64, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        assert!(owner.publish_sample_bank("levain-test-attach-guard-bank"));

        let mut follower = LevainEngine::new(SAMPLE_RATE, 8);
        follower.begin_sample_bank("violin");
        follower
            .add_sample(vec![0.5; 64], 64, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");

        assert!(!follower.attach_sample_bank("levain-test-attach-guard-bank"));
        assert_eq!(
            follower
                .pending_sample_bank
                .as_ref()
                .map(|pending| pending.sample_pool.len()),
            Some(1),
            "a refused attach must leave the staged PCM in place"
        );
    }

    #[test]
    fn rejected_staged_bank_preserves_the_sounding_bank_for_retry() {
        let mut engine = engine_with_sawtooth_zone();
        engine.set_instrument("violin");
        let sounding_pool = Arc::as_ptr(&engine.sample_pool);
        assert!(engine
            .realism
            .iter()
            .all(|realism| realism.is_bowed_string_for_test()));

        engine.begin_sample_bank("trumpet");
        engine
            .add_sample(vec![0.5; 64], 64, 1, SAMPLE_RATE)
            .expect("replacement sample should fit the staging bank");
        assert!(engine.build_zone_map(MAX_ARTICULATIONS + 1, 1).is_err());
        engine.abort_sample_bank();

        assert_eq!(Arc::as_ptr(&engine.sample_pool), sounding_pool);
        assert!(engine
            .realism
            .iter()
            .all(|realism| realism.is_bowed_string_for_test()));
        engine.note_on(60, 100);
        assert!(rms(&render(&mut engine, 24)) > 1.0e-3);
    }

    /// The other half of the contract, so the fix above cannot be "leave the
    /// sine on forever". Once real zones exist the sampler must own the output
    /// and the fallback must be out of the path.
    #[test]
    fn loading_real_zones_takes_the_fallback_tone_back_out_of_the_path() {
        let mut engine = engine_with_sawtooth_zone();
        engine.note_on(60, 100);
        let rendered = render(&mut engine, 24);

        assert!(
            rms(&rendered) > 1.0e-3,
            "the sampler voice must sound once a zone is loaded"
        );
        // Both candidate sources are periodic, so the zero-crossing rate names
        // which one is sounding: the loaded zone is a 200 Hz sawtooth, while
        // the fallback would sing MIDI 60 at ~261.6 Hz. Neither pitch is close
        // to the other's tolerance, so this distinguishes them outright.
        let duration_seconds = 24.0 * 128.0 / SAMPLE_RATE;
        let implied_hz = zero_crossings(&rendered) as f32 / 2.0 / duration_seconds;
        assert!(
            (180.0..=225.0).contains(&implied_hz),
            "the rendered pitch is {implied_hz:.1} Hz. The loaded sawtooth zone \
             is 200 Hz and the fallback sine at MIDI 60 is 261.6 Hz, so this \
             output is not the sampler voice the zone map should have selected."
        );
    }

    // ── Audit #1833: release triggers, CC1 layer crossfade, true legato,
    //    loop-seam crossfade, staggered pedal release ─────────────────────

    fn wide_zone(id: u32, sample_id: u32, vel: VelRange, is_release: bool) -> Zone {
        Zone {
            id,
            key: KeyRange { lo: 0, hi: 127 },
            vel,
            articulation: 0,
            rr_pos: 0,
            rr_len: 1,
            mic: 0,
            is_release,
            sample: SampleRef {
                sample_id,
                root_key: 60,
                tune_cents: 0,
                start: 0,
                end: SAMPLE_FRAMES,
                loop_mode: LoopMode::Forward,
                loop_start: 0,
                loop_end: SAMPLE_FRAMES,
                loop_crossfade: 0,
            },
            amp_env: AdsrParams {
                attack: 0.001,
                decay: 0.001,
                sustain: 1.0,
                release: 0.2,
            },
            gain_db: 0.0,
        }
    }

    fn articulated_wide_zone(
        id: u32,
        sample_id: u32,
        articulation: u16,
        vel: VelRange,
        is_release: bool,
    ) -> Zone {
        let mut zone = wide_zone(id, sample_id, vel, is_release);
        zone.articulation = articulation;
        zone
    }

    /// A two-articulation, one-mic engine over one sawtooth sample. The caller
    /// adds its zones before the map is built for both articulations.
    fn two_articulation_engine(add_zones: impl FnOnce(&mut LevainEngine, u32)) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.set_param("legato_enabled", 0.0);
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        add_zones(&mut engine, sample_id);
        engine
            .build_zone_map(2, 1)
            .expect("test zone map should build");
        engine
    }

    /// `(zone_id, articulation, velocity)` of each active release-trigger voice
    /// at `note`: the un-held voices whose zone is a release zone.
    fn release_trigger_voices(engine: &LevainEngine, note: u8) -> Vec<(u32, u16, u8)> {
        engine
            .voice_pool
            .voices
            .iter()
            .filter(|voice| voice.active && !voice.held && voice.note == note)
            .filter(|voice| {
                engine
                    .zone_map
                    .get_zone(voice.zone_id)
                    .is_some_and(|zone| zone.is_release)
            })
            .map(|voice| (voice.zone_id, voice.articulation, voice.velocity))
            .collect()
    }

    /// F5 — release triggers were computed (`should_trigger`/`release_vol`)
    /// and immediately discarded, so a bank authored with a release-trigger
    /// zone (bow lift, damper noise, key-off breath) never sounded it.
    #[test]
    fn note_off_fires_the_matching_release_trigger_zone() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let full_vel = VelRange { lo: 0, hi: 127 };
        engine.add_zone(wide_zone(0, sample_id, full_vel, false));
        engine.add_zone(wide_zone(1, sample_id, full_vel, true));
        engine.build_zone_map(1, 1).expect("zone map should build");

        engine.note_on(60, 100);
        // Hold long enough that `ReleaseTracker`'s duration scale clears its
        // 0.01 audibility floor at the engine's default CC1 (0.5).
        render(&mut engine, 400);
        let before = engine.active_voice_count();

        engine.note_off(60);

        // The sustain voice's own release tail keeps it active, so a fixed
        // voice count on its own wouldn't distinguish "released" from
        // "released and a new release-trigger voice fired". Comparing
        // against `before` does: a release trigger must add a voice, not
        // just change one already sounding.
        assert_eq!(
            engine.active_voice_count(),
            before + 1,
            "note_off on a held note with an is_release zone available must \
             allocate an additional voice for the release trigger"
        );

        let out = render(&mut engine, 200);
        let energy: f32 = out.iter().map(|s| s * s).sum();
        assert!(
            energy > 1e-4,
            "release trigger must sound audio after note_off, not be immediately silenced"
        );
    }

    /// #8772 — a per-note articulation that differs from the current global
    /// articulation must still select its own release-trigger zone at note-off.
    #[test]
    fn note_off_release_trigger_uses_the_voice_articulation() {
        let mut engine = two_articulation_engine(|engine, sample_id| {
            let full = VelRange { lo: 0, hi: 127 };
            engine.add_zone(articulated_wide_zone(0, sample_id, 0, full, false));
            engine.add_zone(articulated_wide_zone(1, sample_id, 1, full, false));
            engine.add_zone(articulated_wide_zone(2, sample_id, 1, full, true));
        });
        assert_eq!(engine.articulation.current, 0);

        engine.note_on_with_channel_and_articulation(60, 100, 0, 1);
        render(&mut engine, 400);
        let before = engine.active_voice_count();

        engine.note_off(60);

        assert_eq!(
            engine.active_voice_count(),
            before + 1,
            "the held voice's own articulation (1) must supply the release-trigger zone \
             while current_articulation stays 0"
        );
        assert_eq!(
            release_trigger_voices(&engine, 60),
            vec![(2, 1, 100)],
            "the release voice must use articulation 1's release zone and the note's velocity"
        );
    }

    /// #8772 — changing current_articulation after note-on must not redirect
    /// that sounding note's release trigger to the new articulation.
    #[test]
    fn note_off_release_trigger_uses_the_voice_articulation_after_a_switch() {
        let mut engine = two_articulation_engine(|engine, sample_id| {
            let full = VelRange { lo: 0, hi: 127 };
            engine.add_zone(articulated_wide_zone(0, sample_id, 0, full, false));
            engine.add_zone(articulated_wide_zone(1, sample_id, 0, full, true));
            engine.add_zone(articulated_wide_zone(2, sample_id, 1, full, false));
            engine.add_zone(articulated_wide_zone(3, sample_id, 1, full, true));
        });
        engine.set_param("current_articulation", 1.0);
        engine.note_on(60, 100);
        render(&mut engine, 400);

        engine.set_param("current_articulation", 0.0);
        engine.note_off(60);

        assert_eq!(
            release_trigger_voices(&engine, 60),
            vec![(3, 1, 100)],
            "the release trigger must keep using the articulation the sounding voice was \
             played with, not the articulation current at note-off"
        );
    }

    /// #8772 — overlapping same-pitch notes on two channels keep their own
    /// velocity; the narrowed note-off must look up the released voice's layer.
    #[test]
    fn note_off_release_trigger_uses_the_voice_velocity() {
        let mut engine = two_articulation_engine(|engine, sample_id| {
            engine.add_zone(articulated_wide_zone(
                0,
                sample_id,
                0,
                VelRange { lo: 0, hi: 127 },
                false,
            ));
            engine.add_zone(articulated_wide_zone(
                1,
                sample_id,
                1,
                VelRange { lo: 0, hi: 127 },
                false,
            ));
            engine.add_zone(articulated_wide_zone(
                2,
                sample_id,
                1,
                VelRange { lo: 0, hi: 63 },
                true,
            ));
            engine.add_zone(articulated_wide_zone(
                3,
                sample_id,
                1,
                VelRange { lo: 64, hi: 127 },
                true,
            ));
        });
        engine.set_param("current_articulation", 1.0);
        engine.note_on_with_channel_and_articulation(60, 30, 0, 1);
        engine.note_on_with_channel_and_articulation(60, 90, 1, 1);
        render(&mut engine, 400);

        engine.note_off_on_channel(60, 1);

        assert_eq!(
            release_trigger_voices(&engine, 60),
            vec![(3, 1, 90)],
            "the release lookup must use the channel-1 voice's velocity (90), not the \
             lower-velocity channel-0 voice sounding the same pitch"
        );
    }

    /// #8772 — the sustain pedal defers the note-off but must keep the
    /// deferred voice's articulation for the release trigger at pedal-up.
    #[test]
    fn pedal_release_trigger_uses_the_voice_articulation() {
        let mut engine = two_articulation_engine(|engine, sample_id| {
            let full = VelRange { lo: 0, hi: 127 };
            engine.add_zone(articulated_wide_zone(0, sample_id, 0, full, false));
            engine.add_zone(articulated_wide_zone(1, sample_id, 1, full, false));
            engine.add_zone(articulated_wide_zone(2, sample_id, 1, full, true));
        });
        engine.handle_cc(64, 127);
        engine.note_on_with_channel_and_articulation(60, 100, 0, 1);
        render(&mut engine, 400);
        let before = engine.active_voice_count();

        engine.note_off(60);
        assert!(
            release_trigger_voices(&engine, 60).is_empty(),
            "the held pedal must defer the release trigger"
        );
        assert_eq!(engine.active_voice_count(), before);

        engine.handle_cc(64, 0);

        assert_eq!(
            engine.active_voice_count(),
            before + 1,
            "lifting the pedal must fire the deferred note's articulation-1 release trigger \
             while current_articulation stays 0"
        );
        assert_eq!(
            release_trigger_voices(&engine, 60),
            vec![(2, 1, 100)],
            "the deferred release must use the articulation and velocity stored at note-off"
        );
    }

    /// #8772 — a note released under the sustain pedal before its attack has
    /// started still carries that held voice's velocity to the deferred release.
    #[test]
    fn pedal_release_trigger_uses_the_voice_velocity_for_a_pending_attack() {
        let mut engine = two_articulation_engine(|engine, sample_id| {
            engine.add_zone(articulated_wide_zone(
                0,
                sample_id,
                1,
                VelRange { lo: 0, hi: 127 },
                false,
            ));
            engine.add_zone(articulated_wide_zone(
                1,
                sample_id,
                1,
                VelRange { lo: 0, hi: 63 },
                true,
            ));
            engine.add_zone(articulated_wide_zone(
                2,
                sample_id,
                1,
                VelRange { lo: 64, hi: 127 },
                true,
            ));
        });
        engine.set_param("current_articulation", 1.0);
        engine.handle_cc(64, 127);
        engine.note_on_with_channel_and_articulation(60, 30, 0, 1);

        let pending_attack = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 60)
            .expect("the note-on must allocate a held voice");
        assert!(
            pending_attack.attack_is_pending(),
            "the note-on's attack must still be pending before any render"
        );

        engine.set_param("current_articulation", 0.0);
        engine.note_off(60);
        render(&mut engine, 400);
        engine.handle_cc(64, 0);

        assert_eq!(
            release_trigger_voices(&engine, 60),
            vec![(1, 1, 30)],
            "the pending voice's own velocity must select the low release layer, \
             not the default velocity 100"
        );
    }

    /// #8772 — a staggered pedal release carries the deferred voice's
    /// articulation and velocity through the pending queue.
    #[test]
    fn staggered_pedal_release_trigger_uses_the_voice_articulation_and_velocity() {
        let mut engine = two_articulation_engine(|engine, sample_id| {
            engine.add_zone(articulated_wide_zone(
                0,
                sample_id,
                0,
                VelRange { lo: 0, hi: 127 },
                false,
            ));
            engine.add_zone(articulated_wide_zone(
                1,
                sample_id,
                1,
                VelRange { lo: 0, hi: 127 },
                false,
            ));
            engine.add_zone(articulated_wide_zone(
                2,
                sample_id,
                1,
                VelRange { lo: 0, hi: 63 },
                true,
            ));
            engine.add_zone(articulated_wide_zone(
                3,
                sample_id,
                1,
                VelRange { lo: 64, hi: 127 },
                true,
            ));
        });
        engine.handle_cc(64, 127);
        engine.note_on_with_channel_and_articulation(60, 30, 0, 1);
        engine.note_on_with_channel_and_articulation(62, 100, 0, 1);
        engine.note_on_with_channel_and_articulation(62, 30, 1, 1);
        render(&mut engine, 400);
        let held_62_velocities: Vec<u8> = engine
            .voice_pool
            .voices
            .iter()
            .filter(|voice| voice.active && voice.held && voice.note == 62)
            .map(|voice| voice.velocity)
            .collect();
        assert_eq!(
            held_62_velocities,
            vec![100, 30],
            "the channel-0 velocity-100 and channel-1 velocity-30 voices at 62 must both hold"
        );
        engine.note_off(60);
        engine.note_off_on_channel(62, 1);
        assert!(release_trigger_voices(&engine, 60).is_empty());
        assert!(release_trigger_voices(&engine, 62).is_empty());

        engine.handle_cc(64, 0);

        assert_eq!(
            release_trigger_voices(&engine, 60),
            vec![(2, 1, 30)],
            "the first deferred note must use its own articulation and velocity"
        );
        assert!(
            release_trigger_voices(&engine, 62).is_empty(),
            "the later deferred note is still waiting out its stagger"
        );
        render(&mut engine, 20);
        assert_eq!(
            release_trigger_voices(&engine, 62),
            vec![(2, 1, 30)],
            "the staggered note must keep its own articulation and velocity in the queue"
        );
    }

    /// A note whose velocity layers each carry their own tone, so which layer
    /// is sounding reads from the output's frequency content or its level.
    fn velocity_layered_engine(layers: &[(f32, VelRange)]) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.set_param("humanize", 0.0);
        for (index, &(frequency, velocity)) in layers.iter().enumerate() {
            let data: Vec<f32> = (0..SAMPLE_FRAMES)
                .map(|frame| (std::f32::consts::TAU * frequency * frame as f32 / SAMPLE_RATE).sin())
                .collect();
            let sample_id = engine
                .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("test sample should fit the bank");
            engine.add_zone(wide_zone(index as u32, sample_id, velocity, false));
        }
        engine.build_zone_map(1, 1).expect("zone map should build");
        engine
    }

    /// A shipped string sustain shape: two velocity layers at 110 Hz (0-63)
    /// and 440 Hz (64-127) on one note.
    fn two_velocity_layer_engine() -> LevainEngine {
        velocity_layered_engine(&[
            (110.0, VelRange { lo: 0, hi: 63 }),
            (440.0, VelRange { lo: 64, hi: 127 }),
        ])
    }

    /// Drive CC1 to `value` and snap the smoothed position to its S-curved
    /// target, the settled weighting for that CC1. This is the production
    /// reset_cc1_step seam, so the weighting-law tests need not wait out the
    /// crossfade time constant.
    fn settled_cc1(engine: &mut LevainEngine, value: u8) {
        engine.handle_cc(1, value);
        let target = engine.expression.crossfader.cc1_target();
        engine.expression.crossfader.reset_cc1_step(target);
    }

    /// #8774 — a fresh humanized note seeks its CC1 dynamic layer to the
    /// primary's elapsed recording time rather than restarting it at the
    /// layer zone's own start. Both layers stage the same looped waveform,
    /// gain and envelope, so the startup buffer isolates the shared offset.
    #[test]
    fn humanized_fresh_cc1_layer_starts_at_the_primary_recorded_offset() {
        fn humanize_engine(humanize: f32) -> LevainEngine {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.set_param("humanize", humanize);
            engine.set_param("humanize_timing_max_ms", 0.0);
            engine.set_param("humanize_tuning_max_cents", 0.0);
            engine.set_param("humanize_dynamic_max", 0.0);
            engine.set_param("humanize_vibrato_var_max", 0.0);
            engine
        }

        fn sawtooth() -> Vec<f32> {
            (0..SAMPLE_FRAMES)
                .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
                .collect()
        }

        fn add_layer_zones(engine: &mut LevainEngine, primary_sample: u32, layer_sample: u32) {
            engine.add_zone(wide_zone(
                0,
                primary_sample,
                VelRange { lo: 0, hi: 63 },
                false,
            ));
            engine.add_zone(wide_zone(
                1,
                layer_sample,
                VelRange { lo: 64, hi: 127 },
                false,
            ));
            engine.build_zone_map(1, 1).expect("zone map should build");
        }

        fn layered_engine(humanize: f32) -> LevainEngine {
            let mut engine = humanize_engine(humanize);
            let primary_sample = engine
                .add_sample(sawtooth(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("test sample should fit the bank");
            let layer_sample = engine
                .add_sample(sawtooth(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("test sample should fit the bank");
            assert_eq!(
                (primary_sample, layer_sample),
                (0, 1),
                "the two zones stage their waveforms as separate samples"
            );
            add_layer_zones(&mut engine, primary_sample, layer_sample);
            engine
        }

        struct Startup {
            output: Vec<f32>,
            primary_start: u32,
            primary_position: f64,
            layer_start: u32,
            layer_position: f64,
        }

        fn startup(humanize: f32, cc1: u8) -> Startup {
            let mut engine = layered_engine(humanize);
            settled_cc1(&mut engine, cc1);
            engine.note_on(60, 32);
            let voice = engine
                .voice_pool
                .voices
                .iter()
                .find(|voice| voice.active && voice.held)
                .expect("the note triggers a voice");
            assert_eq!(
                voice.zone_id, 0,
                "velocity 32 selects the lower primary zone"
            );
            assert!(voice.layer_active, "the CC1 layer must be attached");
            assert!(
                voice.layer_secondary[0].active,
                "the CC1 layer stream must be active"
            );
            assert_eq!(
                voice.layer_secondary[0].sample_id, 1,
                "the adjacent CC1 layer uses its own staged waveform"
            );
            let primary_start = voice.playback[0].start;
            let primary_position = voice.playback[0].position;
            let layer_start = voice.layer_secondary[0].start;
            let layer_position = voice.layer_secondary[0].position;
            Startup {
                output: render(&mut engine, 8),
                primary_start,
                primary_position,
                layer_start,
                layer_position,
            }
        }

        fn first_mismatch(primary: &[f32], layer: &[f32]) -> Option<(usize, f32, f32)> {
            primary
                .iter()
                .zip(layer)
                .enumerate()
                .find_map(|(frame, (primary, layer))| {
                    (primary != layer).then_some((frame, *primary, *layer))
                })
        }

        let mut expected_humanizer = Humanizer::new(HumanizeConfig::default());
        expected_humanizer.set_amount(1.0);
        let expected = expected_humanizer.generate();
        let expected_offset = f64::from(expected.start_offset);
        assert!(
            expected_offset > 0.0,
            "the default seed must produce a live start offset for this fixture"
        );

        let humanized_primary = startup(1.0, 0);
        let humanized_layer = startup(1.0, 127);
        let mismatch = first_mismatch(&humanized_primary.output, &humanized_layer.output);
        assert!(
            mismatch.is_none(),
            "humanize=1 CC1 127 layer-only startup must match the CC1 0 primary-only \
             startup at the shared recorded offset: first mismatch {mismatch:?}; primary \
             position {} (start {}), layer position {} (start {}), expected offset {expected_offset}",
            humanized_primary.primary_position,
            humanized_primary.primary_start,
            humanized_layer.layer_position,
            humanized_layer.layer_start
        );
        assert_eq!(
            humanized_primary.primary_position,
            f64::from(humanized_primary.primary_start) + expected_offset,
            "the primary starts at its recorded offset"
        );
        assert_eq!(
            humanized_layer.layer_position,
            f64::from(humanized_layer.layer_start) + expected_offset,
            "the layer starts at the same recorded offset"
        );

        let plain_primary = startup(0.0, 0);
        let plain_layer = startup(0.0, 127);
        assert_eq!(
            plain_primary.primary_position,
            f64::from(plain_primary.primary_start),
            "with humanize off the primary starts at its own sample.start"
        );
        assert_eq!(
            plain_layer.layer_position,
            f64::from(plain_layer.layer_start),
            "with humanize off the layer starts at its own sample.start"
        );
        assert_eq!(plain_layer.layer_start, 0);
        let mismatch = first_mismatch(&plain_primary.output, &plain_layer.output);
        assert!(
            mismatch.is_none(),
            "humanize=0 CC1 127 layer-only startup must match the CC1 0 primary-only \
             startup at the layer's own sample.start: first mismatch {mismatch:?}"
        );
        assert!(
            humanized_primary.output != plain_primary.output,
            "fixture sanity: humanize=1 primary startup must differ from humanize=0"
        );

        let mut decoded_rate = humanize_engine(1.0);
        let primary_sample = decoded_rate
            .add_sample(sawtooth(), SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let layer_sample = decoded_rate
            .add_sample(sawtooth(), SAMPLE_FRAMES, 1, 24_000.0)
            .expect("test sample should fit the bank");
        add_layer_zones(&mut decoded_rate, primary_sample, layer_sample);
        settled_cc1(&mut decoded_rate, 127);
        decoded_rate.note_on(60, 32);
        let voice = decoded_rate
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the humanized note triggers a voice");
        assert!(
            voice.layer_active,
            "the decoded-rate layer must be attached"
        );
        assert!(
            voice.layer_secondary[0].active,
            "the decoded-rate layer stream must be active"
        );
        let primary = &voice.playback[0];
        assert_eq!(
            primary.position,
            f64::from(primary.start) + expected_offset,
            "the primary keeps its 48 kHz recorded offset"
        );
        let layer = &voice.layer_secondary[0];
        let expected_layer_position =
            f64::from(layer.start) + expected_offset * 24_000.0 / f64::from(SAMPLE_RATE);
        assert!(
            (layer.position - expected_layer_position).abs() < 1e-9,
            "the 24 kHz layer must follow the same elapsed time: expected \
             {expected_layer_position}, got {}",
            layer.position
        );
    }

    /// F6 — the CC1 mod wheel crossfades a note's velocity layer toward its
    /// adjacent one. The old evidence compared zero-crossing rates only at
    /// CC1's default midpoint; it never checked an end or a sweep, so the
    /// hard-coded three-slot window could zero both attached layers outside
    /// the slots the note happened to own.
    #[test]
    fn cc1_dynamic_layer_sweep_traverses_the_velocity_adjacent_zones() {
        fn single_zone_engine(freq_hz: f32) -> LevainEngine {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.set_param("humanize", 0.0);
            let data: Vec<f32> = (0..SAMPLE_FRAMES)
                .map(|frame| (std::f32::consts::TAU * freq_hz * frame as f32 / SAMPLE_RATE).sin())
                .collect();
            let sample_id = engine
                .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("test sample should fit the bank");
            engine.add_zone(wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false));
            engine.build_zone_map(1, 1).expect("zone map should build");
            engine
        }

        let mut low_only = single_zone_engine(110.0);
        low_only.note_on(60, 32);
        render(&mut low_only, 400);
        let low_crossings = zero_crossings(&render(&mut low_only, 24));

        let mut high_only = single_zone_engine(440.0);
        high_only.note_on(60, 32);
        render(&mut high_only, 400);
        let high_crossings = zero_crossings(&render(&mut high_only, 24));
        assert!(
            low_crossings < high_crossings,
            "test fixture sanity: the reference tones must differ in zero-crossing \
             rate, got low {low_crossings} vs high {high_crossings}"
        );

        let crossings_at = |cc1: u8| {
            let mut engine = two_velocity_layer_engine();
            settled_cc1(&mut engine, cc1);
            engine.note_on(60, 32);
            zero_crossings(&render(&mut engine, 24))
        };
        let at_min = crossings_at(0);
        let at_max = crossings_at(127);

        assert!(
            (at_min as i64 - low_crossings as i64).abs() <= 2,
            "CC1 0 must leave the soft-velocity note on its lower layer: \
             low-only {low_crossings}, CC1 0 {at_min}"
        );
        assert!(
            (at_max as i64 - high_crossings as i64).abs() <= 2,
            "CC1 127 must move it to the adjacent higher layer: \
             high-only {high_crossings}, CC1 127 {at_max}"
        );
    }

    /// Every shipped bank's layers are uneven (two 0-63/64-127 string layers,
    /// three 0-41/42-84/85-127 woodwind layers, four horn layers), and CC1
    /// must never zero both attached layer streams. The old weight window
    /// belonged to a hard-coded three-slot partition while the note's pair
    /// came from velocity: CC1 0 and 127 silenced every layered velocity, and
    /// 82/94 silenced a soft note (Glass Canopy's CC1 row steps through
    /// 28, 52, 72, 94, 82, 38, 20).
    #[test]
    fn cc1_dynamic_layer_sweep_keeps_a_held_two_layer_note_audible() {
        const CC1_VALUES: [u8; 10] = [0, 20, 28, 38, 52, 64, 72, 82, 94, 127];
        // The two zones' velocities, including Glass Canopy's 58/62/66/70.
        const VELOCITIES: [u8; 6] = [32, 58, 62, 66, 70, 100];

        for velocity in VELOCITIES {
            for cc1 in CC1_VALUES {
                let mut engine = two_velocity_layer_engine();
                settled_cc1(&mut engine, cc1);
                engine.note_on(60, velocity);

                let voice = engine
                    .voice_pool
                    .voices
                    .iter()
                    .find(|voice| voice.active)
                    .expect("the note triggers a voice");
                assert_eq!(
                    voice.zone_id,
                    if velocity < 64 { 0 } else { 1 },
                    "velocity {velocity} must still select its authored velocity zone"
                );
                assert_eq!(voice.velocity, velocity);

                let rendered = render(&mut engine, 24);
                let crossings = zero_crossings(&rendered);
                if cc1 == 0 {
                    assert!(
                        crossings <= 24,
                        "velocity {velocity} at CC1 0 must sound the attached lower layer, \
                         got {crossings} zero crossings (440 Hz is about 56)"
                    );
                }
                if cc1 == 127 {
                    assert!(
                        crossings >= 40,
                        "velocity {velocity} at CC1 127 must reach the attached top layer, \
                         got {crossings} zero crossings (110 Hz is about 14)"
                    );
                }
                for (window, samples) in rendered.as_chunks::<480>().0.iter().enumerate() {
                    let level = rms(samples);
                    assert!(
                        level > 1e-3,
                        "velocity {velocity} at CC1 {cc1} fell silent in window {window} \
                         (rms {level}); a held note must stay audible across the whole \
                         CC1 range"
                    );
                }
            }
        }
    }

    /// CC1 moving on a held note must crossfade, not gate. Step through Glass
    /// Canopy's whole CC1 timeline and require every window of the held note
    /// to stay audible.
    #[test]
    fn cc1_steps_on_a_held_two_layer_note_never_drop_to_silence() {
        let mut engine = two_velocity_layer_engine();
        settled_cc1(&mut engine, 28);
        engine.note_on(60, 58);

        for cc1 in [28, 52, 72, 94, 82, 38, 20, 127, 0, 72] {
            settled_cc1(&mut engine, cc1);
            let rendered = render(&mut engine, 24);
            for (window, samples) in rendered.as_chunks::<480>().0.iter().enumerate() {
                let level = rms(samples);
                assert!(
                    level > 1e-3,
                    "the held note fell silent in window {window} after a CC1 step to \
                     {cc1} (rms {level})"
                );
            }
        }
    }

    /// Render `total` frames as `block`-sized `process_block` calls (the
    /// unsegmented/native cadence).
    fn render_frames_in_blocks(engine: &mut LevainEngine, total: usize, block: usize) {
        let mut left = [0.0_f32; 1024];
        let mut right = [0.0_f32; 1024];
        let mut remaining = total;
        while remaining > 0 {
            let frames = block.min(remaining);
            left[..frames].fill(0.0);
            right[..frames].fill(0.0);
            engine.process_block(&mut left[..frames], &mut right[..frames], &[]);
            remaining -= frames;
        }
    }

    #[test]
    fn crossfade_time_preserves_settled_held_note_layers() {
        for cc1 in [0, 127] {
            let mut changed = two_velocity_layer_engine();
            let mut control = two_velocity_layer_engine();
            for engine in [&mut changed, &mut control] {
                engine.set_param("expression_dynamic_crossfade_time", 0.1);
                engine.handle_cc(1, cc1);
                render_frames_in_blocks(engine, 48_000, 128);
                engine.note_on(60, 32);
                render(engine, 75);
            }
            let before = changed.expression.crossfader.current_cc1();
            changed.set_param("expression_dynamic_crossfade_time", 0.2);
            assert_eq!(changed.expression.crossfader.current_cc1(), before);
            assert_eq!(
                changed.expression.crossfader.cc1_target(),
                control.expression.crossfader.cc1_target()
            );
            let actual = render(&mut changed, 75);
            let expected = render(&mut control, 75);
            assert_eq!(changed.active_voice_count(), 1);
            assert!(rms(&actual) > 1e-3);
            let error: f32 = actual
                .iter()
                .zip(&expected)
                .map(|(a, b)| (a - b).abs())
                .fold(0.0, f32::max);
            assert!(
                error < 1e-4,
                "held layer changed at CC1 {cc1}: peak error {error}"
            );
        }
    }

    #[test]
    fn crossfade_time_preserves_inflight_target_and_uses_new_time_constant() {
        for block in [64, 128, 512] {
            for repeat in [false, true] {
                let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
                engine.expression.crossfader.curve = CcCurve::Linear;
                engine.handle_cc(1, 0);
                render_frames_in_blocks(&mut engine, 48_000, block);
                engine.handle_cc(1, 127);
                render_frames_in_blocks(&mut engine, 4_800, block);
                let before = engine.expression.crossfader.current_cc1();
                assert!(before > 0.6 && before < 0.65, "initial step: {before}");
                engine.set_param("expression_dynamic_crossfade_time", 0.2);
                assert_eq!(engine.expression.crossfader.current_cc1(), before);
                assert_eq!(engine.expression.crossfader.cc1_target(), 1.0);
                assert!(matches!(
                    engine.expression.crossfader.curve,
                    CcCurve::Linear
                ));
                let mut remaining = 9_600;
                while remaining > 0 {
                    let frames = block.min(remaining);
                    if repeat {
                        engine.set_param("expression_dynamic_crossfade_time", 0.2);
                    }
                    render_frames_in_blocks(&mut engine, frames, block);
                    remaining -= frames;
                }
                let expected = 1.0 - (1.0 - before) * (-1.0_f32).exp();
                let actual = engine.expression.crossfader.current_cc1();
                assert!(
                    (actual - expected).abs() < 1e-4,
                    "block {block}, repeat {repeat}: {actual} vs {expected}"
                );
            }
        }
    }

    /// Drive a 512-frame timeline that steps CC1 and CC11 at `change_frame`,
    /// in whole `quantum`-sized quanta through the segmented span API. The
    /// target change lands at the span boundary inside the quantum that
    /// contains `change_frame`.
    fn mid_quantum_timeline_state(quantum: usize, change_frame: usize) -> (f32, f32) {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.handle_cc(1, 127);
        engine.expression.crossfader.reset_cc1_step(0.0);
        let mut left = [0.0_f32; 512];
        let mut right = [0.0_f32; 512];
        let mut at = 0usize;
        while at < 512 {
            assert!(engine.begin_render_quantum(quantum));
            let end = at + quantum;
            let split = if at < change_frame && change_frame < end {
                change_frame
            } else {
                end
            };
            let first = split - at;
            if first > 0 {
                assert!(engine.process_render_span(&mut left[..first], &mut right[..first]));
            }
            if split == change_frame {
                engine.handle_cc(1, 0);
                engine.handle_cc(11, 0);
                let rest = end - split;
                if rest > 0 {
                    assert!(engine.process_render_span(&mut left[..rest], &mut right[..rest]));
                }
            }
            at = end;
        }
        (
            engine.expression.crossfader.current_cc1(),
            engine.expression.cc11_gain.current,
        )
    }

    /// CC11 has a declared 0.02 s one-pole time constant. One tau after a
    /// 127→0 step the gain is e^-1; 0.1 s (five tau) leaves e^-5. The old
    /// once-per-quantum tick took 0.1 % per 128-frame quantum instead.
    #[test]
    fn cc11_expression_smoothing_follows_its_declared_seconds() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.handle_cc(11, 0);
        render_frames_in_blocks(&mut engine, 960, 960);
        let after_one_tau = engine.expression.cc11_gain.current;
        assert!(
            (after_one_tau - (-1.0_f32).exp()).abs() < 1e-4,
            "after one 0.02 s tau the CC11 gain must be e^-1, got {after_one_tau}"
        );

        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.handle_cc(11, 0);
        render_frames_in_blocks(&mut engine, 4800, 128);
        let after_five_taus = engine.expression.cc11_gain.current;
        assert!(
            (after_five_taus - (-5.0_f32).exp()).abs() < 1e-4,
            "after 0.1 s (five 0.02 s taus) CC11 127→0 must be e^-5, got {after_five_taus}"
        );
    }

    /// CC1 has a declared 0.1 s dynamic-crossfade time constant. One tau
    /// after a step from the default 0.5 the smoothed position is 63.2 % of
    /// the way to the S-curved target, and the equal-power layer weights
    /// must follow that smoothed position.
    #[test]
    fn cc1_crossfade_smoothing_follows_its_declared_seconds() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.handle_cc(1, 127);
        render_frames_in_blocks(&mut engine, 4800, 128);
        let cc1 = engine.expression.crossfader.current_cc1();
        let expected = 0.5 + 0.5 * (1.0 - (-1.0_f32).exp());
        assert!(
            (cc1 - expected).abs() < 1e-3,
            "after one 0.1 s tau CC1 must be 63.2 % of its step, expected {expected}, got {cc1}"
        );
        let (primary, secondary) =
            crate::levain::expression::dynamic_layer_gains(cc1, 31.5 / 127.0, 95.5 / 127.0);
        assert!(
            (primary * primary + secondary * secondary - 1.0).abs() < 1e-4,
            "the weights must stay equal-power: {primary}, {secondary}"
        );
        assert!(
            (secondary - (cc1 * std::f32::consts::FRAC_PI_2).sin()).abs() < 1e-4,
            "the higher layer's weight must follow the smoothed CC1: {secondary} at {cc1}"
        );
    }

    /// The same elapsed time must leave the same smoother state whether it
    /// was rendered as 64-, 128- or 512-frame blocks (or as those segmented
    /// quantum sizes).
    #[test]
    fn smoother_state_is_the_same_for_64_128_and_512_frame_spans() {
        fn state_after_blocks(block: usize) -> (f32, f32) {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.handle_cc(1, 127);
            engine.handle_cc(11, 0);
            render_frames_in_blocks(&mut engine, 4608, block);
            (
                engine.expression.crossfader.current_cc1(),
                engine.expression.cc11_gain.current,
            )
        }
        fn state_after_quanta(quantum: usize) -> (f32, f32) {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.handle_cc(1, 127);
            engine.handle_cc(11, 0);
            let mut left = [0.0_f32; 512];
            let mut right = [0.0_f32; 512];
            let mut rendered = 0usize;
            while rendered < 4608 {
                assert!(engine.begin_render_quantum(quantum));
                assert!(engine.process_render_span(&mut left[..quantum], &mut right[..quantum]));
                rendered += quantum;
            }
            (
                engine.expression.crossfader.current_cc1(),
                engine.expression.cc11_gain.current,
            )
        }

        let expected_cc1 = 0.5 + 0.5 * (1.0 - (-(4608.0_f32) / 4800.0).exp());
        let expected_cc11 = (-(4608.0_f32) / 960.0).exp();
        let after_64 = state_after_blocks(64);
        for span in [64usize, 128, 512] {
            for (label, state) in [
                ("process_block", state_after_blocks(span)),
                ("segmented", state_after_quanta(span)),
            ] {
                assert!(
                    (state.0 - after_64.0).abs() < 1e-4,
                    "{label} {span}-frame spans: CC1 state {} differs from 64-frame spans {}",
                    state.0,
                    after_64.0
                );
                assert!(
                    (state.1 - after_64.1).abs() < 1e-4,
                    "{label} {span}-frame spans: CC11 state {} differs from 64-frame spans {}",
                    state.1,
                    after_64.1
                );
                assert!((state.0 - expected_cc1).abs() < 1e-3);
                assert!((state.1 - expected_cc11).abs() < 1e-4);
            }
        }
        assert!((after_64.0 - expected_cc1).abs() < 1e-3);
        assert!((after_64.1 - expected_cc11).abs() < 1e-4);
    }

    /// A target change in the middle of a quantum advances from the state
    /// the elapsed frames already reached: 100 frames toward the old target,
    /// then 412 toward the new one. It must not replay the quantum from its
    /// start, and it must give the same state at every quantum size. Frame
    /// 100 is interior to 64-, 128-, 256- and 512-frame quanta, so every size
    /// takes the mid-quantum anchor branch.
    #[test]
    fn mid_quantum_cc_changes_advance_over_elapsed_frames_once() {
        let change_frame = 100usize;
        let before = (-(change_frame as f32) / 4800.0).exp();
        let after = (-((512 - change_frame) as f32) / 4800.0).exp();
        let expected_cc1 = (1.0 - before) * after;
        let expected_cc11 = (-((512 - change_frame) as f32) / 960.0).exp();

        let state_512 = mid_quantum_timeline_state(512, change_frame);
        assert!(
            (state_512.0 - expected_cc1).abs() < 1e-4,
            "mid-quantum CC1 step must continue from the elapsed state: expected \
             {expected_cc1}, got {}",
            state_512.0
        );
        assert!(
            (state_512.1 - expected_cc11).abs() < 1e-4,
            "mid-quantum CC11 step must continue from the elapsed state: expected \
             {expected_cc11}, got {}",
            state_512.1
        );
        for quantum in [64usize, 128, 256] {
            let state = mid_quantum_timeline_state(quantum, change_frame);
            assert!(
                (state.0 - state_512.0).abs() < 1e-4,
                "CC1 after the same mid-timeline change differs between {quantum}-frame and \
                 512-frame quanta: {} vs {}",
                state.0,
                state_512.0
            );
            assert!(
                (state.1 - state_512.1).abs() < 1e-4,
                "CC11 after the same mid-timeline change differs between {quantum}-frame and \
                 512-frame quanta: {} vs {}",
                state.1,
                state_512.1
            );
        }
    }

    /// Several target changes inside one quantum must telescope: the same
    /// timeline driven as aligned `process_block` spans gives the same state.
    #[test]
    fn repeated_mid_quantum_cc_changes_keep_the_elapsed_time_state() {
        let mut segmented = LevainEngine::new(SAMPLE_RATE, 8);
        segmented.handle_cc(1, 127);
        segmented.expression.crossfader.reset_cc1_step(0.0);
        assert!(segmented.begin_render_quantum(512));
        let mut left = [0.0_f32; 512];
        let mut right = [0.0_f32; 512];
        let mut rendered = 0usize;
        for (span, cc1, cc11) in [
            (100usize, None, None),
            (100, Some(0), Some(0)),
            (100, Some(127), Some(127)),
            (100, Some(0), Some(0)),
            (112, None, None),
        ] {
            if let Some(value) = cc1 {
                segmented.handle_cc(1, value);
            }
            if let Some(value) = cc11 {
                segmented.handle_cc(11, value);
            }
            assert!(segmented.process_render_span(
                &mut left[rendered..rendered + span],
                &mut right[rendered..rendered + span]
            ));
            rendered += span;
        }
        assert_eq!(rendered, 512);

        let mut blocks = LevainEngine::new(SAMPLE_RATE, 8);
        blocks.handle_cc(1, 127);
        blocks.expression.crossfader.reset_cc1_step(0.0);
        let mut offset = 0usize;
        for (span, cc1, cc11) in [
            (100usize, None, None),
            (100, Some(0), Some(0)),
            (100, Some(127), Some(127)),
            (100, Some(0), Some(0)),
            (112, None, None),
        ] {
            if let Some(value) = cc1 {
                blocks.handle_cc(1, value);
            }
            if let Some(value) = cc11 {
                blocks.handle_cc(11, value);
            }
            blocks.process_block(
                &mut left[offset..offset + span],
                &mut right[offset..offset + span],
                &[],
            );
            offset += span;
        }
        assert_eq!(offset, 512);

        let segmented_state = (
            segmented.expression.crossfader.current_cc1(),
            segmented.expression.cc11_gain.current,
        );
        let block_state = (
            blocks.expression.crossfader.current_cc1(),
            blocks.expression.cc11_gain.current,
        );
        assert!(
            (segmented_state.0 - block_state.0).abs() < 1e-4,
            "three CC1 changes in one 512 quantum must telescope to the aligned-block state:              {} vs {}",
            segmented_state.0,
            block_state.0
        );
        assert!(
            (segmented_state.1 - block_state.1).abs() < 1e-4,
            "three CC11 changes in one 512 quantum must telescope to the aligned-block state:              {} vs {}",
            segmented_state.1,
            block_state.1
        );
    }

    /// Matches the #8250 contract: unrelated event spans add no smoothing
    /// step and repeating the same CC11 value is not an extra change. The
    /// quantum still advances its whole 128 frames (tau 0.02 s → e^-128/960).
    #[test]
    fn unrelated_spans_and_identical_cc_repeats_add_no_smoothing_step() {
        fn state_after(spans: &[(usize, bool)]) -> f32 {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.handle_cc(11, 0);
            assert!(engine.begin_render_quantum(128));
            let mut left = [0.0_f32; 128];
            let mut right = [0.0_f32; 128];
            for &(span, repeat) in spans {
                if repeat {
                    engine.handle_cc(11, 0);
                }
                assert!(engine.process_render_span(&mut left[..span], &mut right[..span]));
            }
            engine.expression.cc11_gain.current
        }

        let expected = (-(128.0_f32) / 960.0).exp();
        let whole = state_after(&[(128, false)]);
        let split = state_after(&[(1, false), (63, false), (63, false), (1, false)]);
        let repeated = state_after(&[(71, false), (36, true), (21, false)]);
        assert!(
            (whole - expected).abs() < 1e-4,
            "one 128-frame quantum advances the 0.02 s tau by its frames: expected              {expected}, got {whole}"
        );
        assert!(
            (split - whole).abs() < 1e-4,
            "unrelated spans must not change the CC11 state: {split} vs {whole}"
        );
        assert!(
            (repeated - whole).abs() < 1e-4,
            "an identical CC11 repeat must not add a smoothing step: {repeated} vs {whole}"
        );
    }

    /// The faster smoothing must still drive the #8756 equal-power layer
    /// blend: a CC1 0→127 step on a held soft note moves its tone from the
    /// 110 Hz primary layer toward its attached 440 Hz layer at the declared
    /// 0.1 s rate.
    #[test]
    fn cc1_smoothing_step_still_drives_the_equal_power_layer_blend() {
        let mut engine = two_velocity_layer_engine();
        settled_cc1(&mut engine, 0);
        engine.note_on(60, 58);
        engine.handle_cc(1, 127);
        render_frames_in_blocks(&mut engine, 4800, 128);
        let current = engine.expression.crossfader.current_cc1();
        let (_, high_weight) =
            crate::levain::expression::dynamic_layer_gains(current, 31.5 / 127.0, 95.5 / 127.0);
        assert!(
            (high_weight - (current * std::f32::consts::FRAC_PI_2).sin()).abs() < 1e-4,
            "the attached higher layer's weight must follow the smoothed CC1 {current}, \
             got {high_weight}"
        );

        let blended = render(&mut engine, 30);
        let low = tone_amplitude(&blended, 110.0);
        let high = tone_amplitude(&blended, 440.0);
        assert!(
            high > 1.5 * low,
            "after the 0.1 s step the higher layer must carry the blend, got 110 Hz {low} \
             and 440 Hz {high}"
        );
    }

    /// A held note at an interior CC1 must carry both attached layer streams.
    /// A switch at the midpoint (all of one layer, none of the other) would
    /// keep the endpoints and every RMS check above green.
    #[test]
    fn cc1_midpoint_blends_both_velocity_layers_at_the_engine_output() {
        let mut engine = two_velocity_layer_engine();
        settled_cc1(&mut engine, 64);
        engine.note_on(60, 32);
        let rendered = render(&mut engine, 50);
        let window = &rendered[1600..];
        let low = tone_amplitude(window, 110.0);
        let high = tone_amplitude(window, 440.0);
        assert!(
            low > 0.02 && high > 0.02,
            "CC1 64 must blend both attached layers, got 110 Hz {low} and 440 Hz {high}"
        );
        assert!(
            low.min(high) > 0.25 * low.max(high),
            "CC1 64 must blend both layers by an equal-power curve, not switch: \
             110 Hz {low}, 440 Hz {high}"
        );
    }

    /// Clarinet sustain authors 0-41 / 42-84 / 85-127 layers. A velocity-20
    /// note's pair is the 0-41 layer it selected and the 42-84 neighbour; the
    /// 85-127 layer is not attached. CC1 must blend the pair across its whole
    /// range without muting the velocity-selected layer at the default CC1.
    #[test]
    fn cc1_blends_uneven_three_layer_boundaries_and_keeps_velocity_content() {
        let layers = [
            (110.0, VelRange { lo: 0, hi: 41 }),
            (440.0, VelRange { lo: 42, hi: 84 }),
            (880.0, VelRange { lo: 85, hi: 127 }),
        ];

        let mut soft = velocity_layered_engine(&layers);
        settled_cc1(&mut soft, 64);
        soft.note_on(60, 20);
        let rendered = render(&mut soft, 50);
        let window = &rendered[1600..];
        let low = tone_amplitude(window, 110.0);
        let mid = tone_amplitude(window, 440.0);
        let top = tone_amplitude(window, 880.0);
        assert!(
            low > 0.02 && mid > 0.02,
            "a velocity-20 clarinet note at CC1 64 must blend the 0-41 layer it \
             selected with its 42-84 neighbour: 110 Hz {low}, 440 Hz {mid}"
        );
        assert!(
            top < low.min(mid),
            "the unattached 85-127 layer must not sound: 880 Hz {top}"
        );

        let mut middle_high = velocity_layered_engine(&layers);
        settled_cc1(&mut middle_high, 127);
        middle_high.note_on(60, 60);
        let rendered = render(&mut middle_high, 50);
        let window = &rendered[1600..];
        let mid = tone_amplitude(window, 440.0);
        let top = tone_amplitude(window, 880.0);
        assert!(
            top > 0.02 && top > 4.0 * mid,
            "a velocity-60 note at CC1 127 must reach the 85-127 top layer \
             across the uneven 84/85 boundary: 440 Hz {mid}, 880 Hz {top}"
        );
    }

    /// Horn sustain authors 0-31 / 32-63 / 64-94 / 95-127 layers. A
    /// velocity-100 note attaches its 95-127 primary and the 64-94 neighbour;
    /// CC1 64 must blend both, not leave the note clamped to one layer.
    #[test]
    fn cc1_blends_uneven_four_layer_boundaries() {
        let layers = [
            (110.0, VelRange { lo: 0, hi: 31 }),
            (440.0, VelRange { lo: 32, hi: 63 }),
            (880.0, VelRange { lo: 64, hi: 94 }),
            (1320.0, VelRange { lo: 95, hi: 127 }),
        ];
        let mut loud = velocity_layered_engine(&layers);
        settled_cc1(&mut loud, 64);
        loud.note_on(60, 100);
        let rendered = render(&mut loud, 50);
        let window = &rendered[1600..];
        let third = tone_amplitude(window, 880.0);
        let fourth = tone_amplitude(window, 1320.0);
        assert!(
            third > 0.02 && fourth > 0.02,
            "a velocity-100 horn note at CC1 64 must blend its 95-127 layer with \
             the 64-94 neighbour, not stay clamped on one: 880 Hz {third}, \
             1320 Hz {fourth}"
        );
        assert!(
            third.min(fourth) > 0.25 * third.max(fourth),
            "CC1 64 must blend the 64-94 and 95-127 layers equally: \
             880 Hz {third}, 1320 Hz {fourth}"
        );
    }

    /// Shipped oboe staccato keys can author only 0-41 and 85-127 (the middle
    /// layer is absent). The adjacency search must cross that hole: a soft
    /// note reaches the higher layer at CC1 127 and a loud note the lower one
    /// at CC1 0.
    #[test]
    fn cc1_layer_adjacency_crosses_an_unauthored_velocity_hole() {
        let layers = [
            (110.0, VelRange { lo: 0, hi: 41 }),
            (440.0, VelRange { lo: 85, hi: 127 }),
        ];

        let mut soft = velocity_layered_engine(&layers);
        settled_cc1(&mut soft, 127);
        soft.note_on(60, 32);
        let soft_crossings = zero_crossings(&render(&mut soft, 24));
        assert!(
            soft_crossings >= 40,
            "a velocity-32 note must still reach the authored 85-127 layer across \
             the missing 42-84 hole at CC1 127, got {soft_crossings} crossings"
        );

        let mut loud = velocity_layered_engine(&layers);
        settled_cc1(&mut loud, 0);
        loud.note_on(60, 100);
        let loud_crossings = zero_crossings(&render(&mut loud, 24));
        assert!(
            loud_crossings <= 24,
            "a velocity-100 note must reach the authored 0-41 layer across the \
             hole at CC1 0, got {loud_crossings} crossings"
        );
    }

    #[test]
    fn borrowed_round_robin_primary_does_not_become_a_cc1_layer() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        let mut first = wide_zone(0, 0, VelRange { lo: 64, hi: 127 }, false);
        first.rr_len = 2;
        let mut second = wide_zone(1, 0, VelRange { lo: 64, hi: 127 }, false);
        second.rr_pos = 1;
        second.rr_len = 2;
        engine.add_zone(first);
        engine.add_zone(second);
        engine
            .build_zone_map_with_velocity_fallback(1, 1, true)
            .unwrap();
        for _ in 0..2 {
            let primary = engine.resolve_note_zones(0, 60, 32).unwrap();
            assert!(engine
                .find_adjacent_layer_zones(0, 60, &primary, 32)
                .is_none());
        }
    }

    /// A layered bank whose takes can differ in mic, key range and recording
    /// length. Humanization is off so the recording positions are exact.
    fn layered_engine(mics: usize, takes: &[(u8, f32, VelRange, KeyRange, u32)]) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.set_param("humanize", 0.0);
        for (zone_id, &(mic, frequency, velocity, keys, frames)) in takes.iter().enumerate() {
            let data: Vec<f32> = (0..frames)
                .map(|frame| (std::f32::consts::TAU * frequency * frame as f32 / SAMPLE_RATE).sin())
                .collect();
            let sample_id = engine
                .add_sample(data, frames, 1, SAMPLE_RATE)
                .expect("test sample should fit the bank");
            let mut zone = wide_zone(zone_id as u32, sample_id, velocity, false);
            zone.mic = mic;
            zone.key = keys;
            zone.sample.end = frames;
            zone.sample.loop_end = frames;
            engine.add_zone(zone);
        }
        engine
            .build_zone_map(1, mics)
            .expect("zone map should build");
        engine
    }

    fn add_tone_sample(engine: &mut LevainEngine, frequency: f32) -> u32 {
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| {
                (std::f32::consts::TAU * frequency * frame as f32 / SAMPLE_RATE).sin() * 0.5
            })
            .collect();
        engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test tone should fit the bank")
    }

    /// #8745 — a synthetic legato glide reuses the sounding voice for the
    /// incoming note. Its CC1-adjacent layer must be re-derived for that same
    /// note and begun at the glide's elapsed recording time: keeping the
    /// outgoing note's layer leaves its old pitch sounding, and restarting the
    /// incoming layer from frame zero adds a raw attack.
    #[test]
    fn synthetic_glide_retargets_the_cc1_dynamic_layer_to_the_incoming_note() {
        let mut engine = two_velocity_layer_engine();
        settled_cc1(&mut engine, 64);
        engine.note_on(60, 58);
        render(&mut engine, 4);
        assert_eq!(engine.active_voice_count(), 1);
        let before = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 60)
            .expect("the held note sounds");
        let envelope_before = before.amp_env.current_level();
        let age_before = before.age;

        // 72 is four blocks after 60, inside the fast legato window, and is an
        // octave above it: both authored layers transpose by exactly two.
        engine.note_on(72, 58);

        assert_eq!(
            engine.active_voice_count(),
            1,
            "the glide reuses the held voice instead of adding an attack"
        );
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the gliding voice is held");
        assert_eq!(voice.note, 72);
        assert_eq!(
            voice.zone_id, 0,
            "the incoming velocity still selects the lower primary layer"
        );
        assert!(
            voice.layer_active,
            "the incoming note has an adjacent upper layer"
        );
        assert!(voice.layer_secondary[0].active);
        assert_eq!(
            voice.layer_secondary[0].sample_id, 1,
            "the attached stream is the incoming note's adjacent upper zone"
        );
        let octave = 2.0_f64;
        assert!(
            (voice.playback[0].base_speed - octave).abs() < 1e-9
                && (voice.layer_secondary[0].base_speed - octave).abs() < 1e-9,
            "both streams must transpose to note 72: primary {} layer {}",
            voice.playback[0].base_speed,
            voice.layer_secondary[0].base_speed
        );
        assert!(
            (voice.playback[0].position - 512.0).abs() < 1.0,
            "the incoming primary seeks to the outgoing elapsed time: {}",
            voice.playback[0].position
        );
        assert!(
            (voice.layer_secondary[0].position - voice.playback[0].position).abs() < 1.0,
            "the layer follows the same elapsed recording time rather than restarting: \
             layer {} primary {}",
            voice.layer_secondary[0].position,
            voice.playback[0].position
        );
        assert!(voice.layer_secondary[0].position > 1.0);
        assert_eq!(
            voice.amp_env.current_level(),
            envelope_before,
            "the glide must not restart the held voice's envelope"
        );
        assert!(voice.age >= age_before);

        // Let the fast 0.03 s glide finish before measuring the sustain.
        render(&mut engine, 20);
        let rendered = render(&mut engine, 40);
        let window = &rendered[..4800];
        let primary = tone_amplitude(window, 220.0);
        let layer = tone_amplitude(window, 880.0);
        let stale = tone_amplitude(window, 440.0);
        assert!(
            primary > 0.02 && layer > 0.02,
            "both incoming streams must sound at CC1 64: 220 Hz {primary}, 880 Hz {layer}"
        );
        assert!(
            layer > 4.0 * stale,
            "the incoming upper layer must replace the old-note layer at 440 Hz: \
             880 Hz {layer}, 440 Hz {stale}"
        );
    }

    /// #8745 — the reattached layer is sought by elapsed time through its own
    /// decoded rate, not by copying the primary's frame position: this upper
    /// layer is decoded at 24 kHz against the 48 kHz lower primary.
    #[test]
    fn synthetic_glide_seeks_the_reattached_layer_through_its_decoded_rate() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.set_param("humanize", 0.0);
        let low_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (std::f32::consts::TAU * 110.0 * frame as f32 / SAMPLE_RATE).sin())
            .collect();
        let low_id = engine
            .add_sample(low_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let high_rate = 24_000.0_f32;
        let high_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (std::f32::consts::TAU * 660.0 * frame as f32 / high_rate).sin())
            .collect();
        let high_id = engine
            .add_sample(high_data, SAMPLE_FRAMES, 1, high_rate)
            .expect("test sample should fit the bank");
        engine.add_zone(wide_zone(0, low_id, VelRange { lo: 0, hi: 63 }, false));
        engine.add_zone(wide_zone(1, high_id, VelRange { lo: 64, hi: 127 }, false));
        engine.build_zone_map(1, 1).expect("zone map should build");

        settled_cc1(&mut engine, 64);
        engine.note_on(60, 58);
        render(&mut engine, 4);
        engine.note_on(72, 58);

        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the gliding voice is held");
        assert_eq!(voice.layer_secondary[0].sample_id, high_id);
        assert!(voice.layer_secondary[0].active);
        let elapsed_secs = (voice.playback[0].position - f64::from(voice.playback[0].start))
            / f64::from(SAMPLE_RATE);
        let expected_layer_position =
            f64::from(voice.layer_secondary[0].start) + elapsed_secs * f64::from(high_rate);
        assert!(
            (voice.layer_secondary[0].position - expected_layer_position).abs() < 1.0,
            "the layer must convert elapsed time through its 24 kHz rate: expected \
             {expected_layer_position}, got {}",
            voice.layer_secondary[0].position
        );
        assert!(
            (voice.layer_secondary[0].position - 256.0).abs() < 1.0,
            "the 512-frame 48 kHz elapsed time is 256 frames at 24 kHz, got {}",
            voice.layer_secondary[0].position
        );
        assert!(
            (voice.layer_secondary[0].base_speed - 1.0).abs() < 1e-9,
            "the 24 kHz layer at note 72 has base speed 1: {}",
            voice.layer_secondary[0].base_speed
        );

        render(&mut engine, 20);
        let rendered = render(&mut engine, 40);
        let window = &rendered[..4800];
        // 660 Hz recorded at 24 kHz plays 1320 Hz at note 72 (base speed 1,
        // output rate 48 kHz), and the old note's layer was 660 Hz.
        let incoming_layer = tone_amplitude(window, 1320.0);
        let stale = tone_amplitude(window, 660.0);
        assert!(
            incoming_layer > 0.02,
            "the reattached 24 kHz layer must sound at its incoming 1320 Hz: {incoming_layer}"
        );
        assert!(
            incoming_layer > 4.0 * stale,
            "the old-note 660 Hz layer must not survive: 1320 Hz {incoming_layer}, \
             660 Hz {stale}"
        );
    }

    /// #8745 — an incoming note at a different velocity changes which authored
    /// layer is primary and which is the CC1-adjacent secondary. The glide
    /// must re-derive that pair, including the centres that order the two
    /// streams on the CC1 axis.
    #[test]
    fn synthetic_glide_rebuilds_the_layer_pair_for_the_incoming_velocity() {
        let mut engine = two_velocity_layer_engine();
        settled_cc1(&mut engine, 127);
        engine.note_on(60, 58);
        render(&mut engine, 4);
        engine.note_on(72, 100);

        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the gliding voice is held");
        assert_eq!(voice.note, 72);
        assert_eq!(
            voice.zone_id, 1,
            "velocity 100 selects the authored upper layer as the primary"
        );
        assert!(voice.layer_active);
        assert_eq!(
            voice.layer_secondary[0].sample_id, 0,
            "the adjacent layer is now the lower 0-63 zone"
        );

        render(&mut engine, 20);
        let rendered = render(&mut engine, 40);
        let window = &rendered[..4800];
        let incoming_primary = tone_amplitude(window, 880.0);
        let stale = tone_amplitude(window, 440.0);
        assert!(
            incoming_primary > 0.02,
            "at CC1 127 the new primary upper layer (880 Hz) must sound: {incoming_primary}"
        );
        assert!(
            incoming_primary > 4.0 * stale,
            "the old pair's 440 Hz layer must not survive: 880 Hz {incoming_primary}, \
             440 Hz {stale}"
        );

        // At the other end of CC1 the newly attached lower layer must lead.
        settled_cc1(&mut engine, 0);
        render(&mut engine, 4);
        let rendered = render(&mut engine, 40);
        let window = &rendered[..4800];
        let adjacent = tone_amplitude(window, 220.0);
        let incoming_primary = tone_amplitude(window, 880.0);
        assert!(
            adjacent > 0.02 && adjacent > 4.0 * incoming_primary,
            "at CC1 0 the new adjacent lower layer (220 Hz) must lead: \
             220 Hz {adjacent}, 880 Hz {incoming_primary}"
        );
    }

    /// #8745 — a glide into a different velocity pair swaps which authored
    /// layer is primary. Both old streams (primary and CC1-adjacent layer,
    /// with their old weights) must fade together into both incoming streams,
    /// not just the former primary. Check the boundary sample step at both
    /// CC1 endpoints against the previous block's largest adjacent step;
    /// the same-velocity glide is the continuity control.
    #[test]
    fn synthetic_glide_keeps_a_velocity_pair_change_sample_continuous() {
        fn max_adjacent_step(samples: &[f32]) -> f32 {
            samples
                .windows(2)
                .map(|pair| (pair[1] - pair[0]).abs())
                .fold(0.0, f32::max)
        }

        for (cc1, incoming_velocity) in [(64_u8, 100_u8), (127, 100), (64, 58), (127, 58)] {
            let mut engine = two_velocity_layer_engine();
            settled_cc1(&mut engine, cc1);
            engine.note_on(60, 58);
            let before = render(&mut engine, 4);
            let previous_step = max_adjacent_step(&before[before.len() - 128..]);
            assert!(
                previous_step > 0.001,
                "CC1 {cc1} fixture must sound a measurable waveform before the glide"
            );
            let before_last = *before.last().expect("four blocks were rendered");

            engine.note_on(72, incoming_velocity);
            let after = render(&mut engine, 1);
            let boundary_step = (after[0] - before_last).abs();
            let voice = engine
                .voice_pool
                .voices
                .iter()
                .find(|voice| voice.active && voice.held)
                .expect("the gliding voice is held");
            assert_eq!(
                voice.zone_id,
                u32::from(incoming_velocity >= 64),
                "velocity {incoming_velocity} must select the matching authored primary"
            );
            assert!(
                boundary_step <= 2.0 * previous_step,
                "CC1 {cc1} velocity 58->{incoming_velocity}: the glide's first sample \
                 jumped {boundary_step} against the previous block's max adjacent \
                 step {previous_step}"
            );
        }
    }

    /// #8745 — a glide into a note whose zone has no adjacent authored layer
    /// must drop the outgoing note's layer instead of leaving it active with
    /// the old pitch under the new note.
    #[test]
    fn synthetic_glide_clears_the_layer_when_the_incoming_note_has_none() {
        let keys_a = KeyRange { lo: 0, hi: 63 };
        let keys_b = KeyRange { lo: 64, hi: 127 };
        let mut engine = layered_engine(
            1,
            &[
                (0, 110.0, VelRange { lo: 0, hi: 63 }, keys_a, SAMPLE_FRAMES),
                (
                    0,
                    440.0,
                    VelRange { lo: 64, hi: 127 },
                    keys_a,
                    SAMPLE_FRAMES,
                ),
                (0, 660.0, VelRange { lo: 0, hi: 127 }, keys_b, SAMPLE_FRAMES),
            ],
        );
        settled_cc1(&mut engine, 127);
        engine.note_on(60, 58);
        render(&mut engine, 4);
        engine.note_on(72, 58);

        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the gliding voice is held");
        assert_eq!(voice.note, 72);
        assert!(
            !voice.layer_active,
            "the incoming note has no adjacent layer, so layer_active must clear"
        );
        assert!(
            voice.layer_secondary.iter().all(|layer| !layer.active),
            "no old layer playback may stay active when the incoming note has no adjacent zone"
        );

        render(&mut engine, 20);
        let rendered = render(&mut engine, 40);
        let window = &rendered[..4800];
        let incoming_primary = tone_amplitude(window, 1320.0);
        let stale = tone_amplitude(window, 440.0);
        assert!(
            incoming_primary > 0.02,
            "the incoming note's own 660 Hz zone at note 72 (1320 Hz) must sound: \
             {incoming_primary}"
        );
        assert!(
            incoming_primary > 4.0 * stale,
            "the outgoing note's 440 Hz layer must not sound after the glide: \
             1320 Hz {incoming_primary}, 440 Hz {stale}"
        );
    }

    /// #8745 — every loaded mic position carries its own adjacent zone, so a
    /// glide must re-derive and re-pitch the layer on all of them, not only
    /// the lead position.
    #[test]
    fn synthetic_glide_retargets_the_dynamic_layer_on_every_mic() {
        let wide = KeyRange { lo: 0, hi: 127 };
        let low = VelRange { lo: 0, hi: 63 };
        let high = VelRange { lo: 64, hi: 127 };
        let mut engine = layered_engine(
            2,
            &[
                (0, 110.0, low, wide, SAMPLE_FRAMES),
                (0, 330.0, high, wide, SAMPLE_FRAMES),
                (1, 550.0, low, wide, SAMPLE_FRAMES),
                (1, 770.0, high, wide, SAMPLE_FRAMES),
            ],
        );
        engine.set_param("mic_0_pan", -1.0);
        engine.set_param("mic_1_pan", 1.0);
        settled_cc1(&mut engine, 64);
        engine.note_on(60, 58);
        render(&mut engine, 4);
        engine.note_on(72, 58);

        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held)
            .expect("the gliding voice is held");
        assert!(voice.layer_active);
        for mic in 0..2 {
            assert!(
                voice.layer_secondary[mic].active,
                "mic {mic} must keep an adjacent layer attached"
            );
            assert!(
                (voice.layer_secondary[mic].base_speed - 2.0).abs() < 1e-9,
                "mic {mic} layer must transpose an octave: {}",
                voice.layer_secondary[mic].base_speed
            );
            assert!(
                (voice.layer_secondary[mic].position - voice.playback[mic].position).abs() < 1.0,
                "mic {mic} layer must share the incoming primary's elapsed recording time: \
                 layer {} primary {}",
                voice.layer_secondary[mic].position,
                voice.playback[mic].position
            );
        }
        assert_eq!(voice.layer_secondary[0].sample_id, 1);
        assert_eq!(voice.layer_secondary[1].sample_id, 3);

        render(&mut engine, 20);
        let (left, right) = render_stereo(&mut engine, 40);
        let left_layer = tone_amplitude(&left[..4800], 660.0);
        let left_stale = tone_amplitude(&left[..4800], 330.0);
        let right_layer = tone_amplitude(&right[..4800], 1540.0);
        let right_stale = tone_amplitude(&right[..4800], 770.0);
        assert!(
            left_layer > 4.0 * left_stale,
            "mic 0's incoming 660 Hz layer must replace its old 330 Hz layer: \
             660 Hz {left_layer}, 330 Hz {left_stale}"
        );
        assert!(
            right_layer > 4.0 * right_stale,
            "mic 1's incoming 1540 Hz layer must replace its old 770 Hz layer: \
             1540 Hz {right_layer}, 770 Hz {right_stale}"
        );
    }

    /// #8745 — `trigger()` clears the dynamic layer, so a recorded true-legato
    /// transition into a layered note must re-attach the incoming note's
    /// adjacent layer after the transition setup.
    #[test]
    fn true_legato_transition_reattaches_the_incoming_dynamic_layer() {
        let mut engine = two_velocity_layer_engine();
        let transition_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (std::f32::consts::TAU * 2000.0 * frame as f32 / SAMPLE_RATE).sin())
            .collect();
        let transition_sample = engine
            .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("transition sample should fit the bank");
        engine.add_legato_transition(LegatoTransition {
            interval: 12,
            transition_type: TransitionType::Portamento,
            dynamic: Dynamic::FF,
            sample_id: transition_sample,
            mic: None,
            crossfade_out_ms: 0.0,
        });
        settled_cc1(&mut engine, 127);
        engine.note_on(60, 58);
        render(&mut engine, 4);
        engine.note_on(72, 58);

        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 72)
            .expect("the true-transition note was triggered");
        assert_eq!(
            voice.crossfade_playback[0].sample_id, transition_sample,
            "the looked-up transition sample must be the active hand-over stream"
        );
        assert!(
            voice.layer_active,
            "a true-legato note must re-attach its incoming adjacent layer after trigger"
        );
        assert!(voice.layer_secondary[0].active);
        assert_eq!(voice.layer_secondary[0].sample_id, 1);
        assert!(
            (voice.layer_secondary[0].base_speed - 2.0).abs() < 1e-9,
            "the re-attached layer must transpose to note 72: {}",
            voice.layer_secondary[0].base_speed
        );

        // The 0.04 s transition hand-over and the departing voice's 0.2 s
        // release are over before the sustain is measured.
        render(&mut engine, 100);
        let rendered = render(&mut engine, 40);
        let window = &rendered[..4800];
        let incoming_layer = tone_amplitude(window, 880.0);
        let incoming_primary = tone_amplitude(window, 220.0);
        let stale = tone_amplitude(window, 440.0);
        assert!(
            incoming_layer > 0.02,
            "the true-legato note's re-attached 880 Hz layer must sound: {incoming_layer}"
        );
        assert!(
            incoming_layer > 4.0 * incoming_primary && incoming_layer > 4.0 * stale,
            "at CC1 127 the re-attached upper layer must lead the incoming primary \
             and the old tone: 880 Hz {incoming_layer}, 220 Hz {incoming_primary}, \
             440 Hz {stale}"
        );
    }

    /// #8745 — the normal (non-legato) overlapping note remains a fresh
    /// trigger: its adjacent layer follows the primary's elapsed recorded
    /// time, which with this fixture's humanize=0 is the zone's own recording
    /// start rather than a glided position; the outgoing note stays held.
    #[test]
    fn non_legato_overlap_still_gets_a_fresh_layer_attack() {
        let mut engine = two_velocity_layer_engine();
        engine.set_param("legato_enabled", 0.0);
        settled_cc1(&mut engine, 64);
        engine.note_on(60, 58);
        render(&mut engine, 4);
        engine.note_on(72, 58);

        assert_eq!(
            engine.active_voice_count(),
            2,
            "a non-legato overlap allocates a fresh incoming voice"
        );
        let fresh = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 72)
            .expect("the non-legato note was triggered");
        assert!(fresh.layer_active);
        assert_eq!(fresh.zone_id, 0);
        assert_eq!(fresh.layer_secondary[0].sample_id, 1);
        assert!(
            fresh.layer_secondary[0].position < 1e-9,
            "a fresh non-legato note begins its layer at the zone start, got {}",
            fresh.layer_secondary[0].position
        );
        assert!(
            engine
                .voice_pool
                .voices
                .iter()
                .any(|voice| voice.active && voice.held && voice.note == 60),
            "the outgoing non-legato note remains held in its own voice"
        );
    }

    /// F7 — a true-legato transition triggered the sustain zone and then
    /// crossfaded it against itself (`start_crossfade(&zone, ...)` with the
    /// same `zone` just triggered), so a recorded transition sample could
    /// never sound.
    #[test]
    fn true_legato_transition_plays_the_looked_up_transition_sample() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);

        let sustain_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        // 8 kHz — far enough from the 200 Hz sustain tone that the two are
        // unmistakable by zero-crossing rate alone.
        let transition_period = 6u32;
        let transition_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % transition_period) as f32 / transition_period as f32 * 2.0 - 1.0)
            .collect();

        let sustain_sample = engine
            .add_sample(sustain_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("sustain sample should fit the bank");
        let transition_sample = engine
            .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("transition sample should fit the bank");

        engine.add_zone(wide_zone(
            0,
            sustain_sample,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.build_zone_map(1, 1).expect("zone map should build");

        engine.add_legato_transition(LegatoTransition {
            interval: 4, // 64 - 60
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF, // cc1_to_dynamic(0.5), the engine's default
            sample_id: transition_sample,
            mic: None,
            crossfade_out_ms: 0.0, // unauthored: the adaptive default applies
        });

        // Hold 60, then slur into 64 well inside the legato engine's 100 ms
        // fast threshold at velocity 100 (>= the Slurred/Portamento split),
        // so `note_on` derives exactly the (interval, dynamic, type) this
        // transition was registered under.
        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_on(64, 100);

        let rendered = render(&mut engine, 1);
        let crossings = zero_crossings(&rendered);
        let self_crossfade_estimate = (2.0 * 200.0 * 128.0 / SAMPLE_RATE).round();
        assert!(
            crossings as f32 > self_crossfade_estimate * 4.0,
            "the true-legato transition sample must sound immediately after the \
             slur; got {crossings} zero crossings in the first block, versus \
             roughly {self_crossfade_estimate} for a 200 Hz sustain zone \
             crossfaded against itself"
        );
    }

    /// `crossfadeOutMs` is a manifest field this PR validates and documents,
    /// so it has to reach the audio. The hand-over from the transition
    /// recording into the new sustain zone is the one half of the authored
    /// pair this voice pool can actually time; an authored value replaces the
    /// speed-derived `crossfade_times` default, and `0.0` leaves that default
    /// alone so every bank shipped today behaves exactly as before.
    #[test]
    fn an_authored_crossfade_out_lengthens_the_transition_hand_over() {
        /// Blocks after the slur at which the 40 ms fast default is long over
        /// (15 blocks) but a 200 ms authored fade is barely a quarter through.
        const SETTLED_BLOCKS: usize = 20;

        fn crossings_after_the_default_would_have_finished(crossfade_out_ms: f32) -> usize {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);

            let sustain_data: Vec<f32> = (0..SAMPLE_FRAMES)
                .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
                .collect();
            let transition_period = 6u32;
            let transition_data: Vec<f32> = (0..SAMPLE_FRAMES)
                .map(|frame| {
                    (frame % transition_period) as f32 / transition_period as f32 * 2.0 - 1.0
                })
                .collect();

            let sustain_sample = engine
                .add_sample(sustain_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("sustain sample should fit the bank");
            let transition_sample = engine
                .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("transition sample should fit the bank");

            engine.add_zone(wide_zone(
                0,
                sustain_sample,
                VelRange { lo: 0, hi: 127 },
                false,
            ));
            engine.build_zone_map(1, 1).expect("zone map should build");
            engine.add_legato_transition(LegatoTransition {
                interval: 4,
                transition_type: TransitionType::Slurred,
                dynamic: Dynamic::MF,
                sample_id: transition_sample,
                mic: None,
                crossfade_out_ms,
            });

            engine.note_on(60, 100);
            render(&mut engine, 4);
            engine.note_on(64, 100);
            render(&mut engine, SETTLED_BLOCKS);
            zero_crossings(&render(&mut engine, 4))
        }

        // 0.0 is "unauthored": the fast-legato 40 ms default, finished well
        // before the measurement window, so this reads as the 200 Hz sustain.
        let default_fade = crossings_after_the_default_would_have_finished(0.0);
        // 200 ms: still roughly three quarters weighted onto the 8 kHz
        // transition recording when the window opens.
        let authored_fade = crossings_after_the_default_would_have_finished(200.0);

        assert!(
            authored_fade > default_fade * 4,
            "an authored crossfadeOutMs must lengthen the hand-over out of the \
             transition recording: {authored_fade} zero crossings against \
             {default_fade} for the speed-derived default, measured over the \
             same window {SETTLED_BLOCKS} blocks after the slur"
        );
    }

    /// Each microphone position plays the recorded transition authored for
    /// that position, and hands over to its own sustain. Hard panning isolates
    /// the two positions, so a borrowed recording would show up as the other
    /// channel's tone.
    #[test]
    fn a_two_mic_bank_plays_each_channels_own_transition_and_hands_over_to_its_sustain() {
        let wide = KeyRange { lo: 0, hi: 127 };
        let full = VelRange { lo: 0, hi: 127 };
        let mut engine = layered_engine(
            2,
            &[
                (0, 330.0, full, wide, SAMPLE_FRAMES),
                (1, 550.0, full, wide, SAMPLE_FRAMES),
            ],
        );
        engine.set_param("mic_0_pan", -1.0);
        engine.set_param("mic_1_pan", 1.0);
        let mic_0_transition = add_tone_sample(&mut engine, 1_300.0);
        let mic_1_transition = add_tone_sample(&mut engine, 2_100.0);
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: mic_0_transition,
            mic: Some(0),
            crossfade_out_ms: 200.0,
        });
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: mic_1_transition,
            mic: Some(1),
            crossfade_out_ms: 200.0,
        });

        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_on(64, 100);
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 64)
            .expect("the slurred note is sounding");
        assert_eq!(voice.crossfade_playback[0].sample_id, mic_0_transition);
        assert_eq!(voice.crossfade_playback[1].sample_id, mic_1_transition);

        let (left, right) = render_stereo(&mut engine, 8);
        assert!(
            tone_amplitude(&left, 1_300.0) > 0.02,
            "mic 0's own transition must sound on its channel"
        );
        assert!(
            tone_amplitude(&right, 2_100.0) > 0.02,
            "mic 1's own transition must sound on its channel"
        );
        assert!(
            tone_amplitude(&left, 2_100.0) < 0.02,
            "mic 0 must not play mic 1's recording"
        );
        assert!(
            tone_amplitude(&right, 1_300.0) < 0.02,
            "mic 1 must not play mic 0's recording"
        );

        render(&mut engine, 200);
        let (left, right) = render_stereo(&mut engine, 40);
        let mic_0_sustain = 330.0_f32 * 2.0_f32.powf(4.0 / 12.0);
        let mic_1_sustain = 550.0_f32 * 2.0_f32.powf(4.0 / 12.0);
        assert!(
            tone_amplitude(&left, mic_0_sustain) > 0.02,
            "mic 0 must hand over to its own sustain"
        );
        assert!(
            tone_amplitude(&right, mic_1_sustain) > 0.02,
            "mic 1 must hand over to its own sustain"
        );
        assert!(tone_amplitude(&left, mic_1_sustain) < 0.005);
        assert!(tone_amplitude(&right, mic_0_sustain) < 0.005);
    }

    /// A third sounding position that authors no transition keeps its sustain
    /// from the first sample of the slur; it neither goes silent during the
    /// other positions' hand-over nor borrows a neighbouring recording.
    #[test]
    fn a_third_sounding_mic_without_a_transition_keeps_its_sustain() {
        let wide = KeyRange { lo: 0, hi: 127 };
        let full = VelRange { lo: 0, hi: 127 };
        let mut engine = layered_engine(
            3,
            &[
                (0, 330.0, full, wide, SAMPLE_FRAMES),
                (1, 550.0, full, wide, SAMPLE_FRAMES),
                (2, 770.0, full, wide, SAMPLE_FRAMES),
            ],
        );
        engine.set_param("mic_0_pan", -1.0);
        engine.set_param("mic_1_pan", 1.0);
        let mic_0_transition = add_tone_sample(&mut engine, 1_300.0);
        let mic_1_transition = add_tone_sample(&mut engine, 2_100.0);
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: mic_0_transition,
            mic: Some(0),
            crossfade_out_ms: 80.0,
        });
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: mic_1_transition,
            mic: Some(1),
            crossfade_out_ms: 80.0,
        });

        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_on(64, 100);
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 64)
            .expect("the slurred note is sounding");
        assert_eq!(voice.crossfade_playback[0].sample_id, mic_0_transition);
        assert_eq!(voice.crossfade_playback[1].sample_id, mic_1_transition);
        assert!(
            !voice.crossfade_playback[2].active,
            "the third position has no transition recording to play"
        );
        assert!(
            voice.playback[2].active,
            "the third position still sounds its sustain"
        );

        let (left, right) = render_stereo(&mut engine, 16);
        let mic_2_sustain = 770.0_f32 * 2.0_f32.powf(4.0 / 12.0);
        assert!(
            tone_amplitude(&left, mic_2_sustain) > 0.02,
            "the third position's sustain must sound on the left during the hand-over"
        );
        assert!(
            tone_amplitude(&right, mic_2_sustain) > 0.02,
            "the third position's sustain must sound on the right during the hand-over"
        );
    }

    /// A shared (untagged) recording serves a position that authors none of
    /// its own, while a position with its own recording keeps it.
    #[test]
    fn a_shared_recording_serves_only_the_channels_without_their_own() {
        let wide = KeyRange { lo: 0, hi: 127 };
        let full = VelRange { lo: 0, hi: 127 };
        let mut engine = layered_engine(
            2,
            &[
                (0, 330.0, full, wide, SAMPLE_FRAMES),
                (1, 550.0, full, wide, SAMPLE_FRAMES),
            ],
        );
        engine.set_param("mic_0_pan", -1.0);
        engine.set_param("mic_1_pan", 1.0);
        let own = add_tone_sample(&mut engine, 2_100.0);
        let shared = add_tone_sample(&mut engine, 1_300.0);
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: own,
            mic: Some(0),
            crossfade_out_ms: 80.0,
        });
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: shared,
            mic: None,
            crossfade_out_ms: 80.0,
        });

        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_on(64, 100);
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 64)
            .expect("the slurred note is sounding");
        assert_eq!(
            voice.crossfade_playback[0].sample_id, own,
            "mic 0 keeps its own recording over the shared one"
        );
        assert_eq!(
            voice.crossfade_playback[1].sample_id, shared,
            "mic 1 falls back to the shared recording"
        );
    }

    /// Two positions can author different hand-over times. Each fades out of
    /// its own recording on its own schedule, so a shorter hand-over reaches
    /// sustain while a longer one is still sounding its recording.
    #[test]
    fn per_position_authored_handovers_ramp_independently() {
        let wide = KeyRange { lo: 0, hi: 127 };
        let full = VelRange { lo: 0, hi: 127 };
        let mut engine = layered_engine(
            2,
            &[
                (0, 330.0, full, wide, SAMPLE_FRAMES),
                (1, 550.0, full, wide, SAMPLE_FRAMES),
            ],
        );
        engine.set_param("mic_0_pan", -1.0);
        engine.set_param("mic_1_pan", 1.0);
        let mic_0_transition = add_tone_sample(&mut engine, 1_300.0);
        let mic_1_transition = add_tone_sample(&mut engine, 2_100.0);
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: mic_0_transition,
            mic: Some(0),
            crossfade_out_ms: 20.0,
        });
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: mic_1_transition,
            mic: Some(1),
            crossfade_out_ms: 90.0,
        });

        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_on(64, 100);
        // ~53 ms after the slur: mic 0's 20 ms hand-over is over, mic 1's
        // 90 ms hand-over is about three-fifths done.
        render(&mut engine, 20);
        let voice = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.held && voice.note == 64)
            .expect("the slurred note is sounding");
        assert!(
            !voice.crossfade_playback[0].active,
            "mic 0's shorter hand-over must have finished"
        );
        assert!(
            voice.crossfade_playback[1].active,
            "mic 1's longer hand-over must still be running"
        );
        let (left, right) = render_stereo(&mut engine, 8);
        let mic_0_sustain = 330.0_f32 * 2.0_f32.powf(4.0 / 12.0);
        assert!(
            tone_amplitude(&left, 1_300.0) < 0.05,
            "mic 0's shorter hand-over must have left its recording"
        );
        assert!(
            tone_amplitude(&left, mic_0_sustain) > 0.02,
            "mic 0 must have reached its sustain"
        );
        assert!(
            tone_amplitude(&right, 2_100.0) > 0.02,
            "mic 1's longer hand-over must still be sounding its recording"
        );
    }

    /// End-to-end: no authored `crossfadeOutMs`, however absurd, may leave a
    /// voice stuck part-way into its own zone. Two independent mechanisms now
    /// hold this — the outgoing stream running dry completes the hand-over,
    /// and `crossfade_rate_for` floors the ramp increment — and this asserts
    /// the property rather than either mechanism, so it stays honest if one of
    /// them is later replaced. The floor itself is pinned directly by
    /// `a_crossfade_rate_always_advances_the_ramp`.
    #[test]
    fn an_absurd_authored_crossfade_out_still_completes() {
        /// 1e9 ms — eleven days. Its unfloored rate is 2.08e-14, six orders of
        /// magnitude under the ULP near 1.0, so the accumulator never moves.
        const ABSURD_MS: f32 = 1_000_000_000.0;
        /// 175 s at 48 kHz is the longest fade `f32::EPSILON` can express;
        /// 200 s of rendering clears it with margin.
        const BLOCKS: usize = 75_000;

        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        let sustain_data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let transition_data: Vec<f32> = (0..SAMPLE_FRAMES).map(|_| 0.5_f32).collect();
        let sustain_sample = engine
            .add_sample(sustain_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("sustain sample should fit the bank");
        let transition_sample = engine
            .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("transition sample should fit the bank");

        engine.add_zone(wide_zone(
            0,
            sustain_sample,
            VelRange { lo: 0, hi: 127 },
            false,
        ));
        engine.build_zone_map(1, 1).expect("zone map should build");
        engine.add_legato_transition(LegatoTransition {
            interval: 4,
            transition_type: TransitionType::Slurred,
            dynamic: Dynamic::MF,
            sample_id: transition_sample,
            mic: None,
            crossfade_out_ms: ABSURD_MS,
        });

        engine.note_on(60, 100);
        render(&mut engine, 4);
        engine.note_on(64, 100);
        render(&mut engine, BLOCKS);

        let slurred = engine
            .voice_pool
            .voices
            .iter()
            .find(|voice| voice.active && voice.note == 64)
            .expect("the slurred note must still be sounding");
        assert!(
            !slurred.crossfading,
            "an authored crossfade must finish: the voice is still crossfading \
             after {} s of audio, stuck at crossfade_amount {}",
            BLOCKS as f32 * 128.0 / SAMPLE_RATE,
            slurred.crossfade_amount
        );
    }

    /// End-to-end form of #1891: an authored attack far past the f32 ramp
    /// limit must still hand the voice an audible level once the floored
    /// increment completes (1/EPSILON = 65,536 blocks at 128), instead of
    /// holding the voice inaudible for as long as the stream plays.
    #[test]
    fn an_absurd_authored_attack_still_becomes_audible() {
        /// Its raw increment is 2.4e-14, nine orders of magnitude under the
        /// ULP near 1.0, so the unfloored ramp never moves.
        const ABSURD_ATTACK_SECS: f32 = 1_000_000_000.0;
        /// The floored ramp completes at 1/EPSILON samples = 65,536 blocks;
        /// a little over measures the note in full-level sustain.
        const BLOCKS: usize = 66_000;
        /// Peak measured over the last 1,000 blocks — 2.7 s of audio.
        const TAIL_BLOCKS: usize = 1_000;

        let mut engine = engine_with_sawtooth_envelope(
            8,
            AdsrParams {
                attack: ABSURD_ATTACK_SECS,
                decay: 0.001,
                sustain: 1.0,
                release: 0.2,
            },
            SAMPLE_FRAMES,
        );
        engine.note_on(60, 100);
        let rendered = render(&mut engine, BLOCKS);

        let tail_peak = rendered[rendered.len() - TAIL_BLOCKS * 128..]
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        assert!(
            tail_peak > 0.05,
            "an authored attack the f32 ramp could not express must still complete: \
             the note peaked at {tail_peak} after {} s of audio",
            BLOCKS as f32 * 128.0 / SAMPLE_RATE
        );
    }

    /// Single-bin magnitude, so one note's fundamental can be tracked through
    /// a texture without pulling in an FFT.
    fn tone_magnitude(samples: &[f32], freq_hz: f32) -> f32 {
        let omega = std::f32::consts::TAU * freq_hz / SAMPLE_RATE;
        let coeff = 2.0 * omega.cos();
        let mut s1 = 0.0_f32;
        let mut s2 = 0.0_f32;
        for &value in samples {
            let s0 = value + coeff * s1 - s2;
            s2 = s1;
            s1 = s0;
        }
        (s1 * s1 + s2 * s2 - coeff * s1 * s2).abs().sqrt() / samples.len() as f32
    }

    /// `LegatoEngine` stores the voice index a held note was given when its key
    /// went down, and the glide arm trusted that index on nothing but `active`.
    /// Freeing a run-dry voice with the key still held made the index
    /// recyclable *during* the hold: the next note-on takes the slot, and the
    /// remembered index then addresses a different, sounding note. Gliding it
    /// drags that note to the new pitch, so a slur silences an unrelated note
    /// mid-sound. Reachable on shipped banks — a non-looping zone held past the
    /// end of its recording is every `loopMode: "none"` percussion sustain and
    /// every pizzicato or spiccato note written longer than its sample.
    #[test]
    fn a_slur_must_not_glide_a_voice_that_no_longer_holds_the_note_it_was_stored_for() {
        /// 3 s at 48 kHz, long enough that the higher note is still ringing
        /// throughout the measurement window after its own pitch-up speed.
        const RING_FRAMES: u32 = 144_000;
        /// Blocks of 128 frames. The first note's recording is dry by 3 s.
        const BLOCKS_UNTIL_DRY: usize = 1_170; // 3.12 s
        const BLOCKS_BETWEEN: usize = 38; // ~0.1 s
        const BLOCKS_MEASURED: usize = 110; // ~0.29 s
        /// 200 Hz at the root key, transposed by the zone's own pitch
        /// correction: 13 semitones up for note 73, 2 for note 62.
        const HIGH_HZ: f32 = 423.86;
        const SLUR_HZ: f32 = 224.49;

        // Choir scales release by 1.0, so the free timing is the only variable.
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.begin_sample_bank("soprano");
        let data: Vec<f32> = (0..RING_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, RING_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
        zone.sample.end = RING_FRAMES;
        zone.sample.loop_mode = LoopMode::NoLoop;
        engine.add_zone(zone);
        engine.build_zone_map(1, 1).expect("zone map should build");
        engine.commit_sample_bank();

        // Key down and never lifted. Its recording runs out underneath it.
        engine.note_on(60, 100);
        render(&mut engine, BLOCKS_UNTIL_DRY);

        // Takes the slot note 60 just freed, and is 13 semitones away, so it
        // is outside the glide interval and triggers as a normal note.
        engine.note_on(73, 100);
        let before = render(&mut engine, BLOCKS_BETWEEN);
        let high_before = tone_magnitude(&before, HIGH_HZ);
        assert!(
            high_before > 1e-3,
            "the high note must be audible before the slur for this to measure \
             anything: magnitude {high_before}"
        );

        // Two semitones from the still-held note 60, so `find_closest_held`
        // picks 60 over 73 and the glide arm gets 60's stale voice index.
        engine.note_on(62, 100);
        let after = render(&mut engine, BLOCKS_MEASURED);
        let high_after = tone_magnitude(&after, HIGH_HZ);
        let slur_after = tone_magnitude(&after, SLUR_HZ);

        assert!(
            slur_after > 1e-3,
            "the slurred note must sound: magnitude {slur_after}"
        );
        assert!(
            high_after > high_before * 0.5,
            "the slur must leave the unrelated high note ringing: its \
             fundamental fell from {high_before} to {high_after} \
             ({:.1} dB) while the slurred note reads {slur_after}",
            20.0 * (high_after / high_before).log10()
        );
    }

    /// The RT invariant behind `crossfade_rate_for`, tested where it lives
    /// rather than through the engine. Completing the crossfade when the
    /// outgoing stream runs dry means an authored `crossfadeOutMs` can no
    /// longer reach the stall through `start_legato_transition` — the
    /// transition stream is always `NoLoop` and always ends — but the floor is
    /// still what guarantees the ramp advances, and `start_crossfade` hands it
    /// a stream that may loop indefinitely.
    ///
    /// The stall is not hypothetical: `tick` accumulates this rate into an
    /// `f32` in `[0, 1)`, and an `f32` add is a no-op once the addend drops
    /// below half the accumulator's ULP.
    #[test]
    fn a_crossfade_rate_always_advances_the_ramp() {
        /// Requested fade lengths in seconds, spanning the built-in glide
        /// times, plausible authored values, and lengths whose unfloored rate
        /// underflows outright.
        const REQUESTED_SECS: [f32; 8] =
            [0.0, 0.02, 0.15, 5.0, 300.0, 1_000.0, 10_000.0, 1_000_000.0];

        for requested in REQUESTED_SECS {
            let rate = crossfade_rate_for(requested, SAMPLE_RATE);
            // The binding case is an accumulator just under 1.0, where the ULP
            // is largest. If the add moves the value there, it moves it
            // everywhere below.
            let worst_case = 1.0_f32 - f32::EPSILON;
            assert!(
                worst_case + rate > worst_case,
                "a {requested} s crossfade produced rate {rate:e}, which does \
                 not advance an f32 accumulator near 1.0 — the ramp would \
                 stall there and the voice would never finish crossfading"
            );
        }
    }

    /// Equal power is the right law for two live streams and the wrong one for
    /// a live stream against silence. A transition recording is a short
    /// gesture, so any fade longer than it left `gain_old` weighting a stream
    /// reading 0.0 while `gain_new` held the arriving note under unity for the
    /// rest of the ramp — not a slow arrival but a hole in the line, measured
    /// at 29 dB below the default with a 100 ms recording under a 30 s fade.
    /// It bit the built-in 40-150 ms defaults too, wherever a bank's recording
    /// was shorter than the fade.
    #[test]
    fn a_fade_longer_than_its_transition_recording_still_reaches_full_level() {
        /// The transition recording is `SAMPLE_FRAMES` long — 100 ms, or 37
        /// blocks — so this window opens well after it has run out.
        const BLOCKS_AFTER_THE_RECORDING_ENDS: usize = 300;

        fn line_level_once_the_recording_is_gone(crossfade_out_ms: f32) -> f32 {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            let sustain_data: Vec<f32> = (0..SAMPLE_FRAMES)
                .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
                .collect();
            let transition_period = 6u32;
            let transition_data: Vec<f32> = (0..SAMPLE_FRAMES)
                .map(|frame| {
                    (frame % transition_period) as f32 / transition_period as f32 * 2.0 - 1.0
                })
                .collect();
            let sustain_sample = engine
                .add_sample(sustain_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("sustain sample should fit the bank");
            let transition_sample = engine
                .add_sample(transition_data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
                .expect("transition sample should fit the bank");
            engine.add_zone(wide_zone(
                0,
                sustain_sample,
                VelRange { lo: 0, hi: 127 },
                false,
            ));
            engine.build_zone_map(1, 1).expect("zone map should build");
            engine.add_legato_transition(LegatoTransition {
                interval: 4,
                transition_type: TransitionType::Slurred,
                dynamic: Dynamic::MF,
                sample_id: transition_sample,
                mic: None,
                crossfade_out_ms,
            });

            engine.note_on(60, 100);
            render(&mut engine, 4);
            engine.note_on(64, 100);
            render(&mut engine, 37);
            rms(&render(&mut engine, BLOCKS_AFTER_THE_RECORDING_ENDS))
        }

        // The 40 ms fast default finishes inside the recording, so this is the
        // line at its intended level.
        let default_fade = line_level_once_the_recording_is_gone(0.0);
        // Five seconds: the recording is 100 ms, so the remaining 98% of the
        // ramp used to run against silence.
        let long_fade = line_level_once_the_recording_is_gone(5_000.0);

        assert!(
            long_fade > default_fade * 0.8,
            "once the transition recording is gone the arriving note must be at \
             its own level: RMS {long_fade} under a 5 s fade against \
             {default_fade} under the default, {:.1} dB apart",
            20.0 * (long_fade / default_fade).log10()
        );
    }

    /// F14 — `loop_crossfade` is stored on every voice and was never read, so
    /// a loop whose start and end aren't waveform-continuous clicks on every
    /// repeat despite the doc promising a seam crossfade.
    #[test]
    fn loop_crossfade_smooths_the_seam_instead_of_clicking() {
        fn render_stepped_loop(loop_crossfade: u32) -> Vec<f32> {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 4);
            let loop_len = 480u32; // 10 ms at 48 kHz
            let loop_start = 240u32; // pre-roll the fade blends against
            let total = loop_start + loop_len;
            // A ramp that is continuous everywhere except the wrap from just
            // under +1.0 back to -1.0 isolates the loop-seam discontinuity:
            // it is the *only* click in the waveform, so `max_delta` below
            // measures the seam and nothing else. The ramp keeps its slope
            // through the pre-roll before `loop_start` — the fade consumes
            // that material, so it must lead into the loop continuously.
            let data: Vec<f32> = (0..total)
                .map(|i| (i as f32 - loop_start as f32) / loop_len as f32 * 2.0 - 1.0)
                .collect();
            let sample_id = engine
                .add_sample(data, total, 1, SAMPLE_RATE)
                .expect("test sample should fit the bank");
            engine.add_zone(Zone {
                id: 0,
                key: KeyRange { lo: 0, hi: 127 },
                vel: VelRange { lo: 0, hi: 127 },
                articulation: 0,
                rr_pos: 0,
                rr_len: 1,
                mic: 0,
                is_release: false,
                sample: SampleRef {
                    sample_id,
                    root_key: 60,
                    tune_cents: 0,
                    start: 0,
                    end: total,
                    loop_mode: LoopMode::Forward,
                    loop_start,
                    loop_end: total,
                    loop_crossfade,
                },
                amp_env: AdsrParams {
                    attack: 0.0001,
                    decay: 0.0001,
                    sustain: 1.0,
                    release: 0.2,
                },
                gain_db: 0.0,
            });
            engine.build_zone_map(1, 1).expect("zone map should build");
            engine.note_on(60, 100);
            render(&mut engine, 40)
        }

        fn max_delta(samples: &[f32]) -> f32 {
            samples
                .windows(2)
                .map(|pair| (pair[1] - pair[0]).abs())
                .fold(0.0_f32, f32::max)
        }

        let click_without = max_delta(&render_stepped_loop(0)[1024..]);
        let click_with = max_delta(&render_stepped_loop(96)[1024..]);

        assert!(
            click_with < click_without * 0.5,
            "loop_crossfade must smooth the seam discontinuity: \
             {click_without} -> {click_with}"
        );
        // A correct fade spreads the wrap's 2.0 discontinuity across its
        // 96-frame span, so the residual per-sample step is bounded by the
        // spread step plus the ramp's own slope. A shadow read anchored at
        // `loop_start + offset` instead hands over to the wrapped playhead
        // with a step of span × slope (0.4) — an order of magnitude above
        // this bound — while still passing the ratio check above.
        let residual_bound = (2.0 / 96.0 + 2.0 / 480.0) * 1.5;
        assert!(
            click_with < residual_bound,
            "the crossfaded seam still stepped by {click_with} against a correct-fade \
             residual bound of {residual_bound}; the shadow read is not converging on \
             loop_start"
        );
    }

    /// F14 — `PedalDeferredRelease::release_pedal` computes staggered timing
    /// per note and the callback discarded it as `_stagger`, so every
    /// deferred note-off fired in the same instant the pedal lifted.
    #[test]
    fn pedal_release_staggers_deferred_note_offs() {
        let mut engine = engine_with_sawtooth_zone_voices(4);
        // Three overlapping notes on one zone would otherwise trigger the
        // (unrelated) legato engine's synthetic glide, which reuses a voice
        // rather than allocating one per note — isolate the pedal-stagger
        // behaviour this test targets.
        engine.set_param("legato_enabled", 0.0);
        engine.handle_cc(64, 127); // sustain pedal down
        engine.note_on(60, 100);
        engine.note_on(62, 100);
        engine.note_on(64, 100);
        engine.note_off(60);
        engine.note_off(62);
        engine.note_off(64);
        render(&mut engine, 1);

        let is_releasing = |engine: &LevainEngine, note: u8| {
            engine
                .voice_pool
                .voices
                .iter()
                .any(|v| v.active && v.note == note && v.amp_env.is_releasing())
        };
        assert!(!is_releasing(&engine, 60));
        assert!(!is_releasing(&engine, 62));
        assert!(!is_releasing(&engine, 64));

        engine.handle_cc(64, 0); // lift the pedal

        // The first deferred note-off (zero stagger) fires synchronously
        // with the CC message; the audit finding is that the others used to
        // as well, instead of waiting out their computed stagger.
        assert!(
            is_releasing(&engine, 60),
            "the first deferred note-off must fire immediately"
        );
        assert!(
            !is_releasing(&engine, 62) || !is_releasing(&engine, 64),
            "later deferred note-offs must be staggered rather than releasing \
             in the same instant as the first"
        );

        // The largest computed stagger is well under 30 ms; render past it.
        render(&mut engine, 20);
        assert!(is_releasing(&engine, 62));
        assert!(is_releasing(&engine, 64));
    }

    fn is_note_releasing(engine: &LevainEngine, note: u8) -> bool {
        engine
            .voice_pool
            .voices
            .iter()
            .any(|v| v.active && v.note == note && v.amp_env.is_releasing())
    }

    /// Sustain is a continuous position, not a halfway latch: a note-off
    /// under CC64=63 defers, CC64=1 still holds, and only 0 lifts — firing
    /// the deferred note-offs through the same staggered release path a
    /// full-pedal lift uses.
    #[test]
    fn partial_sustain_position_holds_until_zero_then_releases_with_stagger() {
        let mut engine = engine_with_sawtooth_zone_voices(4);
        // Disable legato so three overlapping notes keep one voice each
        // (as in `pedal_release_staggers_deferred_note_offs`).
        engine.set_param("legato_enabled", 0.0);

        engine.handle_cc(64, 63); // a partial pedal position
        engine.note_on(60, 100);
        engine.note_on(62, 100);
        engine.note_on(64, 100);
        engine.note_off(60);
        engine.note_off(62);
        engine.note_off(64);
        render(&mut engine, 1);

        assert!(
            engine.expression.sustain_pedal,
            "a partial CC64 position must hold the pedal"
        );
        assert!(
            !is_note_releasing(&engine, 60) && !is_note_releasing(&engine, 62),
            "a note-off under a partial pedal position must defer"
        );

        engine.handle_cc(64, 1); // near-zero but still nonzero: still held
        render(&mut engine, 1);
        assert!(
            engine.expression.sustain_pedal,
            "CC64=1 is still a nonzero position and must hold the pedal"
        );
        assert!(
            !is_note_releasing(&engine, 60) && !is_note_releasing(&engine, 62),
            "the note-offs must stay deferred while any nonzero value holds"
        );

        engine.handle_cc(64, 0); // only 0 lifts the pedal

        assert!(
            !engine.expression.sustain_pedal,
            "only CC64=0 releases the pedal"
        );
        assert!(
            is_note_releasing(&engine, 60),
            "the first deferred note-off must fire immediately on the lift"
        );
        assert!(
            !is_note_releasing(&engine, 62) || !is_note_releasing(&engine, 64),
            "later deferred note-offs must be staggered rather than releasing \
             in the same instant as the first"
        );

        // The largest computed stagger is well under 30 ms; render past it.
        render(&mut engine, 20);
        assert!(is_note_releasing(&engine, 62));
        assert!(is_note_releasing(&engine, 64));
    }

    /// The pedal's falling edge fires exactly on a nonzero → 0 transition.
    /// A descent between nonzero positions (127 → 63 → 1) crosses the old
    /// `>= 64` latch threshold on the way and must not release anything.
    #[test]
    fn sustain_release_fires_only_on_the_nonzero_to_zero_edge() {
        let mut engine = engine_with_sawtooth_zone_voices(2);
        engine.set_param("legato_enabled", 0.0);
        engine.handle_cc(64, 127);
        engine.note_on(60, 100);
        engine.note_off(60);
        render(&mut engine, 1);
        assert!(
            !is_note_releasing(&engine, 60),
            "the pedal defers the note-off"
        );

        for value in [63, 1, 127] {
            engine.handle_cc(64, value);
            assert!(
                !is_note_releasing(&engine, 60),
                "CC64={value} is still a held position; the falling edge must \
                 not fire between nonzero values"
            );
        }

        engine.handle_cc(64, 0);
        assert!(
            is_note_releasing(&engine, 60),
            "the deferred note-off must fire exactly when the value reaches 0"
        );
    }

    #[test]
    fn fallback_sustain_deferred_note_off_releases_on_every_nonzero_to_zero_edge() {
        for seq in [&[127_u8, 0][..], &[127_u8, 63, 0][..]] {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.clear_zones();
            engine.handle_cc(64, seq[0]);
            engine.note_on(60, 100);
            render(&mut engine, 1);
            engine.note_off(60);
            render(&mut engine, 1);

            for &value in &seq[1..seq.len() - 1] {
                engine.handle_cc(64, value);
                render(&mut engine, 1);
            }

            assert!(
                engine.fallback.has_started_note(60),
                "fallback note 60 must remain held before CC64=0 for sequence {seq:?}"
            );
            assert!(
                engine.active_voice_count() > 0,
                "fallback voice must remain active before CC64=0 for sequence {seq:?}"
            );

            engine.handle_cc(64, 0);
            let tail = render(&mut engine, 1600);
            let final_block = &tail[tail.len() - 128..];
            assert!(
                !engine.fallback.has_started_note(60),
                "fallback note 60 must release after CC64=0 for sequence {seq:?}"
            );
            assert_eq!(
                engine.active_voice_count(),
                0,
                "fallback voices must drain to zero after CC64=0 for sequence {seq:?}"
            );
            assert_eq!(
                peak(final_block),
                0.0,
                "final block must be silent after fallback release for sequence {seq:?}"
            );
        }

        // Multi-note staggered pedal release with intermediate partial pedal step.
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.clear_zones();
        engine.handle_cc(64, 127);
        engine.note_on(60, 100);
        engine.note_on(64, 100);
        render(&mut engine, 1);
        engine.note_off(60);
        engine.note_off(64);
        render(&mut engine, 1);
        engine.handle_cc(64, 63);
        render(&mut engine, 1);

        assert!(
            engine.fallback.has_started_note(60) && engine.fallback.has_started_note(64),
            "both fallback notes must remain held before CC64=0"
        );
        assert!(
            engine.active_voice_count() > 0,
            "fallback voices must remain active before CC64=0"
        );

        engine.handle_cc(64, 0);
        let tail = render(&mut engine, 1600);
        let final_block = &tail[tail.len() - 128..];
        assert!(
            !engine.fallback.has_started_note(60),
            "first staggered fallback note 60 must release after CC64=0"
        );
        assert!(
            !engine.fallback.has_started_note(64),
            "staggered fallback note 64 must release after CC64=0"
        );
        assert_eq!(
            engine.active_voice_count(),
            0,
            "all staggered fallback voices must drain to zero after CC64=0"
        );
        assert_eq!(
            peak(final_block),
            0.0,
            "final block must be silent after staggered fallback release"
        );
    }

    // ── #1848: modelled release and crossfade legato, for banks that ship
    //    no recorded release or interval samples ──────────────────────────

    fn peak(samples: &[f32]) -> f32 {
        samples
            .iter()
            .fold(0.0_f32, |acc, value| acc.max(value.abs()))
    }

    /// One zone whose sample is loud for `loud_frames` and then silent, looped
    /// over its whole length — the shape every shipped Levain sustain zone has
    /// (`loopStart` 0, `loopEnd` = frame count), with the silent half standing
    /// in for the point past which there is nothing left to play.
    fn engine_with_half_silent_loop(release: f32, loud_frames: u32) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| {
                if frame >= loud_frames {
                    return 0.0;
                }
                (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0
            })
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
        zone.amp_env.release = release;
        engine.add_zone(zone);
        engine
            .build_zone_map(1, 1)
            .expect("test zone map should build");
        engine
    }

    /// A forward loop is SFZ's `loop_sustain`, not `loop_continuous`: the loop
    /// runs while the note is held, and "during the release phase, there's no
    /// looping". Every shipped bank loops the *whole* sustain sample with a
    /// zero-frame seam crossfade, so a release that kept looping wraps the
    /// playhead back onto the recording's own attack under the release fade.
    #[test]
    fn release_leaves_the_sustain_loop_instead_of_wrapping_into_the_attack() {
        // Loud for the first eighth of the sample, silent after. A note-off
        // taken inside the silent part must stay silent; only a wrap back to
        // frame 0 can make it sound again.
        let loud_frames = SAMPLE_FRAMES / 8;
        let mut engine = engine_with_half_silent_loop(5.0, loud_frames);

        engine.note_on(60, 100);
        let held = render(&mut engine, 4);
        assert!(
            peak(&held) > 0.1,
            "the held note must sound before the release is measured; got {}",
            peak(&held)
        );

        engine.note_off(60);
        // Render past the loop end (SAMPLE_FRAMES = 4800 frames = 37.5 blocks),
        // then measure the window a wrap would land the loud eighth in.
        render(&mut engine, 34);
        let after_the_loop_end = render(&mut engine, 4);

        assert!(
            peak(&after_the_loop_end) < peak(&held) * 0.02,
            "a released voice must run out of the sustain loop and stop, not \
             wrap back onto the sample's own attack: peak after the loop end \
             is {} against {} while held",
            peak(&after_the_loop_end),
            peak(&held)
        );
    }

    /// Crossfade legato with no interval sample: the incoming zone must enter
    /// at the outgoing voice's own playhead, not at frame 0, or every slur
    /// re-articulates the target zone's recorded onset.
    #[test]
    fn crossfade_legato_enters_the_new_zone_past_its_recorded_onset() {
        // Loud onset over the first half, quiet body after — an exaggerated
        // stand-in for a sustain sample's attack transient.
        const ONSET_FRAMES: u32 = SAMPLE_FRAMES / 2;
        const BODY_LEVEL: f32 = 0.15;

        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| {
                let level = if frame < ONSET_FRAMES {
                    1.0
                } else {
                    BODY_LEVEL
                };
                ((frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0) * level
            })
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        engine.add_zone(wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false));
        engine
            .build_zone_map(1, 1)
            .expect("test zone map should build");

        // Hold 60 until its playhead is well inside the quiet body (24 blocks
        // = 3072 frames, past the 2400-frame onset).
        engine.note_on(60, 100);
        render(&mut engine, 20);
        let body = render(&mut engine, 4);

        // Slur to 64. No transition sample is registered, so this is the
        // crossfade-legato fallback.
        engine.note_on(64, 100);
        // Eight blocks covers the 30 ms fast-legato crossfade almost entirely
        // while leaving the matched playhead short of the loop end.
        let slur = render(&mut engine, 8);

        assert!(
            peak(&slur) < peak(&body) * 3.0,
            "a crossfade slur must not re-articulate the target zone's onset: \
             peak across the transition is {} against {} for the body the \
             outgoing voice was already sounding, and the onset in this sample \
             is {:.1}x the body",
            peak(&slur),
            peak(&body),
            1.0 / BODY_LEVEL
        );
    }

    /// A long non-looping zone, so the release envelope — not the end of the
    /// sample — is what the tail measures.
    ///
    /// Loaded through the staged-bank path (`begin_sample_bank` …
    /// `commit_sample_bank`), because that is the only route the worklet
    /// actually drives: nothing in `src/` calls `LevainInstance::set_instrument`,
    /// so an instrument-derived behaviour wired only to that export would never
    /// reach a player.
    fn engine_with_long_dry_zone(instrument_id: &str) -> LevainEngine {
        engine_with_dry_zone_of(instrument_id, 96_000) // 2 s at 48 kHz
    }

    fn engine_with_dry_zone_of(instrument_id: &str, long_frames: u32) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.begin_sample_bank(instrument_id);
        let data: Vec<f32> = (0..long_frames)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, long_frames, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
        zone.sample.end = long_frames;
        zone.sample.loop_mode = LoopMode::NoLoop;
        // The release every shipped manifest carries for a sustaining
        // articulation, emitted by `scripts/download-levain-samples.ts` from
        // articulation type alone.
        zone.amp_env.release = 0.5;
        engine.add_zone(zone);
        engine
            .build_zone_map(1, 1)
            .expect("test zone map should build");
        assert!(
            engine.commit_sample_bank(),
            "the staged test bank should commit"
        );
        engine
    }

    /// A marimba is not a horn. Percussion and choir are the two families whose
    /// realism preset is neutral (`Instrument::Other` — no body, sympathetic,
    /// bow or breath contribution), so the difference between these two renders
    /// is the modelled release and nothing else.
    #[test]
    fn release_time_follows_the_instrument_family() {
        fn tail_rms(instrument_id: &str) -> f32 {
            let mut engine = engine_with_long_dry_zone(instrument_id);
            engine.note_on(60, 100);
            render(&mut engine, 4);
            engine.note_off(60);
            render(&mut engine, 320); // ~0.85 s of release
            rms(&render(&mut engine, 8))
        }

        let percussion = tail_rms("marimba");
        let choir = tail_rms("soprano");

        assert!(
            percussion > choir * 3.0,
            "an undamped percussion bar must ring on where a breath-stopped \
             voice does not: marimba tail RMS {percussion} against soprano \
             {choir} at the same point in the release"
        );
    }

    /// Timpani is the one percussion instrument here whose note-off is a
    /// physical damp — the player's hand on the head — where a marimba or
    /// glockenspiel bar is undamped and rings on regardless. Folding it into
    /// the struck-bar 4.6 would stretch every existing timpani part's note-off
    /// from ~2.3 s to ~10.4 s of ring. Its own recordings already say it is the
    /// shortest of the three (1.74 s against 2.31 and 2.50).
    #[test]
    fn timpani_damps_faster_than_an_undamped_struck_bar() {
        /// 8 s, so the recording still has audio to shape 3 s into the release
        /// and the voice is not freed by running dry instead.
        const LONG_FRAMES: u32 = 384_000;
        /// ~3 s of release at 128 frames a block, where a 1.75 s and a 2.3 s
        /// time constant are 3.6 dB apart rather than the 1 dB they differ by
        /// in the first second.
        const RELEASE_BLOCKS: usize = 1_125;

        fn tail_rms(instrument_id: &str) -> f32 {
            let mut engine = engine_with_dry_zone_of(instrument_id, LONG_FRAMES);
            engine.note_on(60, 100);
            render(&mut engine, 4);
            engine.note_off(60);
            render(&mut engine, RELEASE_BLOCKS);
            rms(&render(&mut engine, 8))
        }

        let timpani = tail_rms("timpani");
        let marimba = tail_rms("marimba");
        let choir = tail_rms("soprano");

        assert!(
            timpani < marimba * 0.8,
            "a damped drum must stop sooner than an undamped bar: timpani tail \
             RMS {timpani} against marimba {marimba} at the same point"
        );
        assert!(
            timpani > choir * 10.0,
            "it is still percussion, not the neutral default: timpani tail RMS \
             {timpani} against soprano {choir}"
        );
    }

    /// A struck bar: the whole natural ringdown is in the recording and there
    /// is no loop. All three shipped percussion banks are exactly this —
    /// marimba, glockenspiel and timpani each declare `sustain` zones with
    /// `loopMode: "none"` and `release: 0.5`, so they take the family scale on
    /// a zone whose sample stops of its own accord.
    fn engine_with_percussion_one_shot(
        instrument_id: &str,
        max_voices: usize,
        ring_frames: u32,
    ) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, max_voices);
        engine.begin_sample_bank(instrument_id);
        let data: Vec<f32> = (0..ring_frames)
            .map(|frame| {
                let ringdown = 1.0 - frame as f32 / ring_frames as f32;
                ((frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0) * ringdown
            })
            .collect();
        let sample_id = engine
            .add_sample(data, ring_frames, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
        zone.sample.end = ring_frames;
        zone.sample.loop_mode = LoopMode::NoLoop;
        zone.amp_env.release = 0.5;
        engine.add_zone(zone);
        engine
            .build_zone_map(1, 1)
            .expect("test zone map should build");
        assert!(
            engine.commit_sample_bank(),
            "the staged test bank should commit"
        );
        engine
    }

    /// The family model has to survive on the shape it was measured from. All
    /// three shipped percussion banks are non-looping one-shots, so a release
    /// model that only reached looping zones would leave the 4.6 tuned against
    /// recordings it can no longer affect. Freeing a run-dry voice does not
    /// cost this: the slot is reclaimed only once the recording has nothing
    /// left to read, which is after the whole window measured here.
    #[test]
    fn the_family_release_still_shapes_a_percussion_one_shot() {
        const RING_FRAMES: u32 = 110_400; // 2.3 s, the measured marimba ringdown
        const BLOCKS_AFTER_OFF: usize = 375; // 1.0 s, well inside the recording

        fn tail_rms(instrument_id: &str) -> f32 {
            let mut engine = engine_with_percussion_one_shot(instrument_id, 8, RING_FRAMES);
            engine.note_on(60, 100);
            render(&mut engine, 38);
            engine.note_off(60);
            render(&mut engine, BLOCKS_AFTER_OFF);
            rms(&render(&mut engine, 8))
        }

        let percussion = tail_rms("marimba");
        let choir = tail_rms("soprano");

        assert!(
            percussion > choir * 3.0,
            "letting go of a mallet must not damp the bar: marimba one-shot \
             tail RMS {percussion} against soprano {choir} one second after \
             note-off, with the recording still playing in both"
        );
    }

    /// Saturated pool drives a genuine steal and selects the releasing quiet note
    /// rather than any of the loud held sounding notes.
    #[test]
    fn a_note_on_must_not_steal_a_sounding_voice_while_run_dry_ones_hold_the_pool() {
        const POOL: usize = 4;
        const RING_FRAMES: u32 = 48_000; // 1.0 s at 48 kHz

        let mut engine = engine_with_percussion_one_shot("marimba", POOL, RING_FRAMES);
        engine.set_param("legato_enabled", 0.0);

        // Fill pool with 3 loud sustaining notes held indefinitely
        engine.note_on(60, 100);
        engine.note_on(62, 100);
        engine.note_on(64, 100);
        render(&mut engine, 10);

        // Trigger 4th note at lower velocity and release it so it decays in release
        engine.note_on(65, 30);
        render(&mut engine, 5);
        engine.note_off(65);
        render(&mut engine, 20);

        // All 4 voices are active: pool is saturated
        assert_eq!(
            engine.voice_pool.active_count(),
            POOL,
            "all pool slots must be active to force a steal"
        );

        // Stolen voice index from allocate() must be voice 3 (note 65, releasing and quietest)
        let victim_idx = engine.voice_pool.allocate();
        assert_eq!(
            victim_idx, 3,
            "stealing candidate must be voice 3 (the releasing quiet note), not voices 0..2 (loud held notes)"
        );

        // Trigger 5th note on saturated pool: should steal voice 3
        engine.note_on(67, 100);

        assert_eq!(
            engine.voice_pool.voices[0].note, 60,
            "voice 0 must still hold note 60"
        );
        assert_eq!(
            engine.voice_pool.voices[1].note, 62,
            "voice 1 must still hold note 62"
        );
        assert_eq!(
            engine.voice_pool.voices[2].note, 64,
            "voice 2 must still hold note 64"
        );
        assert_eq!(
            engine.voice_pool.voices[3].note, 67,
            "voice 3 was stolen and must now hold note 67"
        );
    }

    #[test]
    fn stop_cancels_staggered_pedal_release_before_retrigger() {
        let mut engine = engine_with_sawtooth_zone();
        engine.set_param("legato_enabled", 0.0);
        engine.handle_cc(64, 127);
        engine.note_on(60, 100);
        engine.note_on(62, 100);
        engine.note_off(60);
        engine.note_off(62);
        engine.handle_cc(64, 0);
        assert_eq!(engine.pending_staggered_count, 1);
        assert_eq!(engine.pending_staggered_releases[0].0, 62);
        let stagger_frames = engine.pending_staggered_releases[0].4 as usize;
        assert!(stagger_frames > 0);

        engine.all_notes_off();
        engine.note_on(62, 100);
        let fresh = engine
            .voice_pool
            .voices
            .iter()
            .position(|voice| voice.active && voice.note == 62 && !voice.amp_env.is_releasing())
            .expect("fresh note must be held");
        render(&mut engine, stagger_frames.div_ceil(128) + 1);
        let voice = &engine.voice_pool.voices[fresh];
        assert!(
            voice.active && !voice.amp_env.is_releasing(),
            "a release queued before Stop must not release the retriggered note"
        );
    }

    #[test]
    fn stop_retrigger_keeps_two_layer_note_audible_through_cc1_changes() {
        let mut engine = two_velocity_layer_engine();
        engine.set_param("legato_enabled", 0.0);
        engine.handle_cc(64, 127);
        engine.note_on(58, 58);
        engine.note_on(60, 58);
        engine.note_off(58);
        engine.note_off(60);
        engine.handle_cc(64, 0);
        assert_eq!(engine.pending_staggered_count, 1);
        assert_eq!(engine.pending_staggered_releases[0].0, 60);
        let stagger = engine.pending_staggered_releases[0].4 as usize;
        assert!(stagger > 0);

        engine.all_notes_off();
        engine.note_on(60, 58);
        let fresh = engine
            .voice_pool
            .voices
            .iter()
            .position(|voice| voice.active && voice.note == 60 && !voice.amp_env.is_releasing())
            .expect("retrigger must create a held voice");
        assert!(engine.voice_pool.voices[fresh].playback[0].active);
        assert!(engine.voice_pool.voices[fresh].layer_secondary[0].active);
        render(&mut engine, stagger.div_ceil(128) + 100);
        assert!(engine
            .voice_pool
            .voices
            .iter()
            .enumerate()
            .all(|(index, voice)| index == fresh || !voice.active));

        for cc1 in [0, 28, 52, 72, 94, 82, 38, 20, 127] {
            engine.handle_cc(1, cc1);
            let output = render(&mut engine, 24);
            for samples in output.as_chunks::<480>().0 {
                assert!(rms(samples) > 1e-3, "held note fell silent at CC1 {cc1}");
            }
            let voice = &engine.voice_pool.voices[fresh];
            assert!(voice.active && !voice.amp_env.is_releasing());
        }
        settled_cc1(&mut engine, 0);
        let low = render(&mut engine, 50);
        settled_cc1(&mut engine, 127);
        let high = render(&mut engine, 50);
        let low_tone = tone_amplitude(&low[1600..], 110.0);
        let low_opposite = tone_amplitude(&low[1600..], 440.0);
        let high_tone = tone_amplitude(&high[1600..], 440.0);
        let high_opposite = tone_amplitude(&high[1600..], 110.0);
        assert!(low_tone > 0.02 && low_tone > low_opposite);
        assert!(high_tone > 0.02 && high_tone > high_opposite);

        engine.handle_cc(64, 127);
        engine.note_off(60);
        assert!(engine.voice_pool.voices[fresh].active);
        assert!(!engine.voice_pool.voices[fresh].amp_env.is_releasing());
        engine.handle_cc(64, 0);
        render(&mut engine, 100);
        assert!(!engine.voice_pool.voices[fresh].active);
        assert_eq!(engine.active_voice_count(), 0);
    }

    #[test]
    fn all_notes_off_clears_release_tracker_and_pedal_deferred() {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        engine.set_param("legato_enabled", 0.0);
        let data: Vec<f32> = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let full_vel = VelRange { lo: 0, hi: 127 };
        engine.add_zone(wide_zone(0, sample_id, full_vel, false));
        engine.add_zone(wide_zone(1, sample_id, full_vel, true));
        engine.build_zone_map(1, 1).expect("zone map should build");

        // ── 1. Release tracker is cleared on all_notes_off ────────────────
        engine.note_on(60, 100);
        render(&mut engine, 400);
        assert!(
            engine.active_voice_count() > 0,
            "voice should be sounding before all_notes_off"
        );

        // Transport stop.
        engine.all_notes_off();

        // Render remaining release decay so voice pool returns to idle.
        render(&mut engine, 200);
        assert_eq!(
            engine.active_voice_count(),
            0,
            "all sounding voices should have decayed to silence"
        );

        // A trailing note_off arriving after all_notes_off for the pre-reset note
        // must NOT fire a release trigger. If release_tracker.clear_all() was omitted,
        // note_start_times[60] would still be non-zero and trigger a release voice.
        engine.note_off(60);
        assert_eq!(
            engine.active_voice_count(),
            0,
            "all_notes_off must clear release_tracker so subsequent note_off cannot \
             fire release triggers from pre-reset note timestamps"
        );

        // ── 2. Pedal deferred queue is cleared on all_notes_off ───────────
        // Hold sustain pedal down, trigger and release notes so they are deferred.
        engine.handle_cc(64, 127);
        engine.note_on(60, 100);
        engine.note_off(60); // deferred
        engine.note_on(62, 100);
        engine.note_off(62); // deferred
        render(&mut engine, 1);

        // Transport stop while pedal is held.
        engine.all_notes_off();
        render(&mut engine, 200);
        assert_eq!(engine.active_voice_count(), 0);

        // Start a fresh note 60 while pedal is still down.
        engine.note_on(60, 100);
        render(&mut engine, 1);

        let is_releasing = |engine: &LevainEngine, note: u8| {
            engine
                .voice_pool
                .voices
                .iter()
                .any(|v| v.active && v.note == note && v.amp_env.is_releasing())
        };
        assert!(
            !is_releasing(&engine, 60),
            "newly triggered note 60 must be active and not releasing"
        );

        // Now release the sustain pedal.
        engine.handle_cc(64, 0);

        // If pedal_deferred.clear() was omitted from all_notes_off, the stale
        // deferred release for note 60 would now execute and prematurely release note 60.
        assert!(
            !is_releasing(&engine, 60),
            "lifting pedal after all_notes_off must not fire stale deferred note-offs \
             and release newly held notes"
        );

        // If pedal_deferred.clear() was omitted, note 62 would also be queued into
        // pending_staggered_releases.
        assert_eq!(
            engine.pending_staggered_count,
            0,
            "all_notes_off must clear pedal_deferred so no staggered releases are queued on pedal lift"
        );

        // Render past any stagger window and verify note 60 is still held, not released.
        render(&mut engine, 30);
        assert!(
            !is_releasing(&engine, 60),
            "new note 60 must remain held and sounding across blocks"
        );
    }

    /// First rendered frame that is not silent.
    fn onset_frame(samples: &[f32]) -> Option<usize> {
        samples.iter().position(|sample| sample.abs() > 1e-6)
    }

    /// A sawtooth engine with humanize off, so the ensemble attack spread is
    /// the only onset offset in play.
    fn ensemble_engine(ensemble_timing: bool) -> LevainEngine {
        let mut engine = engine_with_sawtooth_zone();
        engine.set_param("humanize", 0.0);
        engine.set_param("ensemble_timing", if ensemble_timing { 1.0 } else { 0.0 });
        engine
    }

    fn render_lone_note(note: u8, ensemble_timing: bool) -> Vec<f32> {
        let mut engine = ensemble_engine(ensemble_timing);
        engine.note_on(note, 100);
        render(&mut engine, 12)
    }

    fn ensemble_legato_engine(recorded_transition: bool, loop_mode: LoopMode) -> LevainEngine {
        let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
        let data = (0..SAMPLE_FRAMES)
            .map(|frame| (frame % PERIOD_FRAMES) as f32 / PERIOD_FRAMES as f32 * 2.0 - 1.0)
            .collect();
        let sample_id = engine
            .add_sample(data, SAMPLE_FRAMES, 1, SAMPLE_RATE)
            .expect("test sample should fit the bank");
        let mut zone = wide_zone(0, sample_id, VelRange { lo: 0, hi: 127 }, false);
        zone.sample.loop_mode = loop_mode;
        engine.add_zone(zone);
        engine.build_zone_map(1, 1).expect("zone map should build");
        if recorded_transition {
            engine.add_legato_transition(LegatoTransition {
                interval: 2,
                transition_type: TransitionType::Slurred,
                dynamic: Dynamic::MF,
                sample_id,
                mic: None,
                crossfade_out_ms: 20.0,
            });
        }
        engine.set_param("humanize", 0.0);
        engine.set_param("ensemble_timing", 1.0);
        engine
    }

    #[test]
    fn a_delayed_same_pitch_attack_replaces_its_predecessor_on_the_new_member_channel() {
        for at_last_silent_frame in [false, true] {
            let mut engine = ensemble_legato_engine(false, LoopMode::Forward);
            engine.set_param("attack_spread", 3.23);
            engine.note_on_with_channel(67, 100, 2);
            if at_last_silent_frame {
                assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
            }
            engine.note_on_with_channel(67, 100, 3);
            assert_eq!(engine.active_voice_count(), 1);
            assert_eq!(active_voices_at(&engine, 67), vec![(3, true, 0.0)]);
            engine.note_expression(67, 2, -12.0, 0.0, 0.0);
            engine.note_expression(67, 3, 12.0, 0.0, 0.0);
            assert_eq!(active_voices_at(&engine, 67), vec![(3, true, 12.0)]);
            engine.note_off_on_channel(67, 2);
            assert_eq!(active_voices_at(&engine, 67), vec![(3, true, 12.0)]);
            engine.note_off_on_channel(67, 3);
            assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
            assert_eq!(engine.active_voice_count(), 0);
        }
    }

    #[test]
    fn queued_legato_replacements_keep_one_voice_and_member_channel_ownership() {
        for recorded_transition in [false, true] {
            let mut reference = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
            reference.note_on_with_channel(64, 100, 4);
            let expected = render(&mut reference, 8);

            let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
            engine.note_on_with_channel(60, 100, 2);
            engine.note_on_with_channel(62, 100, 3);
            engine.note_on_with_channel(64, 100, 4);
            // Each queued replacement rebinds its held slot to the active
            // voice, so the third note replaces the second on that same voice.
            assert_eq!(engine.active_voice_count(), 1);
            assert_eq!(active_voices_at(&engine, 60), vec![]);
            assert_eq!(active_voices_at(&engine, 62), vec![]);
            assert_eq!(active_voices_at(&engine, 64), vec![(4, true, 0.0)]);
            engine.note_off_on_channel(60, 2);
            assert_eq!(engine.active_voice_count(), 1);
            engine.note_off_on_channel(62, 3);
            assert_eq!(engine.active_voice_count(), 1);
            assert_eq!(render(&mut engine, 8), expected);
            engine.note_expression(64, 2, -12.0, 0.0, 0.0);
            engine.note_expression(64, 3, -6.0, 0.0, 0.0);
            assert_eq!(active_voices_at(&engine, 64), vec![(4, true, 0.0)]);
            engine.note_expression(64, 4, 12.0, 0.0, 0.0);
            assert_eq!(active_voices_at(&engine, 64), vec![(4, true, 12.0)]);
        }
    }

    #[test]
    fn cancelling_a_queued_bowed_replacement_leaves_no_unheard_predecessor_or_burst() {
        for recorded_transition in [false, true] {
            let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
            engine.set_instrument("violin-1");
            engine.note_on_with_channel(60, 100, 2);
            engine.note_on_with_channel(62, 100, 3);
            assert_eq!(engine.active_voice_count(), 1);
            engine.note_off_on_channel(60, 2);
            engine.note_off_on_channel(62, 3);
            assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
            assert_eq!(engine.active_voice_count(), 0);
        }
    }

    #[test]
    fn an_unheard_replaced_bowed_note_does_not_leave_a_deferred_release() {
        for recorded_transition in [false, true] {
            let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
            engine.set_instrument("violin-1");
            engine.note_on_with_channel(60, 100, 2);
            engine.note_on_with_channel(62, 100, 3);
            engine.handle_cc(64, 127);
            engine.note_off_on_channel(60, 2);
            assert!(!engine.pedal_deferred.has_deferred());
            engine.note_off_on_channel(62, 3);
            assert!(engine.pedal_deferred.has_deferred());
            engine.handle_cc(64, 0);
            assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
            assert_eq!(engine.active_voice_count(), 0);
        }
    }

    fn sounding_bowed_legato_engine(recorded_transition: bool) -> LevainEngine {
        let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
        engine.set_instrument("violin-1");
        engine.set_param("ensemble_timing", 0.0);
        engine.note_on_with_channel(60, 100, 2);
        render(&mut engine, 8);
        engine.note_on_with_channel(62, 100, 3);
        render(&mut engine, 8);
        engine
    }

    #[test]
    fn a_heard_bowed_legato_destination_keeps_its_realism_release() {
        for recorded_transition in [false, true] {
            let mut actual = sounding_bowed_legato_engine(recorded_transition);
            let mut without_burst = sounding_bowed_legato_engine(recorded_transition);
            actual.note_off_on_channel(62, 3);
            without_burst.voice_pool.release_note(62);
            let expected = render(&mut without_burst, 8);
            let released = render(&mut actual, 8);
            assert!(released
                .iter()
                .zip(&expected)
                .any(|(sample, reference)| (sample - reference).abs() > 1e-6));
        }
    }

    #[test]
    fn a_repeated_bowed_note_off_does_not_restart_the_existing_legato_release_tail() {
        for recorded_transition in [false, true] {
            let mut once = sounding_bowed_legato_engine(recorded_transition);
            let mut twice = sounding_bowed_legato_engine(recorded_transition);
            once.note_off_on_channel(62, 3);
            twice.note_off_on_channel(62, 3);
            assert_eq!(render(&mut twice, 1), render(&mut once, 1));
            twice.note_off_on_channel(62, 3);
            let expected = render(&mut once, 8);
            assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
            assert_eq!(render(&mut twice, 8), expected);
        }
    }

    #[test]
    fn a_heard_fallback_note_keeps_its_bowed_realism_release() {
        fn prepared() -> LevainEngine {
            let mut engine = LevainEngine::new(SAMPLE_RATE, 8);
            engine.clear_zones();
            engine.set_instrument("violin-1");
            engine.note_on(60, 100);
            assert!(render(&mut engine, 8)
                .iter()
                .any(|sample| sample.abs() > 1e-6));
            assert!(engine.fallback.has_started_note(60));
            assert!(!engine.fallback.has_started_note(62));
            engine
        }

        let mut actual = prepared();
        let mut without_burst = prepared();
        actual.note_off(60);
        without_burst.fallback.note_off(60);
        let expected = render(&mut without_burst, 8);
        assert!(!actual.fallback.has_started_note(60));
        assert!(render(&mut actual, 8)
            .iter()
            .zip(&expected)
            .any(|(sample, reference)| (sample - reference).abs() > 1e-6));
    }

    #[test]
    fn seeded_humanized_queued_notes_keep_one_continuous_legato_voice() {
        let mut engine = engine_with_sawtooth_zone_voices(64);
        engine.set_instrument("violin-1");
        for index in 0..64 {
            engine.note_on((21 + index * 87 / 64) as u8, 100);
        }
        assert_eq!(engine.active_voice_count(), 1);
        render(&mut engine, 128);
        assert_eq!(engine.active_voice_count(), 1);
    }

    #[test]
    fn a_spent_legato_source_starts_a_complete_fresh_attack_on_both_transition_routes() {
        for recorded_transition in [false, true] {
            let mut fresh = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
            fresh.note_on(62, 100);
            let expected = render(&mut fresh, 8);

            let mut spent = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
            spent.note_on(60, 100);
            let predecessor = render(&mut spent, 42);
            assert!(predecessor[41 * 128..].iter().all(|sample| *sample == 0.0));
            assert_eq!(spent.active_voice_count(), 0);
            spent.note_on(62, 100);
            let actual = render(&mut spent, 8);

            assert!(onset_frame(&expected).is_some_and(|frame| frame > 0));
            assert_eq!(
                actual, expected,
                "a spent held source must give the same fresh attack as an isolated note; \
                 recorded transition: {recorded_transition}"
            );
        }
    }

    #[test]
    fn an_unheard_legato_source_cannot_skip_the_next_notes_fresh_attack() {
        for recorded_transition in [false, true] {
            let mut fresh = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
            fresh.set_param("attack_spread", 3.23);
            fresh.note_on(69, 100);
            let expected = render(&mut fresh, 8);

            let mut pending = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
            pending.set_param("attack_spread", 3.23);
            assert_eq!(
                pending.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
                128
            );
            pending.note_on(67, 100);
            assert!(render(&mut pending, 1).iter().all(|sample| *sample == 0.0));
            pending.note_on(69, 100);
            pending.note_off(67);

            assert!(onset_frame(&expected).is_some_and(|frame| frame > 0));
            assert_eq!(
                render(&mut pending, 8),
                expected,
                "a source at its last silent frame has no sounding line to continue; \
                 recorded transition: {recorded_transition}"
            );
        }
    }

    #[test]
    fn an_unheard_replacement_still_owns_the_next_synthetic_glide() {
        let mut engine = ensemble_legato_engine(false, LoopMode::Forward);
        engine.set_param("attack_spread", 3.23);
        assert_eq!(
            engine.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
            128
        );
        engine.note_on(67, 100);
        assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
        engine.note_on(69, 100);
        assert_eq!(engine.active_voice_count(), 1);
        assert!(render(&mut engine, 8)
            .iter()
            .any(|sample| sample.abs() > 1e-6));

        engine.note_on(71, 100);

        assert_eq!(
            engine.active_voice_count(),
            1,
            "the third note must follow the replacement voice that actually sounded"
        );
        assert!(render(&mut engine, 8)
            .iter()
            .any(|sample| sample.abs() > 1e-6));
    }

    #[test]
    fn a_fresh_legato_fallback_starts_bowed_realism_on_its_audible_frame() {
        fn prepared(recorded_transition: bool, ensemble_timing: bool) -> LevainEngine {
            let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::NoLoop);
            engine.note_on(60, 100);
            render(&mut engine, 42);
            assert_eq!(engine.active_voice_count(), 0);
            // The spent predecessor was neutral, so no earlier bow burst
            // or resonant tail can obscure the new attack's onset.
            engine.set_instrument("violin-1");
            engine.set_param("ensemble_timing", if ensemble_timing { 1.0 } else { 0.0 });
            engine
        }

        for recorded_transition in [false, true] {
            let mut off = prepared(recorded_transition, false);
            off.note_on(62, 100);
            let undelayed = render(&mut off, 8);
            let mut on = prepared(recorded_transition, true);
            let delay = on.ensemble_timing.onset_delay_samples(62, SAMPLE_RATE) as usize;
            on.note_on(62, 100);
            let delayed = render(&mut on, 8);

            assert!(delayed[..delay].iter().all(|sample| *sample == 0.0));
            assert!(undelayed.iter().any(|sample| sample.abs() > 1e-6));
            assert_eq!(
                &delayed[delay..],
                &undelayed[..undelayed.len() - delay],
                "the bow burst must move with the sample attack; \
                 recorded transition: {recorded_transition}"
            );
        }
    }

    #[test]
    fn a_sounding_legato_source_keeps_both_transition_routes_continuous() {
        fn prepared(recorded_transition: bool) -> LevainEngine {
            let mut engine = ensemble_legato_engine(recorded_transition, LoopMode::Forward);
            engine.set_param("ensemble_timing", 0.0);
            engine.note_on(60, 100);
            assert!(render(&mut engine, 8)
                .iter()
                .any(|sample| sample.abs() > 1e-6));
            engine
        }

        for recorded_transition in [false, true] {
            let mut off = prepared(recorded_transition);
            off.note_on(62, 100);
            let expected = render(&mut off, 8);
            let mut on = prepared(recorded_transition);
            on.set_param("ensemble_timing", 1.0);
            on.note_on(62, 100);
            let incoming = on
                .voice_pool
                .voices
                .iter()
                .find(|voice| voice.active && voice.note == 62)
                .expect("the slur must have an incoming voice");
            assert!(incoming.crossfading);
            assert!(!incoming.attack_is_pending());
            let actual = render(&mut on, 8);

            assert!(expected[..128].iter().any(|sample| sample.abs() > 1e-6));
            assert_eq!(
                actual, expected,
                "ensemble timing must leave a sounding slur continuous; \
                 recorded transition: {recorded_transition}"
            );
        }
    }

    #[test]
    fn ensemble_timing_delays_each_attack_by_its_pitch_offset_sample_for_sample() {
        let spread_ms = ensemble_engine(true).ensemble_timing.attack_spread_ms;
        let spread_frames = (spread_ms / 1000.0 * SAMPLE_RATE) as usize;
        let notes = [48_u8, 55, 60, 64, 67, 72];
        let mut delays = Vec::with_capacity(notes.len());
        for note in notes {
            let off = render_lone_note(note, false);
            let on = render_lone_note(note, true);
            assert_eq!(
                onset_frame(&off),
                Some(0),
                "with ensemble timing off note {note} must start on its own frame"
            );
            let delay = onset_frame(&on).expect("a delayed note must still sound");
            assert!(
                delay < spread_frames,
                "note {note} waited {delay} frames, past the {spread_ms} ms spread"
            );
            assert_eq!(
                delay as u32,
                ensemble_engine(true)
                    .ensemble_timing
                    .onset_delay_samples(note, SAMPLE_RATE),
                "note {note} must start exactly on its declared onset offset"
            );
            assert_eq!(
                &on[delay..],
                &off[..off.len() - delay],
                "the delayed attack of note {note} must be the undelayed one moved, not a different sound"
            );
            delays.push(delay);
        }
        let mut distinct = delays.clone();
        distinct.sort_unstable();
        distinct.dedup();
        assert!(
            distinct.len() > notes.len() / 2,
            "notes struck together must land at different moments, got {delays:?}"
        );
    }

    #[test]
    fn bowed_and_wind_realism_start_with_the_fresh_ensemble_attack() {
        for instrument in ["violin-1", "flute"] {
            let mut off = ensemble_engine(false);
            off.set_instrument(instrument);
            off.set_param("legato_enabled", 0.0);
            off.note_on(64, 100);
            let undelayed = render(&mut off, 12);
            let mut on = ensemble_engine(true);
            on.set_instrument(instrument);
            on.set_param("legato_enabled", 0.0);
            let delay = on.ensemble_timing.onset_delay_samples(64, SAMPLE_RATE) as usize;
            on.note_on(64, 100);
            let delayed = render(&mut on, 12);
            assert!(delayed[..delay].iter().all(|sample| *sample == 0.0));
            assert_eq!(&delayed[delay..], &undelayed[..undelayed.len() - delay]);
        }
    }

    #[test]
    fn a_cancelled_fresh_bowed_attack_never_emits_ghost_pcm() {
        for stop_all in [false, true] {
            let mut engine = ensemble_engine(true);
            engine.set_instrument("violin-1");
            engine.note_on_with_channel(67, 100, 3);
            assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
            if stop_all {
                engine.all_notes_off();
            } else {
                engine.note_off_on_channel(67, 3);
            }
            assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
            assert_eq!(engine.active_voice_count(), 0);
        }
    }

    #[test]
    fn a_bowed_attack_cancelled_after_its_last_silent_frame_never_starts() {
        for stop_all in [false, true] {
            let mut engine = ensemble_engine(true);
            engine.set_instrument("violin-1");
            engine.set_param("legato_enabled", 0.0);
            engine.set_param("attack_spread", 3.23);
            assert_eq!(
                engine.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
                128
            );
            engine.note_on_with_channel(67, 100, 3);
            assert!(render(&mut engine, 1).iter().all(|sample| *sample == 0.0));
            let voice = engine
                .voice_pool
                .voices
                .iter()
                .find(|voice| voice.active)
                .unwrap();
            assert!(voice.attack_is_pending());
            assert_eq!(voice.amp_env.current_level(), 0.0);
            if stop_all {
                engine.all_notes_off();
            } else {
                engine.note_off_on_channel(67, 3);
            }
            assert!(render(&mut engine, 8).iter().all(|sample| *sample == 0.0));
            assert_eq!(engine.active_voice_count(), 0);
        }
    }

    #[test]
    fn cancelling_a_pending_attack_preserves_an_independent_sounding_release_tail() {
        fn prepared() -> LevainEngine {
            let mut engine = ensemble_engine(true);
            engine.set_instrument("violin-1");
            engine.set_param("legato_enabled", 0.0);
            engine.note_on(60, 100);
            render(&mut engine, 8);
            engine.note_off(60);
            engine
        }
        let mut reference = prepared();
        let mut pending = prepared();
        pending.note_on_with_channel(67, 100, 3);
        assert_eq!(render(&mut pending, 1), render(&mut reference, 1));
        pending.note_off_on_channel(67, 3);
        let actual = render(&mut pending, 8);
        let expected = render(&mut reference, 8);
        assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
        assert_eq!(actual, expected);
    }

    #[test]
    fn cancelling_a_pending_same_pitch_attack_preserves_the_released_voice_tail() {
        fn prepared(tail_channel: u8) -> LevainEngine {
            let mut engine = ensemble_engine(true);
            engine.set_instrument("violin-1");
            engine.set_param("legato_enabled", 0.0);
            engine.set_param("attack_spread", 3.23);
            assert_eq!(
                engine.ensemble_timing.onset_delay_samples(67, SAMPLE_RATE),
                128
            );
            engine.note_on_with_channel(67, 100, tail_channel);
            assert!(render(&mut engine, 8)
                .iter()
                .any(|sample| sample.abs() > 1e-6));
            engine.note_off_on_channel(67, tail_channel);
            render(&mut engine, 1);
            engine
        }

        for tail_channel in [2, 3] {
            for off_channel in [None, Some(3)] {
                let mut reference = prepared(tail_channel);
                let mut pending = prepared(tail_channel);
                pending.note_on_with_channel(67, 100, 3);
                assert_eq!(render(&mut pending, 1), render(&mut reference, 1));
                assert!(pending.voice_pool.voices.iter().any(|voice| {
                    voice.active && voice.held && voice.note == 67 && voice.attack_is_pending()
                }));
                assert!(pending.voice_pool.voices.iter().any(|voice| {
                    voice.active && !voice.held && voice.note == 67 && !voice.attack_is_pending()
                }));
                match off_channel {
                    Some(channel) => pending.note_off_on_channel(67, channel),
                    None => pending.note_off(67),
                }
                let actual = render(&mut pending, 8);
                let expected = render(&mut reference, 8);
                assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
                assert_eq!(
                    actual, expected,
                    "tail channel {tail_channel}, note-off channel {off_channel:?}: \
                     an unheard attack must not restart the prior note's bow release"
                );
                assert_eq!(pending.active_voice_count(), reference.active_voice_count());
            }
        }
    }

    #[test]
    fn a_pending_same_pitch_attack_does_not_suppress_a_held_voices_bowed_release() {
        fn prepared() -> LevainEngine {
            let mut engine = ensemble_engine(true);
            engine.set_instrument("violin-1");
            engine.set_param("legato_enabled", 0.0);
            engine.set_param("attack_spread", 3.23);
            engine.note_on_with_channel(67, 100, 3);
            render(&mut engine, 8);
            engine
        }

        let mut reference = prepared();
        let mut pending = prepared();
        pending.note_on_with_channel(67, 100, 3);
        assert_eq!(render(&mut pending, 1), render(&mut reference, 1));
        assert!(pending.voice_pool.voices.iter().any(|voice| {
            voice.active && voice.held && voice.note == 67 && !voice.attack_is_pending()
        }));
        assert!(pending.voice_pool.voices.iter().any(|voice| {
            voice.active && voice.held && voice.note == 67 && voice.attack_is_pending()
        }));

        pending.note_off_on_channel(67, 3);
        reference.note_off_on_channel(67, 3);

        let actual = render(&mut pending, 8);
        let expected = render(&mut reference, 8);
        assert!(expected.iter().any(|sample| sample.abs() > 1e-6));
        assert_eq!(
            actual, expected,
            "a sounded held note still needs its release when another attack is pending"
        );
        assert_eq!(pending.active_voice_count(), reference.active_voice_count());
    }

    #[test]
    fn an_ensemble_onset_does_not_depend_on_what_the_engine_played_before() {
        // A fresh engine is what an offline render starts from; a live engine
        // has a history of notes behind it. Both must place the attack alike.
        let fresh = render_lone_note(64, true);

        let mut seasoned = ensemble_engine(true);
        for note in [60_u8, 62, 67, 64, 71] {
            seasoned.note_on(note, 90);
            render(&mut seasoned, 3);
            seasoned.note_off(note);
        }
        render(&mut seasoned, 200);
        assert_eq!(
            seasoned.active_voice_count(),
            0,
            "every earlier note must have died away before the comparison note"
        );
        seasoned.note_on(64, 100);
        let replayed = render(&mut seasoned, 12);

        assert!(onset_frame(&fresh).is_some_and(|frame| frame > 0));
        assert_eq!(onset_frame(&replayed), onset_frame(&fresh));
        assert_eq!(
            replayed, fresh,
            "a note must render identically whatever the engine played before it"
        );
    }
}
