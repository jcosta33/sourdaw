//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::devices::instruments::toaster::toaster_pad_for_note;
use crate::scheduler::devices::instruments::toaster::toaster_pad_key;
use crate::scheduler::devices::instruments::toaster::TOASTER_LOW_BANK_START;
use crate::scheduler::devices::registry::PluginCore;
// @generated-imports-end

use super::*;

#[test]
fn a_toaster_patch_calibrates_a_named_modal_pad_and_clears_in_place() {
    const WOODBLOCK: f32 = 30.0;
    let events = [toaster_hit(40, 0)];
    let named_only = [("pad4_engine_type", WOODBLOCK), ("pad4_decay", 0.0)];
    let mut body = toaster_body(&[
        ("voice_calibration", 1.0),
        ("pad4_engine_type", WOODBLOCK),
        ("pad4_decay", 0.0),
    ]);
    let balanced = toaster_render(&mut body, TOASTER_PARITY_FRAMES, &events);
    let unscaled = toaster_render(
        &mut toaster_body(&named_only),
        TOASTER_PARITY_FRAMES,
        &events,
    );
    assert!(unscaled.0.iter().any(|sample| sample.abs() > 1e-5));
    for (scaled, original) in balanced
        .0
        .iter()
        .chain(&balanced.1)
        .zip(unscaled.0.iter().chain(&unscaled.1))
    {
        assert!((scaled - original * 40.0).abs() < 1e-6);
    }

    toaster_render(&mut body, TOASTER_RATE as usize, &[]);
    body.load_patch(&toaster_patch(&[("voice_calibration", 0.0)]));
    assert_eq!(
        toaster_render(&mut body, TOASTER_PARITY_FRAMES, &events),
        unscaled
    );
}

/// A `pad<N>_<name>` address names the pad it spells and nothing else.
///
/// The table is [`toaster_pad_key`]'s whole contract, including the four
/// shapes that address no pad: a name with no index, one whose index is past
/// the grid, one with an empty pad-side name, and one whose index is not
/// digits at all. Each of those would otherwise be handed to the pad engine
/// as some other pad's parameter, or to the kit's own `set_param` as a name
/// it would silently ignore.
///
/// The render below is what says the address is used rather than merely
/// parsed: `muted` is a pad's own name, so a patch that reached pad 4 leaves
/// a hit on pad 4 silent while its neighbour, carrying the same patch, still
/// sounds.
#[test]
fn a_toaster_pad_key_addresses_the_pad_it_names() {
    const CASES: &[(&str, Option<(u8, &str)>)] = &[
        ("pad0_volume", Some((0, "volume"))),
        ("pad15_send_reverb", Some((15, "send_reverb"))),
        ("pad16_volume", None),
        ("pad_volume", None),
        ("pad3_", None),
        ("padx_volume", None),
        ("master_gain", None),
    ];

    for (name, expected) in CASES {
        assert_eq!(
            toaster_pad_key(name),
            *expected,
            "'{name}' does not address the pad it names"
        );
    }

    const FRAMES: usize = 3000;
    /// Pad 4 in the low bank, the pad the patch mutes.
    const MUTED_NOTE: u8 = 40;
    /// Pad 5 in the low bank, which the same patch leaves alone.
    const SOUNDING_NOTE: u8 = 41;
    const MUTE_PAD_4: &[(&str, f32)] = &[("pad4_muted", 1.0)];

    let (muted_left, muted_right) = toaster_render(
        &mut toaster_body(MUTE_PAD_4),
        FRAMES,
        &[toaster_hit(MUTED_NOTE, 0)],
    );
    let (sounding_left, sounding_right) = toaster_render(
        &mut toaster_body(MUTE_PAD_4),
        FRAMES,
        &[toaster_hit(SOUNDING_NOTE, 0)],
    );

    assert!(
        muted_left
            .iter()
            .chain(muted_right.iter())
            .all(|sample| *sample == 0.0),
        "the mute never reached pad 4, so a hit on it still sounds"
    );
    assert!(
        sounding_left
            .iter()
            .chain(sounding_right.iter())
            .any(|sample| *sample != 0.0),
        "the same patch silenced pad 5 as well, so the mute landed on the wrong pad or on \
         every pad"
    );
}

/// A note reaches the pad its bank names, and a note in neither bank sounds
/// nothing.
///
/// The table is [`toaster_pad_for_note`]'s whole contract: both banks'
/// first and last notes, and the note one below and one above each of them.
/// The two banks overlap in pad index and not in note, so an off-by-one at
/// either end silently re-addresses sixteen pads.
///
/// The render below is what says the mapping is used. The two banks name
/// the same pad, so a hit written in either octave must render the same
/// sound; a note between the banks names no pad, and the body sounds
/// nothing for it rather than folding it onto pad 0.
#[test]
fn a_toaster_note_reaches_the_pad_its_bank_names() {
    const CASES: &[(u8, Option<u8>)] = &[
        (35, None),
        (36, Some(0)),
        (51, Some(15)),
        (52, None),
        (59, None),
        (60, Some(0)),
        (75, Some(15)),
        (76, None),
    ];

    for (note, expected) in CASES {
        assert_eq!(
            toaster_pad_for_note(*note),
            *expected,
            "note {note} does not reach the pad its bank names"
        );
    }

    const FRAMES: usize = 3000;
    /// Pad 0 in the low bank.
    const LOW_BANK_NOTE: u8 = 36;
    /// The same pad, in the high bank.
    const HIGH_BANK_NOTE: u8 = 60;
    /// One note past the low bank, and one short of the high one.
    const UNBANKED_NOTE: u8 = 52;

    let (low_left, low_right) = toaster_render(
        &mut toaster_body(&[]),
        FRAMES,
        &[toaster_hit(LOW_BANK_NOTE, 0)],
    );
    let (high_left, high_right) = toaster_render(
        &mut toaster_body(&[]),
        FRAMES,
        &[toaster_hit(HIGH_BANK_NOTE, 0)],
    );
    let (unbanked_left, unbanked_right) = toaster_render(
        &mut toaster_body(&[]),
        FRAMES,
        &[toaster_hit(UNBANKED_NOTE, 0)],
    );

    assert!(
        low_left
            .iter()
            .chain(low_right.iter())
            .any(|sample| *sample != 0.0),
        "the low bank's own hit is silent, so the equality below says nothing"
    );
    assert_eq!(
        (low_left, low_right),
        (high_left, high_right),
        "the two banks' first notes render differently, so they do not name one pad"
    );
    assert!(
        unbanked_left
            .iter()
            .chain(unbanked_right.iter())
            .all(|sample| *sample == 0.0),
        "a note in neither bank sounded, so it was folded onto a pad it was not written for"
    );
}

/// A record's `delay_time` is read as milliseconds, the unit a kit persists
/// it in.
///
/// `StereoDelay::set_param` consumes seconds and multiplies by the sample
/// rate, while `ToasterKit` persists milliseconds and the worklet converts
/// at its own door (`toEngineKitParamValue`, `toasterProcessor.ts`). A body
/// that forwarded the figure verbatim would set a 250-*second* delay, which
/// the two-second line clamps to its own ceiling: the same saved kit would
/// echo on the beat under the worklet and not at all under the engine.
///
/// The oracle is sample identity against a bare instrument given the
/// converted figure, and the render is long enough to carry the 250 ms tap.
/// The inequality beside it is what a missing conversion cannot survive: the
/// clamped line has not repeated once inside this window, so its render is
/// the hit alone.
#[test]
fn a_toaster_delay_time_arrives_in_milliseconds() {
    /// Past the 12 000-frame tap at this rate, and far short of the 96 000
    /// frames the line's own two-second ceiling would delay by.
    const FRAMES: usize = 14_000;
    const DELAY_MILLISECONDS: f32 = 250.0;
    const DELAY_SECONDS: f32 = 0.25;
    /// Pad 0 in the low bank.
    const KICK_NOTE: u8 = 36;

    let events = [toaster_hit(KICK_NOTE, 0)];
    let mut body = toaster_body(&[
        ("pad0_send_delay", 1.0),
        ("delay_mix", 1.0),
        ("delay_time", DELAY_MILLISECONDS),
    ]);
    let (body_left, body_right) = toaster_render(&mut body, FRAMES, &events);

    let (converted_left, converted_right) =
        render_toaster_reference(FRAMES, |run, instance| {
            if run == 0 {
                instance.set_pad_param(0, "send_delay", 1.0);
                instance.set_param("delay_mix", 1.0);
                instance.set_param("delay_time", DELAY_SECONDS);
                instance.note_on(0, 100.0, TOASTER_REFERENCE_MIDI_NOTE);
            }
        });
    let (unconverted_left, _) = render_toaster_reference(FRAMES, |run, instance| {
        if run == 0 {
            instance.set_pad_param(0, "send_delay", 1.0);
            instance.set_param("delay_mix", 1.0);
            instance.set_param("delay_time", DELAY_MILLISECONDS);
            instance.note_on(0, 100.0, TOASTER_REFERENCE_MIDI_NOTE);
        }
    });

    assert_eq!(
        body_left, converted_left,
        "the body's left channel is not what the instrument renders for a quarter-second delay"
    );
    assert_eq!(
        body_right, converted_right,
        "the body's right channel is not what the instrument renders for a quarter-second \
         delay"
    );
    assert!(
        body_left
            .iter()
            .chain(body_right.iter())
            .any(|sample| *sample != 0.0),
        "the body rendered silence, so the equality above says nothing"
    );
    assert_ne!(
        body_left, unconverted_left,
        "the unconverted figure renders the same block, so this window cannot tell a delay \
         in seconds from one in milliseconds"
    );
}

/// The body declares no latency, and reports none.
///
/// The machine produces its material in the block it was asked for, and the
/// worklet declares nothing for its own node, so a hosted kit sits where a
/// worklet kit sits. The two readings are the same fact from the two sides
/// the graph uses: [`ToasterBody::latency_samples`] is what the body reports,
/// and [`PluginCore::declared_latency_frames`] is what the mapper publishes
/// at registration — `None`, so no `SetEffectLatency` follows the body
/// across the ring at all.
#[test]
fn a_toaster_body_reports_no_latency() {
    assert_eq!(
        toaster_body(&[]).latency_samples(),
        0,
        "the body reports a group delay the drum machine does not have"
    );
    assert_eq!(
        PluginCore::toaster_with_patch(TOASTER_RATE, &toaster_patch(TOASTER_KIT))
            .declared_latency_frames(),
        None,
        "the record path declares a figure for a body that has none, so the graph holds every \
         route meeting this strip back by it"
    );
}

/// The body renders, strikes, releases and takes writes without allocating.
///
/// The guard is the oracle, and it covers all three paths the callback
/// takes: the render, the note delivery, and the parameter writes. The
/// writes are chosen for the arms that do the most work — `pad0_engine_type`
/// re-selects a pad's voice and resets its engine parameters,
/// `delay_time` re-derives the line's read position, and `reverb_mix`
/// reaches the plate — because an arm that merely stored a float could not
/// allocate whatever the body did around it.
///
/// The construction, the warming render and the event slices stay outside
/// the guard: the constructor legitimately allocates the whole machine
/// (ADR 0020), and building a `Vec` of events allocates too.
///
/// The two assertions beside the guard refuse a vacuous pass: a render that
/// came out silent covered no per-sample path, and one carrying a non-finite
/// sample would mean a write left the machine producing state the guard was
/// never the point of.
#[test]
fn a_toaster_body_does_not_allocate_while_rendering_notes_and_writes() {
    const FRAMES: usize = 512;
    /// Pad 0 in the low bank.
    const KICK_NOTE: u8 = 36;
    /// Pad 5 in the low bank.
    const RIM_NOTE: u8 = 41;

    let mut body = toaster_body(&[("pad0_send_reverb", 0.5), ("reverb_mix", 0.5)]);
    let warming = [toaster_hit(KICK_NOTE, 0)];
    let guarded = [
        toaster_hit(KICK_NOTE, 0),
        toaster_hit(RIM_NOTE, 200),
        toaster_release(KICK_NOTE, 400),
    ];
    let quiet: [MidiNoteEvent; 0] = [];
    let mut left = vec![0.0_f32; FRAMES];
    let mut right = vec![0.0_f32; FRAMES];
    body.process(&mut left, &mut right, FRAMES, &warming);

    left.fill(0.0);
    right.fill(0.0);
    assert_no_alloc::assert_no_alloc(|| {
        body.process(&mut left, &mut right, FRAMES, &guarded);
        body.set_param("master_gain", 0.7);
        body.set_param("pad0_engine_type", 14.0);
        body.set_param("pad0_tune", -5.0);
        body.set_param("delay_time", 250.0);
        body.set_param("reverb_mix", 0.8);
        body.process(&mut left, &mut right, FRAMES, &quiet);
    });

    assert!(
        left.iter().chain(right.iter()).any(|sample| *sample != 0.0),
        "the guarded render is silent, so it covered no per-sample path"
    );
    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a write left the drum machine producing non-finite samples"
    );
}

/// Every pad struck at once leaves the body finite.
///
/// The default kit assigns a different engine to most of the sixteen pads,
/// so one block struck across the whole grid at full velocity runs every
/// family's per-sample path at once — with the voice pool half spent and the
/// sends, buses and master gain summing all of them. A non-finite sample
/// reaching the device summing bus is not one bad sample: it silences the
/// mix from there on.
///
/// The non-silence assertion is what stops the finiteness passing
/// vacuously, because an all-zero block is finite.
#[test]
fn a_toaster_body_returns_finite_samples() {
    const FRAMES: usize = 512;
    const FULL_SCALE_VELOCITY: u8 = 127;

    let events: Vec<MidiNoteEvent> = (0..TOASTER_PAD_COUNT)
        .map(|pad| {
            let mut event = toaster_hit(TOASTER_LOW_BANK_START + pad as u8, 0);
            event.velocity = FULL_SCALE_VELOCITY;
            event
        })
        .collect();
    let (left, right) = toaster_render(&mut toaster_body(&[]), FRAMES, &events);

    assert!(
        left.iter()
            .chain(right.iter())
            .all(|sample| sample.is_finite()),
        "a non-finite sample left the callback, so every route downstream of this strip is \
         poisoned from here on"
    );
    assert!(
        left.iter().chain(right.iter()).any(|sample| *sample != 0.0),
        "the whole grid rendered silence, so the finiteness above says nothing"
    );
}
