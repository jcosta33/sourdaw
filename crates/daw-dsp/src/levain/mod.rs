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
mod instance;
pub mod legato;
pub mod mic;
pub mod performance;
pub mod realism;
pub mod release;
pub mod tone;
pub mod types;
pub mod voice;
pub mod zone;
mod zone_table_builder;

pub use instance::LevainInstance;
pub use zone_table_builder::LevainZoneTableBuilder;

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
