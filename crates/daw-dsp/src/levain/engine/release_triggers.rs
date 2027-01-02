use super::super::mic::MAX_MIC_POSITIONS;
use super::super::release::DeferredRelease;
use super::super::types::{ArticulationId, MicId};
use super::super::voice::{NoteOnEvent, NoteZones};
use super::LevainEngine;

impl LevainEngine {
    // -----------------------------------------------------------------------
    // Release triggers
    // -----------------------------------------------------------------------

    /// Fire a note's release-trigger zones if the tracker judges one audible
    /// (audit F5). `should_trigger`/`release_vol` used to be computed and
    /// discarded; this looks up the matching `is_release` zone on every
    /// loaded mic position through the same lookup/trigger path `note_on`
    /// uses and plays them at
    /// `release_vol`, using the articulation and velocity of the voice that
    /// played the note so the release layer matches what was sounding.
    pub(super) fn trigger_release_if_available(
        &mut self,
        note: u8,
        cc1: f32,
        lookahead: usize,
        articulation: ArticulationId,
        velocity: u8,
        start_sample: u64,
    ) {
        let still_held =
            self.voice_pool.has_held_note(note) || self.fallback.has_started_note(note);
        let (should_trigger, release_vol) = self.release_tracker.note_off_for_start_sample(
            note,
            start_sample,
            cc1,
            lookahead,
            !still_held,
        );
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
    pub(super) fn fire_deferred_release(&mut self, release: DeferredRelease, lookahead: usize) {
        let sample_match = self.voice_pool.release_voice_generation(
            release.note,
            Some(release.channel),
            release.generation,
        );
        let released_fallback = self.fallback.release_generation(
            release.note,
            Some(release.channel),
            release.generation,
        );
        if !sample_match.released && !released_fallback {
            return;
        }
        let still_held_at_pitch = self.voice_pool.has_held_note(release.note)
            || self.fallback.has_started_note(release.note);
        if !still_held_at_pitch {
            self.auto_divisi.note_off(release.note);
            self.legato.note_off(release.note);
        }
        if sample_match.started || released_fallback {
            self.trigger_release_if_available(
                release.note,
                release.cc1,
                lookahead,
                release.articulation,
                release.velocity,
                sample_match.start_sample,
            );
        } else if !still_held_at_pitch {
            self.release_tracker.clear_note(release.note);
        }
    }
}
