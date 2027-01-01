use super::zone;
use wasm_bindgen::prelude::*;

/// Computes a bank's zone tables away from the render thread.
///
/// The browser host runs this in a Worker on its own module instance, then
/// stages the result into the worklet's `LevainInstance` in bounded chunks.
/// It runs the same `zone::build_zone_tables` the engine's own
/// `build_zone_map` runs, so there is one table algorithm.
#[wasm_bindgen]
pub struct LevainZoneTableBuilder {
    zones: Vec<zone::ZoneSpan>,
    tables: Option<zone::ZoneTables>,
}

impl Default for LevainZoneTableBuilder {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl LevainZoneTableBuilder {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self {
            zones: Vec::new(),
            tables: None,
        }
    }

    /// Add one zone's place in the map, with the fields `LevainInstance::add_zone`
    /// takes for it.
    #[allow(clippy::too_many_arguments)]
    pub fn add_zone(
        &mut self,
        zone_id: u32,
        articulation_id: u16,
        mic_id: u8,
        lo_key: u8,
        hi_key: u8,
        lo_vel: u8,
        hi_vel: u8,
    ) {
        use super::types::{KeyRange, VelRange};
        self.zones.push(zone::ZoneSpan {
            id: zone_id,
            articulation: articulation_id,
            mic: mic_id,
            key: KeyRange {
                lo: lo_key,
                hi: hi_key,
            },
            vel: VelRange {
                lo: lo_vel,
                hi: hi_vel,
            },
            is_release: false,
        });
    }

    pub fn mark_last_zone_release(&mut self) {
        if let Some(zone) = self.zones.last_mut() {
            zone.is_release = true;
        }
    }

    pub fn build_with_velocity_fallback(&mut self, num_articulations: u32, num_mics: u32) -> bool {
        self.tables = zone::build_zone_tables_with_velocity_fallback(
            self.zones.iter().copied(),
            num_articulations as usize,
            num_mics as usize,
            true,
        )
        .ok();
        self.tables.is_some()
    }

    /// Compute the tables for the zones added so far. Returns false, keeping
    /// no tables, for the dimensions or capacities `build_zone_map` refuses.
    pub fn build(&mut self, num_articulations: u32, num_mics: u32) -> bool {
        self.tables = zone::build_zone_tables(
            self.zones.iter().copied(),
            num_articulations as usize,
            num_mics as usize,
        )
        .ok();
        self.tables.is_some()
    }

    /// The built LUT as interleaved (offset, count) words, the layout a LUT
    /// chunk travels in. Empty before a successful `build`.
    pub fn lut(&self) -> Vec<u32> {
        self.tables.as_ref().map_or_else(Vec::new, |tables| {
            tables
                .lut
                .iter()
                .flat_map(|entry| [entry.offset, u32::from(entry.count)])
                .collect()
        })
    }

    /// The built arena of zone ids. Empty before a successful `build`.
    pub fn arena(&self) -> Vec<u32> {
        self.tables
            .as_ref()
            .map_or_else(Vec::new, |tables| tables.arena.clone())
    }
}
