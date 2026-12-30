use super::super::types::*;
use super::super::zone::{ZoneMapBuildError, ZoneTableStaging};
use super::LevainEngine;

impl LevainEngine {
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
    pub(super) fn apply_instrument(&mut self, instrument_id: &str) {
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
    pub(super) fn effective_envelope_scaling(&self) -> EnvelopeScaling {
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
}
