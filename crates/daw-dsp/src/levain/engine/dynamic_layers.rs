use super::super::mic::MAX_MIC_POSITIONS;
use super::super::types::*;
use super::super::voice::NoteZones;
use super::LevainEngine;

impl LevainEngine {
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
    pub(super) fn find_adjacent_layer_zones(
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
    pub(super) fn attach_dynamic_layer(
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
    pub(super) fn reattach_dynamic_layer(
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
pub(super) fn cc1_to_dynamic(cc1: f32) -> Dynamic {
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
