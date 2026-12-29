//! The Grand Boule preview vocabulary and its fixed render-quantum and capacity constants.

use daw_dsp::grand_boule::GRAND_BOULE_BLOCK_FRAMES;
use std::num::NonZeroU32;

/// An instance-local piano preview strike or its matching release.
#[derive(Clone, Copy, Debug)]
pub enum GrandBoulePreviewEvent {
    Attack {
        strike_id: NonZeroU32,
        note: u8,
        /// Velocity as a fraction of full scale.
        velocity: f32,
    },
    Release {
        strike_id: NonZeroU32,
    },
}
/// Frames one hosted Grand Boule run renders.
///
/// The web runtime's block-rate control quantum, and no longer the timing
/// resolution of a note: the instrument takes a per-note sample offset, so a
/// scheduled note sounds on its own frame inside whatever run holds it, on
/// every span. What the run still fixes is everything the instrument does once
/// per `process` call — the CC smoother's advance, the damper rebuild it feeds,
/// and the parameter writes a host makes between calls — and the offline
/// processor drives the instrument 128 frames at a time, so matching that here
/// is what keeps a hosted render and a worklet render bit-identical.
///
/// The honest residual is that a span starting off the absolute 128-frame grid
/// the worklet grids from — after a loop seam, or under a device callback whose
/// period is not a multiple of 128 — advances that pedal smoothing and damper
/// rebuild on a phase 0..`GRAND_BOULE_RUN_FRAMES - 1` frames from the worklet's,
/// because the host counts its runs from the span's own frame 0. Notes are
/// unaffected. It is audible only while a pedal is actually moving, and only as
/// that pedal's travel landing a fraction of a block early or late.
///
/// Well inside [`GRAND_BOULE_BLOCK_FRAMES`], the ceiling the instrument's own
/// channel buffers impose: the run is the finer of the two figures.
pub(in crate::scheduler::devices) const GRAND_BOULE_RUN_FRAMES: usize = 128;

/// The bound `GrandBouleBody::render_run` reads the instrument's channel
/// buffers under, refused at compile time rather than asserted at render time.
/// A run longer than the buffers would read past both of them through the raw
/// pointers `process` returns, so the figure above may never be raised past the
/// instrument's own ceiling.
const _: () = assert!(GRAND_BOULE_RUN_FRAMES <= GRAND_BOULE_BLOCK_FRAMES);

/// Note-voices one hosted Grand Boule can sound at once.
///
/// The figure the web runtime builds its own instance with
/// (`GRAND_BOULE_VOICE_COUNT` in `grandBouleEngineCore.ts`), so a strip that
/// moves between the two runtimes steals voices at the same point rather than
/// sounding different under load.
pub(in crate::scheduler::devices) const GRAND_BOULE_MAX_VOICES: u32 = 64;

/// Share the DSP's 256-event run queue with the entire ordinary MIDI buffer.
/// The DSP owns its queue size (`GRAND_BOULE_MAX_BLOCK_EVENTS`); the pressure
/// test exercises both budgets at capacity against the real instance.
pub(in crate::scheduler::devices) const GRAND_BOULE_PREVIEW_EVENT_CAPACITY: usize =
    256 - crate::midi_fx::MIDI_EVENT_BUFFER_CAPACITY;
/// Where the Grand Boule's damper starts holding a released key.
///
/// The instrument's own threshold, spelled here because it exposes no reading
/// of its pedals: `GrandBouleEngine::set_sustain` and its `note_off` both split
/// engaged from not at this position, so a body deciding whether a stop can
/// still release a key softly has to split it at the same place.
pub(in crate::scheduler::devices) const GRAND_BOULE_DAMPER_ENGAGED_POSITION: f32 = 0.5;
