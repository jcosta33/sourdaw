//! Tests for the owned built-in body.

// @generated-imports-begin
// @generated-imports-end

use super::*;

/// The body renders exactly what the instrument it wraps renders, run by
/// run, for the same kit, the same hits and the same release.
///
/// This is the whole claim of the body's process path: the split into runs,
/// the pad a note addresses, the velocity scale the strike carries, the
/// neutral `midi_note` that leaves the pad untransposed, the pad-side
/// spelling of `pad0_tune` and `pad5_pan`, the release reaching
/// `note_off(pad)`, and the sum into the pair.
///
/// The second hit is stamped at frame 700, inside run 5, so a body that
/// delivered every event at the head of the callback would sound it
/// nineteen runs early and fail rather than pass.
///
/// The kick's release is stamped at frame 1500, inside run 11, and the
/// reference lifts pad 0 at the head of that same run. This is what keeps
/// the note-off arm of [`ToasterBody::deliver`] observed: a body that
/// dropped it would leave the kick ringing through the 1500 frames the
/// reference spends choking it (`DrumVoice::release`,
/// `crates/daw-dsp/src/toaster/voice.rs`). The engine's own stop
/// synthesises exactly this event per held pad
/// ([`ActiveEffect::release_sounding_notes`]), which is why the body must
/// keep taking it even though the live note producer withholds a *clip's*
/// release from a drum machine.
///
/// The three assertions beside the equality refuse a vacuous pass: a silent
/// render matches a silent reference, and a render whose channels are equal
/// would match a reference that had copied one channel into both.
#[test]
fn a_toaster_body_renders_what_the_instance_renders_run_by_run() {
    /// The frame the kick is released at.
    const RELEASE_FRAME: u32 = 1500;
    /// The run holding it, which is `1500 / TOASTER_RUN_FRAMES`.
    const RELEASE_RUN: usize = 11;

    let events = [
        toaster_hit(TOASTER_PARITY_KICK_NOTE, 0),
        toaster_hit(TOASTER_PARITY_RIM_NOTE, 700),
        toaster_release(TOASTER_PARITY_KICK_NOTE, RELEASE_FRAME),
    ];
    let mut body = toaster_body(TOASTER_KIT);
    let (body_left, body_right) = toaster_render(&mut body, TOASTER_PARITY_FRAMES, &events);

    let (instance_left, instance_right) =
        render_toaster_reference(TOASTER_PARITY_FRAMES, |run, instance| {
            drive_toaster_parity_reference(run, instance);
            if run == RELEASE_RUN {
                instance.note_off(0);
            }
        });

    assert_eq!(
        body_left, instance_left,
        "the body's left channel is not what the instrument renders for the same kit, hits \
         and release"
    );
    assert_eq!(
        body_right, instance_right,
        "the body's right channel is not what the instrument renders for the same kit, hits \
         and release"
    );
    assert!(
        body_left
            .iter()
            .chain(body_right.iter())
            .any(|sample| *sample != 0.0),
        "the body rendered silence, so the equality above says nothing"
    );
    assert_ne!(
        body_left, body_right,
        "the two channels are identical, so the fixture's panned pad never moved and a body \
         that read one channel twice would pass"
    );
}

#[test]
fn a_toaster_percussion_shaping_patch_reaches_the_native_render_and_resets_in_place() {
    let events = [toaster_hit(TOASTER_PARITY_RIM_NOTE, 0)];
    let legacy_patch = [("pad5_engine_type", 25.0), ("pad5_tone", 0.9)];
    let legacy = toaster_render(
        &mut toaster_body(&legacy_patch),
        TOASTER_PARITY_FRAMES,
        &events,
    );
    assert!(legacy.0.iter().any(|sample| *sample != 0.0));

    let mut body = toaster_body(&legacy_patch);
    body.load_patch(&toaster_patch(&[("percussion_shaping", 1.0)]));
    let shaped = toaster_render(&mut body, TOASTER_PARITY_FRAMES, &events);
    assert!(shaped.0.iter().any(|sample| *sample != 0.0));
    assert_ne!(shaped, legacy);

    toaster_render(&mut body, TOASTER_RATE as usize, &[]);
    body.load_patch(&toaster_patch(&[("percussion_shaping", 0.0)]));
    assert_eq!(
        toaster_render(&mut body, TOASTER_PARITY_FRAMES, &events),
        legacy
    );
}

#[test]
fn a_toaster_circuit_crunch_patch_reaches_the_native_render() {
    let events = [toaster_hit(TOASTER_PARITY_KICK_NOTE, 0)];
    let dry_patch = [("pad0_engine_type", 13.0), ("pad0_drive", 0.0)];
    let legacy_patch = [("pad0_engine_type", 13.0), ("pad0_drive", 8.0)];
    let patch = [
        ("pad0_engine_type", 13.0),
        ("pad0_drive", 8.0),
        ("circuit_crunch", 1.0),
    ];
    let dry = toaster_render(
        &mut toaster_body(&dry_patch),
        TOASTER_PARITY_FRAMES,
        &events,
    );
    let legacy = toaster_render(
        &mut toaster_body(&legacy_patch),
        TOASTER_PARITY_FRAMES,
        &events,
    );
    let enabled = toaster_render(&mut toaster_body(&patch), TOASTER_PARITY_FRAMES, &events);

    assert!(dry.0.iter().any(|sample| *sample != 0.0));
    assert!(
        legacy == dry,
        "a legacy native patch must keep its original render"
    );
    assert!(
        enabled != dry,
        "the opt-in must reach the native patch's PCM"
    );
}

/// The body joins what it renders to whatever already stands in the pair.
///
/// An instrument is a generator, and the buffers it is handed carry the
/// chain's material up to its place in it — a second generator on the same
/// strip, or a device the splice placed ahead of it. Every other fixture
/// here renders into silence, where `*out = *sample` and `*out += *sample`
/// are the same write, so this is the one spec that can tell them apart:
/// the pair opens on a non-zero constant and each output sample must be
/// that constant plus the reference instrument's own sample, exactly.
///
/// The non-silence assertion is what stops the equality passing vacuously.
/// A reference that rendered nothing would make the sum and the overwrite
/// agree again.
#[test]
fn a_toaster_body_sums_into_what_already_stands_in_the_pair() {
    /// What the chain has already written where this body renders. Chosen
    /// well clear of zero so an overwrite cannot round its way to a pass.
    const STANDING: f32 = 0.25;

    let events = [
        toaster_hit(TOASTER_PARITY_KICK_NOTE, 0),
        toaster_hit(TOASTER_PARITY_RIM_NOTE, 700),
    ];
    let mut body = toaster_body(TOASTER_KIT);
    let mut left = vec![STANDING; TOASTER_PARITY_FRAMES];
    let mut right = vec![STANDING; TOASTER_PARITY_FRAMES];
    body.process(&mut left, &mut right, TOASTER_PARITY_FRAMES, &events);

    let (instance_left, instance_right) =
        render_toaster_reference(TOASTER_PARITY_FRAMES, drive_toaster_parity_reference);
    let summed_left: Vec<f32> = instance_left
        .iter()
        .map(|sample| STANDING + *sample)
        .collect();
    let summed_right: Vec<f32> = instance_right
        .iter()
        .map(|sample| STANDING + *sample)
        .collect();

    assert_eq!(
        left, summed_left,
        "the body's left channel is not what already stood there plus what the instrument \
         rendered, so it overwrote the chain instead of joining it"
    );
    assert_eq!(
        right, summed_right,
        "the body's right channel is not what already stood there plus what the instrument \
         rendered, so it overwrote the chain instead of joining it"
    );
    assert!(
        instance_left
            .iter()
            .chain(instance_right.iter())
            .any(|sample| *sample != 0.0),
        "the reference rendered silence, so summing and overwriting agree and the equalities \
         above say nothing"
    );
}

/// The `engine_type` wire value for the generic kick engine (`Pad::set_param`,
/// `crates/daw-dsp/src/toaster/pad.rs`), which is the engine whose own
/// `set_param` reads `base_freq` (`crates/daw-dsp/src/toaster/engines/kick.rs`).
const TOASTER_KICK_ENGINE: f32 = 0.0;

/// A base frequency well away from that engine's own 50 Hz default
/// (`DEFAULT_BASE_FREQ`) and inside the 30..200 Hz band it clamps to. Above
/// 1.0 as well, because the pad reads a value at or below 1.0 as "no base
/// frequency of my own" and stores the default instead — the same value the
/// reset stores, which would make a lost write indistinguishable from a
/// kept one.
const TOASTER_KICK_BASE_FREQ: f32 = 120.0;

#[test]
fn a_toaster_patch_voices_an_authored_808_and_resets_to_legacy_in_place() {
    let events = [toaster_hit(36, 0)];
    let mut body = toaster_body(&[
        ("pad0_resonator_tuning", 1.0),
        ("pad0_tune", 12.0),
        ("pad0_decay", 0.0),
        ("pad0_engine_type", 22.0),
    ]);
    let authored = toaster_render(&mut body, 8192, &events);
    let mut neutral_body = toaster_body(&[("pad0_engine_type", 22.0), ("pad0_decay", 0.0)]);
    let neutral = toaster_render(&mut neutral_body, 8192, &events);
    assert!(neutral.0.iter().any(|sample| sample.abs() > 0.1));
    assert_ne!(authored.0, neutral.0);

    // The short prior hit must end before reusing the engine for an older
    // kit. Its Tune is still serialized, but absent tuning mode projects 0.
    toaster_render(&mut body, TOASTER_RATE as usize, &[]);
    body.load_patch(&toaster_patch(&[
        ("pad0_resonator_tuning", 0.0),
        ("pad0_tune", 12.0),
        ("pad0_decay", 0.0),
        ("pad0_engine_type", 22.0),
    ]));
    assert_eq!(toaster_render(&mut body, 8192, &events), neutral);
}

/// A patch's `pad<N>_engine_type` lands before that pad's engine parameters,
/// whichever order the record is drawn in.
///
/// This is what [`TOASTER_PATCH_PRECEDENCE`] is for. `Pad::set_param`'s
/// `engine_type` arm calls `reset_engine_params`, which puts `base_freq`
/// back to "none of my own", so a record drawn in name order — `base_freq`
/// before `engine_type`, which is how `immediate_device_parameters`
/// (`crates/sourdaw-native/src/commands/graph.rs`) orders everything outside
/// the law — would write the frequency and then throw it away.
///
/// The oracle is sample identity between the two draws on both channels. The
/// third render is what makes that identity mean something: a pad carrying
/// only the engine selection sounds the engine's own default frequency, so
/// a body that lost the `base_freq` write in either draw renders *that*
/// instead and fails here.
#[test]
fn a_toaster_patch_writes_the_engine_type_before_the_engine_parameters() {
    const FRAMES: usize = 3000;
    /// Pad 2 in the low bank.
    const PAD_2_NOTE: u8 = 38;

    const AUTHORED: &[(&str, f32)] = &[
        ("pad2_base_freq", TOASTER_KICK_BASE_FREQ),
        ("pad2_engine_type", TOASTER_KICK_ENGINE),
    ];
    let reversed: Vec<(&str, f32)> = AUTHORED.iter().rev().copied().collect();
    let events = [toaster_hit(PAD_2_NOTE, 0)];

    let (authored_left, authored_right) =
        toaster_render(&mut toaster_body(AUTHORED), FRAMES, &events);
    let (reversed_left, reversed_right) =
        toaster_render(&mut toaster_body(&reversed), FRAMES, &events);

    assert_eq!(
        authored_left, reversed_left,
        "the record's order changed the left channel, so the engine selection did not lead \
         the patch"
    );
    assert_eq!(
        authored_right, reversed_right,
        "the record's order changed the right channel, so the engine selection did not lead \
         the patch"
    );
    assert!(
        authored_left
            .iter()
            .chain(authored_right.iter())
            .any(|sample| *sample != 0.0),
        "both draws are silent, so the identity above says nothing"
    );

    let (selection_only_left, _) = toaster_render(
        &mut toaster_body(&[("pad2_engine_type", TOASTER_KICK_ENGINE)]),
        FRAMES,
        &events,
    );
    assert_ne!(
        authored_left, selection_only_left,
        "the base frequency never reached the pad, so this patch would render the same \
         whatever order it carried its two keys in"
    );
}

#[test]
fn a_toaster_patch_routes_fm_kick_at_neutral_pitch_in_both_midi_banks() {
    let patch = &[
        ("pad0_engine_type", 36.0),
        ("pad0_tune", 12.0),
        ("pad0_decay", 0.36),
        ("pad0_tone", 0.6),
    ];
    let reference = render_toaster_reference(TOASTER_PARITY_FRAMES, |run, instance| {
        if run == 0 {
            instance.set_pad_param(0, "engine_type", 36.0);
            instance.set_pad_param(0, "tune", 12.0);
            instance.set_pad_param(0, "decay", 0.36);
            instance.set_pad_param(0, "tone", 0.6);
            instance.note_on(0, f32::from(TOASTER_VELOCITY), 60);
        }
    });
    assert!(reference.0.iter().any(|sample| sample.abs() > 0.15));
    for note in [36, 60] {
        let mut body = toaster_body(patch);
        let actual = toaster_render(&mut body, TOASTER_PARITY_FRAMES, &[toaster_hit(note, 0)]);
        assert!(
            actual == reference,
            "MIDI pad address {note} must preserve the authored FM kick pitch"
        );
    }
}

#[test]
fn a_toaster_patch_renders_the_selected_modal_model() {
    let mut renders = Vec::new();
    for engine_id in [7.0, 29.0, 30.0, 31.0] {
        let events = [toaster_hit(40, 0)];
        let actual = toaster_render(
            &mut toaster_body(&[("pad4_engine_type", engine_id)]),
            TOASTER_PARITY_FRAMES,
            &events,
        );
        let expected = render_toaster_reference(TOASTER_PARITY_FRAMES, |run, instance| {
            if run == 0 {
                instance.set_pad_param(4, "engine_type", engine_id);
                instance.note_on(4, f32::from(TOASTER_VELOCITY), TOASTER_REFERENCE_MIDI_NOTE);
            }
        });
        assert_eq!(actual, expected);
        let (left, right) = &actual;
        assert!(left.iter().chain(right).all(|sample| sample.is_finite()));
        assert!(left.iter().chain(right).any(|sample| *sample != 0.0));
        assert!(
            !renders.contains(&actual),
            "engine {engine_id} must sound distinct"
        );
        renders.push(actual);
    }
}
