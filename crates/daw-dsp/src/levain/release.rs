//! Release trigger logic.
//!
//! When a real instrument stops playing, there's a characteristic sound:
//! bow lift (strings), embouchure relaxation (brass), breath stop (woodwinds),
//! damper return (piano). Release trigger samples capture these sounds and
//! play automatically on note-off.

use super::types::*;

/// Track per-note start times for release trigger volume scaling.
const MAX_NOTE_TRACKING: usize = 128;

pub struct ReleaseTracker {
    /// Per-note: sample count when the note was triggered (0 = not active).
    note_start_times: [u64; MAX_NOTE_TRACKING],
    config: ReleaseTriggerInfo,
    sample_rate: f32,
    sample_counter: u64,
}

impl ReleaseTracker {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            note_start_times: [0; MAX_NOTE_TRACKING],
            config: ReleaseTriggerInfo::default(),
            sample_rate,
            sample_counter: 1, // start at 1 so notes at time 0 are distinguishable from "not active"
        }
    }

    pub fn advance(&mut self, block_size: usize) {
        self.sample_counter += block_size as u64;
    }

    pub(super) fn current_sample(&self) -> u64 {
        self.sample_counter
    }

    pub(super) fn clear_note(&mut self, note: u8) {
        if (note as usize) < MAX_NOTE_TRACKING {
            self.note_start_times[note as usize] = 0;
        }
    }

    /// Record when a note starts.
    pub fn note_on(&mut self, note: u8) {
        if (note as usize) < MAX_NOTE_TRACKING {
            self.note_start_times[note as usize] = self.sample_counter;
        }
    }

    /// Compute release trigger volume for a note-off.
    /// Returns (should_trigger, volume).
    pub fn note_off(&mut self, note: u8, cc1_normalized: f32) -> (bool, f32) {
        self.note_off_with_lookahead(note, cc1_normalized, 0)
    }

    pub(super) fn note_off_with_lookahead(
        &mut self,
        note: u8,
        cc1_normalized: f32,
        lookahead: usize,
    ) -> (bool, f32) {
        self.note_off_for_start_sample(note, 0, cc1_normalized, lookahead, true)
    }

    pub(super) fn note_off_for_start_sample(
        &mut self,
        note: u8,
        start_sample: u64,
        cc1_normalized: f32,
        lookahead: usize,
        clear_note: bool,
    ) -> (bool, f32) {
        let idx = note as usize;
        if idx >= MAX_NOTE_TRACKING {
            return (false, 0.0);
        }

        let start = if start_sample != 0 {
            start_sample
        } else {
            self.note_start_times[idx]
        };
        if start == 0 {
            return (false, 0.0);
        }

        let duration_samples = self
            .sample_counter
            .saturating_add(lookahead as u64)
            .saturating_sub(start);
        let duration_secs = duration_samples as f32 / self.sample_rate;
        if clear_note {
            self.note_start_times[idx] = 0;
        }

        // Scale volume by duration (longer held = louder release, up to threshold).
        let dur_scale = (duration_secs / self.config.duration_scale_max).min(1.0);

        // Scale by dynamic level (CC1).
        let dyn_scale = if self.config.dynamic_scale {
            cc1_normalized
        } else {
            1.0
        };

        // Release triggers are typically quieter than the main note.
        let volume = dur_scale * dyn_scale * 0.5;

        (volume > 0.01, volume)
    }

    pub fn set_config(&mut self, config: ReleaseTriggerInfo) {
        self.config = config;
    }

    /// Forget every in-flight note. Used by `LevainEngine::all_notes_off`
    /// so a subsequent note-on after transport stop sees a clean slate
    /// rather than a stale start-time from before the stop.
    pub fn clear_all(&mut self) {
        for t in self.note_start_times.iter_mut() {
            *t = 0;
        }
    }
}

/// Maximum deferred releases (fixed-size to avoid audio-thread allocation).
pub(super) const MAX_DEFERRED: usize = 128;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct DeferredRelease {
    pub note: u8,
    pub channel: u8,
    pub generation: u64,
    pub cc1: f32,
    pub articulation: ArticulationId,
    pub velocity: u8,
}

impl DeferredRelease {
    pub const EMPTY: Self = Self {
        note: 0,
        channel: 0,
        generation: 0,
        cc1: 0.0,
        articulation: 0,
        velocity: 0,
    };
}

/// State for deferred releases during sustain pedal hold.
/// Uses a fixed-size array to avoid heap allocation on the audio thread.
pub struct PedalDeferredRelease {
    /// Notes waiting for pedal release.
    deferred: [DeferredRelease; MAX_DEFERRED],
    count: usize,
    pub pedal_held: bool,
}

impl PedalDeferredRelease {
    pub fn new() -> Self {
        Self {
            deferred: [DeferredRelease::EMPTY; MAX_DEFERRED],
            count: 0,
            pedal_held: false,
        }
    }

    /// When pedal is held, defer the note-off. Returns `Some(entry)` if the
    /// fixed queue is full so the caller can release immediately instead of
    /// silently dropping the release.
    pub fn defer_note_off(&mut self, entry: DeferredRelease) -> Option<DeferredRelease> {
        if entry.generation != 0 {
            for existing in self.deferred[..self.count].iter() {
                if existing.generation == entry.generation {
                    return None;
                }
            }
        }
        if self.count < MAX_DEFERRED {
            self.deferred[self.count] = entry;
            self.count += 1;
            None
        } else {
            Some(entry)
        }
    }

    /// Drop every deferred note-off without firing their callbacks. Used
    /// by `LevainEngine::all_notes_off` on transport stop: the voices
    /// those entries referenced are already being released silently, so
    /// firing them later (e.g. on the next pedal-up) would run stale
    /// callbacks and, worse, could wedge the queue at `MAX_DEFERRED` and
    /// silently drop subsequent legitimate deferred note-offs.
    pub fn clear(&mut self) {
        self.count = 0;
    }

    /// When pedal is released, iterate deferred notes with staggered timing.
    /// Calls the provided closure for each `(entry, stagger_samples)`.
    pub fn release_pedal<F: FnMut(DeferredRelease, u32)>(
        &mut self,
        sample_rate: f32,
        mut callback: F,
    ) {
        if self.count == 0 {
            return;
        }

        let base_stagger = (0.01 * sample_rate) as u32; // 10ms base

        for i in 0..self.count {
            let entry = self.deferred[i];
            let stagger = if self.count > 1 {
                (base_stagger * 3 * i as u32) / (self.count as u32).max(1)
            } else {
                0
            };
            callback(entry, stagger);
        }

        self.count = 0;
    }

    pub fn has_deferred(&self) -> bool {
        self.count > 0
    }
}

impl Default for PedalDeferredRelease {
    fn default() -> Self {
        Self::new()
    }
}
