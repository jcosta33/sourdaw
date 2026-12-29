//! Shared fixtures for the owning module.

// @generated-imports-begin
use daw_dsp::toaster::ToasterInstance;

use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::instruments::toaster::ToasterBody;
use crate::scheduler::devices::instruments::toaster::TOASTER_PAD_COUNT;
use crate::scheduler::devices::instruments::toaster::TOASTER_RUN_FRAMES;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::tests::support::*;
use crate::timeline::BuiltinParamName;
// @generated-imports-end

/// The rate every Toaster spec here builds its body at, which is the rate
/// [`Harness::new`] builds its scheduler at. Every envelope coefficient,
/// oscillator frequency and delay length in the machine is derived from it,
/// so a reference instance built at another rate is a different kit.
pub(in crate::scheduler) const TOASTER_RATE: f32 = 48_000.0;

/// The MIDI velocity every Toaster fixture stamps a hit with, and — because
/// the body passes velocity on the MIDI scale — the figure the reference
/// instance below is struck with too.
pub(in crate::scheduler) const TOASTER_VELOCITY: u8 = 100;

/// The `midi_note` a reference strike carries, spelled independently of
/// [`TOASTER_NEUTRAL_MIDI_NOTE`] rather than reusing it: reusing the
/// production constant would make the oracle agree with the body by
/// construction and pass even if the body started transposing its pads.
pub(in crate::scheduler) const TOASTER_REFERENCE_MIDI_NOTE: u8 = 60;

/// One of the machine's own parameter names, as the mapper resolves it.
pub(in crate::scheduler) fn toaster_name(name: &str) -> BuiltinParamName {
    BuiltinParamName::parse(name).expect("the fixture spells a well-shaped parameter name")
}

/// Engine-spelled Toaster names in the carrier
/// [`PluginCore::toaster_with_patch`] takes.
pub(in crate::scheduler) fn toaster_patch(entries: &[(&str, f32)]) -> Vec<(BuiltinParamName, f32)> {
    entries
        .iter()
        .map(|(name, value)| (toaster_name(name), *value))
        .collect()
}

/// The body [`PluginCore::toaster_with_patch`] built, unwrapped so a spec
/// can render through it directly.
pub(in crate::scheduler) fn toaster_body(patch: &[(&str, f32)]) -> Box<ToasterBody> {
    let PluginCore::Toaster(body) =
        PluginCore::toaster_with_patch(TOASTER_RATE, &toaster_patch(patch))
    else {
        unreachable!("toaster_with_patch builds the toaster variant");
    };
    body
}

/// A hit on `note`, stamped for `frame`.
pub(in crate::scheduler) fn toaster_hit(note: u8, frame: u32) -> MidiNoteEvent {
    let mut event = note_on(note);
    event.velocity = TOASTER_VELOCITY;
    event.frame_offset = frame;
    event
}

/// The release of `note`, stamped for `frame`.
pub(in crate::scheduler) fn toaster_release(note: u8, frame: u32) -> MidiNoteEvent {
    let mut event = toaster_hit(note, frame);
    event.is_note_on = false;
    event
}

/// `frames` rendered through `body` into silence, which is what a strip
/// carrying this generator and nothing else hands it.
pub(in crate::scheduler) fn toaster_render(
    body: &mut ToasterBody,
    frames: usize,
    events: &[MidiNoteEvent],
) -> (Vec<f32>, Vec<f32>) {
    let mut left = vec![0.0_f32; frames];
    let mut right = vec![0.0_f32; frames];
    body.process(&mut left, &mut right, frames, events);
    (left, right)
}

/// `frames` rendered by a bare [`ToasterInstance`], driven the way the
/// worklet drives it: [`TOASTER_RUN_FRAMES`] at a time, with `deliver`
/// called with the run index before each run renders.
///
/// The reference side of the specs below — the instrument is driven
/// directly here, so what they compare is the body's splitting, addressing
/// and summing against the instrument's own output rather than one body
/// against another.
pub(in crate::scheduler) fn render_toaster_reference(
    frames: usize,
    mut deliver: impl FnMut(usize, &mut ToasterInstance),
) -> (Vec<f32>, Vec<f32>) {
    let mut instance = ToasterInstance::new(TOASTER_RATE, TOASTER_PAD_COUNT);
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    let mut rendered = 0;
    let mut run = 0;
    while rendered < frames {
        let run_frames = (frames - rendered).min(TOASTER_RUN_FRAMES);
        deliver(run, &mut instance);
        let rendered_left = instance.process(run_frames as u32);
        let rendered_right = instance.get_right_ptr();
        // SAFETY: both pointers name the instrument's own output buffer,
        // whose constructor sizes every channel at 4096 frames and which no
        // method resizes; `run_frames` is bounded by `TOASTER_RUN_FRAMES`,
        // well inside that, and the right channel starts one such channel
        // past the left. Nothing mutates the instrument between the render
        // and these reads.
        left.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_left, run_frames)
        });
        // SAFETY: `rendered_right` is the right channel one 4096-frame
        // channel past the left in that same buffer, so `run_frames` from it
        // stay inside the allocation, untouched since the render.
        right.extend_from_slice(unsafe {
            std::slice::from_raw_parts(rendered_right, run_frames)
        });
        rendered += run_frames;
        run += 1;
    }
    (left, right)
}

/// A kit patch that reaches all three doors the body has: the machine's own
/// `master_gain`, one pad's `tune`, and one pad panned hard enough off
/// centre that the two channels of the render differ.
pub(in crate::scheduler) const TOASTER_KIT: &[(&str, f32)] = &[
    ("master_gain", 0.9),
    ("pad0_tune", 3.0),
    ("pad5_pan", -0.8),
    ("voice_calibration", 1.0),
];

/// The frames the two parity specs below render. 3000 lands off the run
/// boundary, so the body must split it into twenty-three whole runs and a
/// 56-frame tail, which is exactly how the reference is driven.
pub(in crate::scheduler) const TOASTER_PARITY_FRAMES: usize = 3000;

/// Pad 0 in the low bank, the fixture's first hit.
pub(in crate::scheduler) const TOASTER_PARITY_KICK_NOTE: u8 = 36;

/// Pad 5 in the low bank, the fixture's panned second hit.
pub(in crate::scheduler) const TOASTER_PARITY_RIM_NOTE: u8 = 41;

/// The run holding frame 700, which is `700 / TOASTER_RUN_FRAMES`.
pub(in crate::scheduler) const TOASTER_PARITY_RIM_RUN: usize = 5;

/// The kit and the two hits of [`TOASTER_KIT`]'s fixture, driven the way
/// the worklet drives the instrument — the pad index and the pad-side name
/// apart, never as one `pad5_pan` string — so the body's own reading of
/// those names is what an equality against this reference tests.
pub(in crate::scheduler) fn drive_toaster_parity_reference(run: usize, instance: &mut ToasterInstance) {
    if run == 0 {
        instance.set_param("master_gain", 0.9);
        instance.set_pad_param(0, "tune", 3.0);
        instance.set_pad_param(5, "pan", -0.8);
        instance.set_param("voice_calibration", 1.0);
        instance.note_on(0, 100.0, TOASTER_REFERENCE_MIDI_NOTE);
    }
    if run == TOASTER_PARITY_RIM_RUN {
        instance.note_on(5, 100.0, TOASTER_REFERENCE_MIDI_NOTE);
    }
}
