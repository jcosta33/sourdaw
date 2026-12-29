//! Levain — Sourdaw's levain sample playback engine.
//!
//! A section + voice engine for cinematic multi-mic sampling, deep articulation
//! scripting (legato, portamento, vibrato), expression mapping (CC1/CC11/velocity),
//! and humanization. Compiles to both native (Rust library) and WASM (AudioWorklet).
//!
//! All DSP is lock-free, allocation-free in the audio hot path.

pub mod articulation;
pub mod engine;
pub mod expression;
pub mod fallback;
pub mod humanize;
pub mod legato;
pub mod mic;
pub mod performance;
pub mod realism;
pub mod release;
pub mod tone;
pub mod types;
pub mod voice;
pub mod zone;

use crate::primitives::sanitize_block;
use engine::LevainEngine;
use wasm_bindgen::prelude::*;

/// Frames one `process` call renders, and the length of both channel buffers.
///
/// A host reading the pointers `process` returns may read at most this many
/// frames per call — `LevainInstance::new` sizes `left_buf` and `right_buf` at
/// exactly this length, and `process` clamps its requested size to it to
/// avoid audio-thread allocation.
///
/// Restatement of the engine's callback ceiling,
/// `daw_engine::audio_thread::MAX_CALLBACK_FRAMES`: `daw-dsp` cannot depend
/// on the engine, so the figure is restated here and every copy must move
/// with the ceiling.
pub const LEVAIN_BLOCK_FRAMES: usize = 4096;

/// Floats one sample-upload chunk carries at most, and so the most one host
/// message copies into the engine on the render thread (64 KiB).
///
/// `sample_write_floats` never offers a larger window and
/// `commit_sample_frames` refuses a larger count, so the figure is enforced
/// here rather than trusted to the host. The loader restates it in
/// `src/infra/audioWorklet/levainSampleChunk.ts`, and a spec pins the two
/// equal.
pub const LEVAIN_SAMPLE_CHUNK_FLOATS: usize = 16_384;

/// Entries one zone-table chunk carries at most, and so the most one host
/// message appends to a staged LUT or arena on the render thread. A LUT entry
/// travels as two words (offset, count), so a full LUT chunk is 64 KiB.
///
/// `ZoneTableStaging` refuses a larger chunk, and the instance's write window
/// holds exactly one, so the figure is enforced here rather than trusted to
/// the host. The loader restates it in
/// `src/infra/audioWorklet/levainZoneTableChunk.ts`, and a spec pins the two
/// equal.
pub const LEVAIN_ZONE_TABLE_CHUNK_ENTRIES: usize = 8_192;

/// Words of the instance's zone-table write window: one full LUT chunk.
const ZONE_TABLE_WINDOW_WORDS: usize = 2 * LEVAIN_ZONE_TABLE_CHUNK_ENTRIES;

/// WASM-exported Levain instance for AudioWorklet.
#[wasm_bindgen]
pub struct LevainInstance {
    engine: LevainEngine,
    left_buf: Vec<f32>,
    right_buf: Vec<f32>,
    /// Where the host writes one zone-table chunk before committing it.
    /// Allocated once with the instance, so staging a chunk allocates nothing.
    zone_table_window: Vec<u32>,
    nan_flush_count: u64,
}

#[wasm_bindgen]
impl LevainInstance {
    #[wasm_bindgen(constructor)]
    pub fn new(sample_rate: f32, max_voices: u32) -> Self {
        Self {
            engine: LevainEngine::new(sample_rate, max_voices as usize),
            left_buf: vec![0.0; LEVAIN_BLOCK_FRAMES],
            right_buf: vec![0.0; LEVAIN_BLOCK_FRAMES],
            zone_table_window: vec![0; ZONE_TABLE_WINDOW_WORDS],
            nan_flush_count: 0,
        }
    }

    /// Set a named parameter value.
    pub fn set_param(&mut self, name: &str, value: f32) {
        self.engine.set_param(name, value);
    }

    /// Tell the engine which instrument id is now loaded (e.g. `violin-1`,
    /// `cello`, `trumpet`). The realism layer uses this to pick its body
    /// resonance modes, sympathetic strings, and breath/bow noise colour.
    pub fn set_instrument(&mut self, instrument_id: &str) {
        self.engine.set_instrument(instrument_id);
    }

    /// Process a MIDI note on event.
    pub fn note_on(&mut self, note: u8, velocity: u8) {
        self.engine.note_on(note, velocity);
    }

    /// Process a MIDI note off event.
    pub fn note_off(&mut self, note: u8) {
        self.engine.note_off(note);
    }

    /// Process a MIDI note on carrying its MPE member channel.
    pub fn note_on_with_channel(&mut self, note: u8, velocity: u8, channel: u8) {
        self.engine.note_on_with_channel(note, velocity, channel);
    }

    /// Process a MIDI note on with an immutable per-note articulation id.
    pub fn note_on_with_channel_and_articulation(
        &mut self,
        note: u8,
        velocity: u8,
        channel: u8,
        articulation: u16,
    ) {
        self.engine
            .note_on_with_channel_and_articulation(note, velocity, channel, articulation);
    }

    /// Note-off narrowed to one MPE member channel, so releasing a note on one
    /// member channel cannot silence a different note sounding the same pitch
    /// on another (audit MD-2).
    pub fn note_off_on_channel(&mut self, note: u8, channel: u8) {
        self.engine.note_off_on_channel(note, channel);
    }

    /// Apply MPE per-note expression to the voices held on `channel` at `note`
    /// (audit MD-2).
    ///
    /// `bend_semitones` is the member-channel pitch bend already resolved
    /// against the controller's bend range; `pressure` is 0..1; `slide` is the
    /// CC74 timbre as -1..1 with 0 neutral. Normalisation from wire units lives
    /// on the TypeScript side so the live and scheduled paths share one
    /// conversion.
    pub fn note_expression(
        &mut self,
        note: u8,
        channel: u8,
        bend_semitones: f32,
        pressure: f32,
        slide: f32,
    ) {
        self.engine
            .note_expression(note, channel, bend_semitones, pressure, slide);
    }

    /// Silent all-notes-off. Releases every active voice without firing
    /// per-note realism release transients. Used by the transport on stop
    /// so we don't spawn a 128-note bow-lift noise burst.
    pub fn all_notes_off(&mut self) {
        self.engine.all_notes_off();
    }

    /// Process a MIDI CC event.
    pub fn handle_cc(&mut self, cc: u8, value: u8) {
        self.engine.handle_cc(cc, value);
    }

    /// Start uploading a sample into the staged bank, reserving storage for
    /// all of its PCM. Returns the id the sample will have once sealed, or
    /// `None` when the engine refuses (no staged bank, a sample already open,
    /// a shared bank, or limits exceeded).
    ///
    /// This is the one allocation of the upload: the chunks that follow
    /// (`sample_write_ptr`, `commit_sample_frames`) allocate nothing and each
    /// copies at most `LEVAIN_SAMPLE_CHUNK_FLOATS` floats.
    pub fn begin_sample(
        &mut self,
        frame_count: u32,
        channels: u8,
        sample_rate: f32,
    ) -> Option<u32> {
        self.engine.begin_sample(frame_count, channels, sample_rate)
    }

    /// Address in this module's linear memory where the next chunk of the open
    /// sample goes, or 0 when `sample_id` is not the open sample. Write at most
    /// `sample_write_floats` floats there, then call `commit_sample_frames`.
    /// Read the module's `memory.buffer` after this call: growing it
    /// elsewhere detaches earlier buffers.
    pub fn sample_write_ptr(&mut self, sample_id: u32) -> *mut f32 {
        self.engine
            .sample_write_window(sample_id)
            .map_or(std::ptr::null_mut(), |(ptr, _)| ptr)
    }

    /// Floats the host may write at `sample_write_ptr` next: what the open
    /// sample still needs, at most `LEVAIN_SAMPLE_CHUNK_FLOATS`. Zero when
    /// `sample_id` is not the open sample.
    pub fn sample_write_floats(&mut self, sample_id: u32) -> u32 {
        self.engine
            .sample_write_window(sample_id)
            .map_or(0, |(_, floats)| floats as u32)
    }

    /// Count `float_count` floats the host wrote at `sample_write_ptr` as part
    /// of the open sample. Allocates nothing. Refuses (false) for another
    /// sample id or a count above `sample_write_floats`.
    ///
    /// # Safety
    ///
    /// The caller must have written `float_count` floats at the address
    /// `sample_write_ptr` returned for this sample. Nothing in Rust can check
    /// that the host did.
    pub unsafe fn commit_sample_frames(&mut self, sample_id: u32, float_count: u32) -> bool {
        // SAFETY: forwarded to the caller, which promises the write above. On
        // wasm the host is the worklet, which writes the floats through
        // `sample_write_ptr` just before it calls.
        unsafe {
            self.engine
                .commit_sample_frames(sample_id, float_count as usize)
        }
    }

    /// Publish the open sample once every one of its floats is written.
    /// Allocates and frees nothing. Returns false, leaving the sample open,
    /// for another id or a short sample.
    pub fn seal_sample(&mut self, sample_id: u32) -> bool {
        self.engine.seal_sample(sample_id)
    }

    /// Reset this device to a uniquely-owned empty loading bank.
    pub fn begin_sample_bank(&mut self, instrument_id: &str) {
        self.engine.begin_sample_bank(instrument_id);
    }

    /// Discard a failed staged bank without changing the sounding bank.
    ///
    /// Allocates and frees nothing: the staged bank moves to the retired slot
    /// for `release_retired_bank` to free. Returns true when it retired a bank.
    pub fn abort_sample_bank(&mut self) -> bool {
        self.engine.abort_sample_bank()
    }

    /// Attach an immutable PCM bank published in this rendering thread.
    pub fn attach_sample_bank(&mut self, bank_key: &str) -> bool {
        self.engine.attach_sample_bank(bank_key)
    }

    /// Publish the complete immutable PCM bank for sibling Levain instances.
    pub fn publish_sample_bank(&self, bank_key: &str) -> bool {
        self.engine.publish_sample_bank(bank_key)
    }

    /// Atomically activate a successfully built staged PCM bank and zone map.
    ///
    /// Allocates and frees nothing: the displaced bank moves to a retired slot
    /// instead of being dropped. Returns false, leaving the bank staged, while
    /// that slot still holds an earlier bank.
    pub fn commit_sample_bank(&mut self) -> bool {
        self.engine.commit_sample_bank()
    }

    /// Move the sounding bank into the retired slot so `release_retired_bank`
    /// can free it in bounded steps before the instance is freed. For a
    /// disposed instance that will never render again. Frees nothing. Returns
    /// false, retiring nothing, while the slot is occupied or no bank sounds.
    pub fn retire_sample_bank(&mut self) -> bool {
        self.engine.retire_sample_bank()
    }

    /// Whether a bank displaced by a commit is still waiting to be freed.
    pub fn has_retired_bank(&self) -> bool {
        self.engine.has_retired_bank()
    }

    /// Free the displaced bank in bounded steps of at most `max_entries` PCM
    /// entries each. Returns true once nothing is left to free. Call it from a
    /// message of its own, never from `process` or alongside a commit.
    pub fn release_retired_bank(&mut self, max_entries: u32) -> bool {
        self.engine.release_retired_bank(max_entries as usize)
    }

    /// Decoded PCM bytes retained by this instance's current shared bank.
    pub fn sample_bank_bytes(&self) -> f64 {
        self.engine.sample_bank_bytes() as f64
    }

    /// Add a zone to the zone map. Call build_zone_map() after all zones are added.
    ///
    /// `tune_cents` is the zone's authored fine tuning, in cents against
    /// `root_note`. It crosses the boundary as an `f32` because that is the
    /// widest numeric the worklet port hands over without a lossy narrowing on
    /// the JS side, and is rounded into `SampleRef`'s `i16` here — the engine's
    /// own unit. Hardcoding it to zero here dropped every detuned zone's tuning
    /// on the floor: `LevainVoice::start` is the only reader and it reads the
    /// `SampleRef` field, so a bank that tuned a zone played at the untuned
    /// pitch in the browser while the native path honoured it.
    #[allow(clippy::too_many_arguments)]
    pub fn add_zone(
        &mut self,
        zone_id: u32,
        sample_id: u32,
        articulation_id: u16,
        root_note: u8,
        tune_cents: f32,
        lo_key: u8,
        hi_key: u8,
        lo_vel: u8,
        hi_vel: u8,
        rr_pos: u8,
        rr_len: u8,
        mic_id: u8,
        is_release: bool,
        loop_mode: u8,
        loop_start: u32,
        loop_end: u32,
        loop_crossfade: u32,
        gain_db: f32,
        attack: f32,
        decay: f32,
        sustain: f32,
        release: f32,
    ) {
        use self::types::*;
        let lm = match loop_mode {
            1 => LoopMode::Forward,
            2 => LoopMode::PingPong,
            _ => LoopMode::NoLoop,
        };
        // A non-finite or out-of-range tuning is a malformed bank, not a reason
        // to abort the load: clamp into the field's range and carry on.
        let tune_cents = if tune_cents.is_finite() {
            tune_cents.round().clamp(i16::MIN as f32, i16::MAX as f32) as i16
        } else {
            0
        };
        let zone = Zone {
            id: zone_id,
            key: KeyRange {
                lo: lo_key,
                hi: hi_key,
            },
            vel: VelRange {
                lo: lo_vel,
                hi: hi_vel,
            },
            articulation: articulation_id,
            rr_pos,
            rr_len,
            mic: mic_id,
            is_release,
            sample: SampleRef {
                sample_id,
                root_key: root_note,
                tune_cents,
                start: 0,
                end: 0, // will use full sample if 0
                loop_mode: lm,
                loop_start,
                loop_end,
                loop_crossfade,
            },
            amp_env: AdsrParams {
                attack,
                decay,
                sustain,
                release,
            },
            gain_db,
        };
        self.engine.add_zone(zone);
    }

    /// Register a recorded true-legato transition sample (audit F7). Bank
    /// loading calls this once per authored transition; the engine looks
    /// these up by (interval, dynamic, transition type) when a note-on
    /// overlaps a held note closely enough to classify as legato.
    pub fn add_legato_transition(
        &mut self,
        interval: i8,
        transition_type: u8,
        dynamic: u8,
        sample_id: u32,
        crossfade_out_ms: f32,
        mic: Option<u8>,
    ) {
        use self::types::{Dynamic, LegatoTransition, TransitionType};
        let transition_type = match transition_type {
            1 => TransitionType::Portamento,
            2 => TransitionType::Run,
            3 => TransitionType::Rip,
            4 => TransitionType::Fall,
            _ => TransitionType::Slurred,
        };
        self.engine.add_legato_transition(LegatoTransition {
            interval,
            transition_type,
            dynamic: Dynamic::from_index(dynamic),
            sample_id,
            mic,
            crossfade_out_ms,
        });
    }

    /// Register one articulation switch with the engine's articulation map.
    ///
    /// - `kind` 0: keyswitch on note `a` (`momentary` reverts on release).
    /// - `kind` 1: velocity split across `[a, b]`.
    /// - `kind` 2: CC split across `[a, b]` of the switch CC.
    ///
    /// Note-on and CC routing already consult the map; this is the binding
    /// that lets a bank configure it. Keyswitches are baseline
    /// orchestral-sampler behaviour.
    pub fn add_articulation_switch(
        &mut self,
        kind: u8,
        a: u8,
        b: u8,
        articulation_id: u16,
        momentary: bool,
    ) {
        self.engine
            .add_articulation_switch(kind, a, b, articulation_id, momentary);
    }

    /// Build the zone lookup table after all zones and samples are loaded.
    ///
    /// Not what the worklet calls: building the tables allocates and walks
    /// every zone, a cost that scales with the bank, so the browser host
    /// computes them off the render thread (`LevainZoneTableBuilder`) and
    /// stages them with `reserve_zone_tables`, the chunk commits and
    /// `seal_zone_tables`. The native host (which builds banks on a control
    /// thread) and the pinned wasm measurement recipes
    /// (`benches/wasm/deviceRecipes.js`) still use this one.
    pub fn build_zone_map(&mut self, num_articulations: u32, num_mics: u32) -> bool {
        self.engine
            .build_zone_map(num_articulations as usize, num_mics as usize)
            .is_ok()
    }

    pub fn build_zone_map_with_velocity_fallback(
        &mut self,
        num_articulations: u32,
        num_mics: u32,
    ) -> bool {
        self.engine
            .build_zone_map_with_velocity_fallback(
                num_articulations as usize,
                num_mics as usize,
                true,
            )
            .is_ok()
    }

    /// Reserve the staged bank's zone tables: `lut_entries` LUT slots, which
    /// must be the size the dimensions imply, and `arena_entries` arena
    /// entries. The staging's only allocation. Refuses (false), reserving
    /// nothing, with no staged bank, a sample open, tables already reserved or
    /// built, or sizes past the DSP limits.
    pub fn reserve_zone_tables(
        &mut self,
        num_articulations: u32,
        num_mics: u32,
        lut_entries: u32,
        arena_entries: u32,
    ) -> bool {
        self.engine.reserve_zone_tables(
            num_articulations as usize,
            num_mics as usize,
            lut_entries as usize,
            arena_entries as usize,
        )
    }

    /// Address in this module's linear memory where the host writes the next
    /// zone-table chunk: a LUT chunk as interleaved (offset, count) words, an
    /// arena chunk as zone ids. At most `zone_table_write_words` words. Read
    /// the module's `memory.buffer` after this call: growing it elsewhere
    /// detaches earlier buffers.
    pub fn zone_table_write_ptr(&mut self) -> *mut u32 {
        self.zone_table_window.as_mut_ptr()
    }

    /// Words the zone-table write window holds: one full LUT chunk.
    pub fn zone_table_write_words(&self) -> u32 {
        self.zone_table_window.len() as u32
    }

    /// Append the `entries` LUT entries the host wrote at
    /// `zone_table_write_ptr` to the reserved LUT, starting at slot `start`.
    /// Allocates nothing. Refuses (false), appending nothing, for a chunk out
    /// of order, past the LUT or longer than one chunk, or an entry that would
    /// reach past the declared arena.
    pub fn commit_zone_lut_chunk(&mut self, start: u32, entries: u32) -> bool {
        let Some(words) = (entries as usize)
            .checked_mul(2)
            .and_then(|words| self.zone_table_window.get(..words))
        else {
            return false;
        };
        self.engine.write_zone_lut_chunk(start as usize, words)
    }

    /// Append the `entries` zone ids the host wrote at `zone_table_write_ptr`
    /// to the reserved arena, starting at `start`. Allocates nothing. Refuses
    /// (false), appending nothing, for a chunk out of order, past the arena or
    /// longer than one chunk, or an id the staged bank holds no zone for.
    pub fn commit_zone_arena_chunk(&mut self, start: u32, entries: u32) -> bool {
        let Some(ids) = self.zone_table_window.get(..entries as usize) else {
            return false;
        };
        self.engine.write_zone_arena_chunk(start as usize, ids)
    }

    /// Install the staged zone tables once every entry is written, as
    /// `build_zone_map` would have built them. O(1); allocates and frees
    /// nothing. Refuses (false) while any entry is missing.
    pub fn seal_zone_tables(&mut self) -> bool {
        self.engine.seal_zone_tables()
    }

    /// Clear all loaded zones and samples from the engine.
    pub fn clear_zones(&mut self) {
        self.engine.clear_zones();
    }

    /// Process a block of audio. Returns pointer to left channel.
    /// Caller reads left + right from WASM memory.
    pub fn process(&mut self, block_size: u32) -> *const f32 {
        let size = block_size as usize;
        // Clamp to avoid audio-thread allocation.
        let size = size.min(LEVAIN_BLOCK_FRAMES);
        self.left_buf[..size].fill(0.0);
        self.right_buf[..size].fill(0.0);

        self.engine
            .process_block(&mut self.left_buf[..size], &mut self.right_buf[..size], &[]);

        self.nan_flush_count += sanitize_block(&mut self.left_buf[..size]) as u64;
        self.nan_flush_count += sanitize_block(&mut self.right_buf[..size]) as u64;

        self.left_buf.as_ptr()
    }

    /// Start a bounded render quantum before writing its first nonempty span.
    pub fn begin_render_quantum(&mut self, frames: u32) -> bool {
        let frames = frames as usize;
        frames <= LEVAIN_BLOCK_FRAMES && self.engine.begin_render_quantum(frames)
    }

    /// Render the next span to the stereo buffer prefixes. A null return
    /// means there is no active quantum or the span exceeds its remainder.
    pub fn process_render_span(&mut self, frames: u32) -> *const f32 {
        let frames = frames as usize;
        if frames > LEVAIN_BLOCK_FRAMES {
            return std::ptr::null();
        }
        let left = &mut self.left_buf[..frames];
        let right = &mut self.right_buf[..frames];
        if !self.engine.process_render_span(left, right) {
            return std::ptr::null();
        }
        self.nan_flush_count += sanitize_block(left) as u64;
        self.nan_flush_count += sanitize_block(right) as u64;
        self.left_buf.as_ptr()
    }

    /// Number of non-finite output samples scrubbed to silence since
    /// construction (DSP-8). Non-zero means a poisoned block was caught at the
    /// wasm output boundary and surfaced for health telemetry.
    pub fn get_nan_flush_count(&self) -> f64 {
        self.nan_flush_count as f64
    }

    /// Get pointer to right channel buffer (call after process).
    pub fn get_right_ptr(&self) -> *const f32 {
        self.right_buf.as_ptr()
    }

    /// Get number of currently sounding voices.
    pub fn active_voices(&self) -> u32 {
        self.engine.active_voice_count() as u32
    }
}

/// Native-only helpers on `LevainInstance` that JavaScript callers do not use.
///
/// Deliberately outside the `#[wasm_bindgen]` block so the WASM glue does not
/// export whole-sample copying.
impl LevainInstance {
    /// Add a whole sample to the uniquely-owned loading bank in one call. `data`
    /// is interleaved f32 PCM. Returns `None` if the bank is already shared or
    /// exceeds limits.
    ///
    /// Kept outside `#[wasm_bindgen]` for native callers (the control-thread
    /// bank builder and native tests/benches). WASM and browser callers use the
    /// bounded chunked upload (`begin_sample`, `sample_write_ptr`,
    /// `sample_write_floats`, `commit_sample_frames`, `seal_sample`).
    pub fn add_sample(
        &mut self,
        data: Vec<f32>,
        frame_count: u32,
        channels: u8,
        sample_rate: f32,
    ) -> Option<u32> {
        self.engine
            .add_sample(data, frame_count, channels, sample_rate)
    }
}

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
        use self::types::{KeyRange, VelRange};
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
