//! Top-level Crumbs Engine.
//!
//! Owns the voice pool, sample pool reference, and command queue.
//! Designed for real-time audio thread usage — `process_block()` performs
//! zero allocation and zero blocking. All parameter changes arrive via
//! the command queue (SPSC ring buffer from `rtrb`).
//!
//! Metering values (peak level, active voice count) are written to atomics
//! for lock-free reading by the management/UI thread. The peak is the
//! sampler's own output for the last processed block — the voice mix after
//! master gain — not the level of the caller's buffer, which on the native
//! master chain already carries the rest of the mix before Crumbs adds to
//! it.
use core::sync::atomic::{AtomicU16, AtomicU32, AtomicU64, Ordering};
use std::sync::Arc;

use super::allocator::VoiceAllocator;
use super::modes::drum::DrumMode;
use super::modes::quick::QuickMode;
use super::modes::slice::SliceMode;
use super::sample::SamplePool;
use super::smooth::ParamSmoother;
use super::types::{CrumbsMode, RecordState, SampleId, MAX_VOICES};
use super::voice::CrumbsVoice;

mod params;
mod render;
mod voices;

#[cfg(test)]
mod tests;

pub struct CrumbsMetering {
    pub peak_left: AtomicU32,
    pub peak_right: AtomicU32,
    /// Playable voices *plus* outgoing steal fades — see
    /// `CrumbsEngine::read_active_voice_count`. Both pools hold `MAX_VOICES`
    /// slots, so the honest range is 0..=256 and this is a `u16`: as a `u8` a
    /// full pool over a full set of fades reported 255 for a true 256, which is
    /// a silent clamp on the one number the device publishes about whether it
    /// is still making sound.
    pub active_voice_count: AtomicU16,
    pub playback_position: AtomicU64,
    /// Sample writes the pool refused because their id fell past
    /// `MAX_POOL_SAMPLES` — mirrored from `SamplePool::dropped_write_count`
    /// every block. Non-zero means new samples stopped landing; the host
    /// surfaces it as a warning rather than letting the failure stay silent.
    pub dropped_sample_writes: AtomicU32,
}

impl Default for CrumbsMetering {
    fn default() -> Self {
        Self {
            peak_left: AtomicU32::new(0),
            peak_right: AtomicU32::new(0),
            active_voice_count: AtomicU16::new(0),
            playback_position: AtomicU64::new(0),
            dropped_sample_writes: AtomicU32::new(0),
        }
    }
}

// ── Crumbs Engine ─────────────────────────────────────────────────────

/// One 49-tap octave-up voice costs 49 units, so this preserves the full
/// 128-voice pool at ordinary pitch-up while bounding more expensive ratios.
const MAX_RESAMPLING_WORK_UNITS: usize = 49 * MAX_VOICES;

/// A `CrumbsVoice` must own no heap storage, transitively.
///
/// Two audio-thread paths depend on it. `move_voice_to_steal_tail` swaps a
/// whole voice between the playable pool and a fade slot, and `trigger` then
/// configures the freshly pooled voice the swap handed back. Both are plain
/// field writes today; a `Vec`, `Box` or `String` anywhere inside the voice —
/// especially a buffer sized from a parameter, which `trigger` would grow on
/// the audio thread — turns either into an allocation.
///
/// An allocation guard cannot be relied on to catch that: it would only fire if
/// the guard happened to drive the parameter that sizes the buffer away from
/// its default, which is exactly how the same trap stayed hidden in Fermenter's
/// unison oscillator. `needs_drop` is transitive and checked at compile time,
/// so it fails the build the moment such a field is added, whatever any test
/// happens to exercise.
const _: () = assert!(
    !core::mem::needs_drop::<CrumbsVoice>(),
    "CrumbsVoice gained a field with drop glue (Vec/Box/String/...). Voice \
     stealing swaps whole voices on the audio thread and `trigger` reconfigures \
     a pooled one, so owned heap storage there allocates in `process`. Preallocate \
     it to its full range outside the voice, or size it as a fixed-length array."
);

/// A committed take handed off from the audio thread with its armed target pad.
#[derive(Debug, PartialEq)]
pub struct PendingRecordCommit {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub target_pad: u8,
}

pub struct CrumbsEngine {
    // Voice management
    voices: Vec<CrumbsVoice>,
    allocator: VoiceAllocator,

    /// Preallocated outgoing voices that carry a stolen note through its
    /// de-click fade. A steal swaps the displaced voice in here and starts the
    /// incoming note on the freed playable slot immediately, so no note is
    /// delayed and the outgoing one is never jump-cut.
    ///
    /// One slot per playable voice: a burst of steals can displace the whole
    /// pool before the first fade has finished, and reusing a slot that is
    /// still sounding is the very click this exists to remove. `CrumbsVoice`
    /// owns no heap storage, so the swap is a plain memory move and allocates
    /// nothing — enforced by the `needs_drop` assertion above this struct
    /// rather than assumed.
    ///
    /// A tail is a dying note, so `note_off`, `all_notes_off` and the
    /// choke pass deliberately pass over it: it renders with the settings it
    /// was carrying and is gone within `FADE_STOLEN_SECS`. Releasing or
    /// re-tuning a voice that is already on its way out would only put a
    /// discontinuity back into the fade.
    steal_tails: Vec<CrumbsVoice>,
    /// Dense indices of the fades currently running. Capacity is fixed with the
    /// tail pool, so activating and retiring tails neither scans all 128 idle
    /// slots per sample nor grows storage on the audio thread.
    active_steal_tails: Vec<usize>,

    // Sample data (shared read-only with audio thread in the in-memory path)
    sample_pool: SamplePool,
    active_sample_id: Option<SampleId>,

    // Per-mode note mapping. Each owns the settings its mode is defined by and
    // builds the `VoiceTriggerParams` for a note in that mode, so these are the
    // storage for the voice settings the engine used to duplicate: `quick` and
    // `slice` carry the shared envelope/filter/loop settings `set_param`
    // writes, and `drum` carries them per pad.
    quick: QuickMode,
    drum: DrumMode,
    slice: SliceMode,

    // Global parameters
    mode: CrumbsMode,
    master_gain: ParamSmoother,
    tune_cents: f32,

    // Voice stacking (unison)
    stack_count: u8,
    detune_spread: f32,
    stack_spread: f32,
    /// Engine-wide pan from `CrumbsParam::Pan` (-1..1). The base position
    /// every new voice opens on; the stack spread offsets around it.
    pan: f32,

    // Recording (SP-404 style threshold-triggered capture)
    // Buffers are pre-allocated at engine init to the maximum recording
    // duration. arm_recording() only resets len to 0 — no RT allocation.
    record_state: RecordState,
    record_buffer_left: Vec<f32>,
    record_buffer_right: Vec<f32>,
    record_threshold: f32,
    record_target_pad: u8,
    record_max_samples: usize,
    // Off-thread commit handoff (ledger #568 / audit F4 follow-up). When
    // enabled, commit_recording moves the filled buffers into
    // `pending_commit` in O(1) — no clone, no pool insertion on the audio
    // thread. The host slot forwards them over an SPSC ring to the command
    // side, which clones/builds the SampleData off-thread and mirrors it
    // back through CrumbsCommand::AddSample/AssignRecordedSample; the emptied
    // buffers are recycled via return_record_buffers.
    commit_handoff: bool,
    pending_commit: Option<PendingRecordCommit>,

    // Metering (shared with UI thread)
    metering: Arc<CrumbsMetering>,

    sample_rate: f32,
}

impl CrumbsEngine {
    pub fn new(sample_rate: f32) -> Self {
        Self::with_metering(sample_rate, Arc::new(CrumbsMetering::default()))
    }

    pub fn with_metering(sample_rate: f32, metering: Arc<CrumbsMetering>) -> Self {
        let mut voices = Vec::with_capacity(MAX_VOICES);
        let mut steal_tails = Vec::with_capacity(MAX_VOICES);
        for _ in 0..MAX_VOICES {
            voices.push(CrumbsVoice::new(sample_rate));
            steal_tails.push(CrumbsVoice::new(sample_rate));
        }

        Self {
            voices,
            allocator: VoiceAllocator::new(),
            steal_tails,
            active_steal_tails: Vec::with_capacity(MAX_VOICES),
            sample_pool: SamplePool::new(),
            active_sample_id: None,
            // `QuickMode::default` releases in 50 ms; the engine has always
            // shipped 10 ms, and moving the storage must not move the sound.
            quick: QuickMode {
                release: 0.01,
                ..QuickMode::default()
            },
            drum: DrumMode::new(),
            slice: SliceMode::default(),
            mode: CrumbsMode::Quick,
            master_gain: ParamSmoother::with_value(sample_rate, 0.01, 1.0),
            tune_cents: 0.0,
            stack_count: 1,
            detune_spread: 0.0,
            stack_spread: 0.0,
            pan: 0.0,
            record_state: RecordState::Idle,
            record_buffer_left: {
                let max = (60.0 * sample_rate) as usize;
                let mut v = Vec::with_capacity(max);
                v.resize(max, 0.0);
                v.clear();
                v
            },
            record_buffer_right: {
                let max = (60.0 * sample_rate) as usize;
                let mut v = Vec::with_capacity(max);
                v.resize(max, 0.0);
                v.clear();
                v
            },
            record_threshold: 0.01,
            record_target_pad: 0,
            record_max_samples: (60.0 * sample_rate) as usize,
            commit_handoff: false,
            pending_commit: None,
            metering,
            sample_rate,
        }
    }

    // ── Sample Management ──────────────────────────────────────────────

    /// Add a sample to the pool, allocating its id.
    ///
    /// Decoding the PCM and wrapping it in an `Arc` is the management thread's
    /// work; this only files the pointer. Storing is an in-place write into a
    /// pre-sized slot, so the audio thread reaching this through
    /// `commit_recording` allocates nothing here.
    pub fn add_sample(&mut self, sample: std::sync::Arc<super::sample::SampleData>) -> SampleId {
        self.sample_pool.add(sample)
    }

    /// Set a sample at a specific ID (useful for synced pools across threads).
    ///
    /// This is the audio-thread path: `CrumbsCommand::AddSample` is drained
    /// inside the process callback, so it must not allocate. Pinned by
    /// `crumbs_add_sample_command_does_not_allocate` in
    /// `tests/device_process_rt.rs`.
    pub fn set_sample(&mut self, id: SampleId, sample: std::sync::Arc<super::sample::SampleData>) {
        self.sample_pool.set(id, sample);
    }

    /// Get a reference to the sample pool.
    pub fn sample_pool(&self) -> &SamplePool {
        &self.sample_pool
    }

    /// Mutable access to the Drum-mode pad grid.
    ///
    /// Pad assignment is setup work reached from the integration layer the same
    /// way `set_sample` is, rather than through a `CrumbsCommand` — nothing here
    /// is safe to call from the audio thread.
    pub fn drum_mode_mut(&mut self) -> &mut DrumMode {
        &mut self.drum
    }

    /// Mutable access to the Slice-mode marker map. Setup-time, like
    /// `drum_mode_mut`: `set_markers_from_onsets` allocates.
    pub fn slice_mode_mut(&mut self) -> &mut SliceMode {
        &mut self.slice
    }

    /// Set the active sample for playback.
    pub fn set_active_sample(&mut self, sample_id: SampleId) {
        self.select_sample(sample_id);
    }

    /// The one place the active sample is chosen.
    ///
    /// Every mode needs telling: Quick and Slice build trigger params from the
    /// id they hold, Slice additionally needs the length to divide for its
    /// default chop, and Drum needs the sample its unassigned pads fall back to
    /// so that loading a sample gives a playable kit. A selection that only
    /// wrote `active_sample_id` left all three pointed at the previous one.
    ///
    /// Runs on the audio thread (`CrumbsCommand::SetActiveSample`): a pool
    /// lookup is a `Vec` index and the rest are field writes.
    fn select_sample_preserving_drum_default(&mut self, sample_id: SampleId) {
        self.active_sample_id = Some(sample_id);
        self.quick.sample_id = sample_id;

        let frame_count = match self.sample_pool.get(sample_id) {
            Some(sample) => sample.frame_count() as u32,
            None => 0,
        };
        self.slice.set_sample(sample_id, frame_count);
    }

    fn select_sample(&mut self, sample_id: SampleId) {
        self.select_sample_preserving_drum_default(sample_id);
        self.drum.set_default_sample(sample_id);
    }

    // ── Metering Accessors (read from UI/management thread) ────────────

    /// Read the peak level for the left channel (last block).
    pub fn read_peak_left(&self) -> f32 {
        f32::from_bits(self.metering.peak_left.load(Ordering::Relaxed))
    }

    /// Read the peak level for the right channel (last block).
    pub fn read_peak_right(&self) -> f32 {
        f32::from_bits(self.metering.peak_right.load(Ordering::Relaxed))
    }

    /// Read the number of voices sounding as of the last rendered block.
    ///
    /// This is **playable voices plus outgoing steal fades**, not pool
    /// occupancy: a stolen note keeps sounding for `FADE_STOLEN_SECS` after it
    /// has left the pool, and this number is the only thing Crumbs publishes
    /// about whether it is still making sound. It therefore ranges over
    /// 0..=2 * `MAX_VOICES` and legitimately exceeds the pool size — a caller
    /// wanting occupancy wants `playable_voice_count`, and a caller gating on
    /// silence wants this.
    pub fn read_active_voice_count(&self) -> u16 {
        self.metering.active_voice_count.load(Ordering::Relaxed)
    }

    /// Sample writes the pool refused since the instance was created, read
    /// from the metering the process loop refreshes every block.
    pub fn read_dropped_sample_writes(&self) -> u32 {
        self.metering.dropped_sample_writes.load(Ordering::Relaxed)
    }

    /// Playable slots currently sounding, read straight from the pool rather
    /// than from the metering atomic.
    ///
    /// `read_active_voice_count` reports the state of the *last rendered
    /// block*, so it is stale before the first `process_block` and it cannot
    /// separate the playable pool from the outgoing steal fades it also counts.
    /// Both matter when asserting allocation behaviour. Not on any audio-thread
    /// path.
    pub fn playable_voice_count(&self) -> usize {
        self.voices.iter().filter(|voice| voice.active).count()
    }

    /// Whether any live voice is playing `note`.
    ///
    /// Exists so allocation behaviour can be asserted by note identity rather
    /// than by level: a summed pool cannot show whether one particular voice
    /// was overwritten, and a test that measured the sum passed with the bug
    /// reverted. Read-only, and not on any audio-thread path.
    pub fn any_active_voice_has_note(&self, note: u8) -> bool {
        self.voices
            .iter()
            .any(|voice| voice.active && voice.note == note)
    }

    /// How many live voices are playing `note`.
    ///
    /// A stacked note-on puts several voices on one note, so "is the note
    /// there" cannot tell a whole stack from a single survivor. Read-only, and
    /// not on any audio-thread path.
    pub fn active_voices_with_note(&self, note: u8) -> usize {
        self.voices
            .iter()
            .filter(|voice| voice.active && voice.note == note)
            .count()
    }

    /// Get the current crumbs mode.
    pub fn mode(&self) -> CrumbsMode {
        self.mode
    }

    /// Get the active sample ID.
    pub fn active_sample_id(&self) -> Option<SampleId> {
        self.active_sample_id
    }

    /// Get the sample rate.
    pub fn sample_rate(&self) -> f32 {
        self.sample_rate
    }
}
