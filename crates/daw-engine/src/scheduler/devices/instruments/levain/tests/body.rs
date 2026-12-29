//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::note_store::TimedMidiNote;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::levain::LEVAIN_RUN_FRAMES;
use crate::scheduler::midi_rules::CC_RESET_ALL_CONTROLLERS;
use crate::scheduler::midi_rules::CC_SUSTAIN_PEDAL;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

#[test]
fn a_levain_cc121_resets_sustain_and_expression_controllers() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 12;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const NOTE: u8 = LEVAIN_SPEC_NOTE;

    // 1. Scheduled CC121 lifts CC64 and resets CC1/CC2/CC11 while leaving CC7 intact.
    let mut scheduled_harness = Harness::new(32);
    track_with_levain(&mut scheduled_harness, LEVAIN_TRACK, LEVAIN_ID);
    scheduled_harness.playing();
    scheduled_harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: LEVAIN_ID,
        notes: Box::new([
            TimedMidiNote {
                at_frame: 0,
                event: MidiNoteEvent::channel_message(
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: CC_SUSTAIN_PEDAL,
                        value: 127,
                    },
                ),
            },
            TimedMidiNote {
                at_frame: 0,
                event: MidiNoteEvent::channel_message(
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: 1,
                        value: 90,
                    },
                ),
            },
            TimedMidiNote {
                at_frame: 0,
                event: MidiNoteEvent::channel_message(
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: 2,
                        value: 80,
                    },
                ),
            },
            TimedMidiNote {
                at_frame: 0,
                event: MidiNoteEvent::channel_message(
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: 7,
                        value: 50,
                    },
                ),
            },
            TimedMidiNote {
                at_frame: 0,
                event: MidiNoteEvent::channel_message(
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: 11,
                        value: 32,
                    },
                ),
            },
            TimedMidiNote {
                at_frame: 128,
                event: MidiNoteEvent::channel_message(
                    0,
                    MidiChannelMessage::ControlChange {
                        controller: CC_RESET_ALL_CONTROLLERS,
                        value: 0,
                    },
                ),
            },
            TimedMidiNote {
                at_frame: 256,
                event: levain_hit(NOTE, 0, 0),
            },
            TimedMidiNote {
                at_frame: 512,
                event: levain_release(NOTE, 0, 0),
            },
        ]),
    });
    let (hosted_left, hosted_right) =
        render_master(&mut scheduled_harness, CALLBACK, CALLBACKS);

    let expected = render_levain_reference(RENDERED, |run, instance| {
        let start = run * LEVAIN_RUN_FRAMES;
        if start == 0 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 127);
            instance.handle_cc(1, 90);
            instance.handle_cc(2, 80);
            instance.handle_cc(7, 50);
            instance.handle_cc(11, 32);
        }
        if start == 128 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 0);
            instance.handle_cc(1, 0);
            instance.handle_cc(2, 0);
            instance.handle_cc(11, 127);
        }
        if start == 256 {
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if start == 512 {
            instance.note_off_on_channel(NOTE, 0);
        }
    });
    let no_reset = render_levain_reference(RENDERED, |run, instance| {
        let start = run * LEVAIN_RUN_FRAMES;
        if start == 0 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 127);
            instance.handle_cc(1, 90);
            instance.handle_cc(2, 80);
            instance.handle_cc(7, 50);
            instance.handle_cc(11, 32);
        }
        if start == 256 {
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if start == 512 {
            instance.note_off_on_channel(NOTE, 0);
        }
    });
    let reset_volume_too = render_levain_reference(RENDERED, |run, instance| {
        let start = run * LEVAIN_RUN_FRAMES;
        if start == 0 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 127);
            instance.handle_cc(1, 90);
            instance.handle_cc(2, 80);
            instance.handle_cc(7, 50);
            instance.handle_cc(11, 32);
        }
        if start == 128 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 0);
            instance.handle_cc(1, 0);
            instance.handle_cc(2, 0);
            instance.handle_cc(7, 100);
            instance.handle_cc(11, 127);
        }
        if start == 256 {
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if start == 512 {
            instance.note_off_on_channel(NOTE, 0);
        }
    });

    assert_ne!(
        expected.0, no_reset.0,
        "reference must discriminate CC121 reset"
    );
    assert_ne!(
        expected.0, reset_volume_too.0,
        "reference must discriminate leaving CC7 untouched"
    );
    assert_eq!(hosted_left, expected.0);
    assert_eq!(hosted_right, expected.1);

    // 2. Live SendMidiControl CC121 lifts sustain mirror too.
    let mut body = levain_body(&[]);
    body.control_change(MidiControlEvent {
        controller: CC_SUSTAIN_PEDAL,
        value: 127,
        channel: 0,
    });
    assert!(body.sustain_held);
    body.control_change(MidiControlEvent {
        controller: CC_RESET_ALL_CONTROLLERS,
        value: 0,
        channel: 0,
    });
    assert!(!body.sustain_held);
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
fn a_levain_body_sums_into_what_already_stands_in_the_pair() {
    /// What the chain has already written where this body renders. Chosen
    /// well clear of zero so an overwrite cannot round its way to a pass.
    const STANDING: f32 = 0.25;

    let events = [levain_hit(LEVAIN_SPEC_NOTE, 0, 0)];
    let mut body = levain_body(&[]);
    let mut left = vec![STANDING; LEVAIN_PARITY_FRAMES];
    let mut right = vec![STANDING; LEVAIN_PARITY_FRAMES];
    body.process(&mut left, &mut right, LEVAIN_PARITY_FRAMES, &events);

    let (instance_left, instance_right) =
        render_levain_reference(LEVAIN_PARITY_FRAMES, |run, instance| {
            if run == 0 {
                instance.note_on_with_channel(LEVAIN_SPEC_NOTE, LEVAIN_SPEC_VELOCITY, 0);
            }
        });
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
        "the reference rendered silence, so the sums above are the prefill compared with \
         itself"
    );
}

/// A release narrows to the channel its strike sounded on.
///
/// Two keys can hold the same pitch on two member channels, and lifting one
/// of them must leave the other sounding. The engine narrows on the channel
/// it is given (`LevainVoicePool::release_note_matching`,
/// `crates/daw-dsp/src/levain/voice.rs`), so what this pins is that the
/// body passes the event's own channel through rather than a constant: a
/// body that sent every release on channel 0 would silence the note struck
/// on channel 3, and one that sent every release on the strike's channel by
/// accident of ordering would fail the mismatched case.
///
/// Each case is held to the instrument's own output first, so the claim is
/// parity rather than a hand-picked envelope. The tails then separate the
/// two: the fixture's zone releases over 0.05 s scaled by the family model
/// the unknown instrument id falls through to (`Percussion`, ×4.6 —
/// `InstrumentFamily::release_scale`, `crates/daw-dsp/src/levain/types.rs`),
/// so 11040 frames, and the last run of the render stands 1500 frames past
/// the release at `exp(-1500 / 11040)`, about 0.87 of the held level. The
/// bound below leaves that figure room while still refusing a body whose
/// two cases decayed identically.
#[test]
fn a_levain_body_releases_on_the_channel_the_note_came_on() {
    /// The channel the note is struck on, and the one a narrowed release
    /// must name to lift it.
    const STRUCK_ON: i16 = 3;
    /// The share of the held tail the released tail must fall below. The
    /// release curve puts it near 0.87, so this refuses two identical
    /// decays without asserting the curve's exact shape.
    const RELEASED_SHARE: f32 = 0.95;
    /// The floor the still-held tail must clear, so "quieter" is a reading
    /// of two audible tails rather than of two silences.
    const AUDIBLE_TAIL: f32 = 0.01;

    let tail = LEVAIN_PARITY_FRAMES - LEVAIN_RUN_FRAMES;
    let mut held_body = levain_body(&[]);
    let (held_left, held_right) = levain_render(
        &mut held_body,
        LEVAIN_PARITY_FRAMES,
        &[
            levain_hit(LEVAIN_SPEC_NOTE, STRUCK_ON, 0),
            levain_release(LEVAIN_SPEC_NOTE, 0, LEVAIN_RELEASE_FRAME),
        ],
    );
    let mut released_body = levain_body(&[]);
    let (released_left, released_right) = levain_render(
        &mut released_body,
        LEVAIN_PARITY_FRAMES,
        &[
            levain_hit(LEVAIN_SPEC_NOTE, STRUCK_ON, 0),
            levain_release(LEVAIN_SPEC_NOTE, STRUCK_ON, LEVAIN_RELEASE_FRAME),
        ],
    );

    let reference = |release_channel: u8| {
        render_levain_reference(LEVAIN_PARITY_FRAMES, move |run, instance| {
            if run == 0 {
                instance.note_on_with_channel(
                    LEVAIN_SPEC_NOTE,
                    LEVAIN_SPEC_VELOCITY,
                    STRUCK_ON as u8,
                );
            }
            if run == LEVAIN_RELEASE_RUN {
                instance.note_off_on_channel(LEVAIN_SPEC_NOTE, release_channel);
            }
        })
    };
    let (held_reference, _) = reference(0);
    let (released_reference, _) = reference(STRUCK_ON as u8);

    assert_eq!(
        held_left, held_reference,
        "a release addressed to another channel does not render what the instrument renders \
         for that release, so the body is not passing the event's channel through"
    );
    assert_eq!(
        released_left, released_reference,
        "a release addressed to the struck channel does not render what the instrument \
         renders for it"
    );

    let held_tail = levain_peak(&held_left[tail..]).max(levain_peak(&held_right[tail..]));
    let released_tail =
        levain_peak(&released_left[tail..]).max(levain_peak(&released_right[tail..]));
    assert!(
        held_tail > AUDIBLE_TAIL,
        "the note struck on channel {STRUCK_ON} is not sounding at the end of the render, so \
         a release addressed elsewhere silenced it"
    );
    assert!(
        released_tail < held_tail * RELEASED_SHARE,
        "the release addressed to channel {STRUCK_ON} left the note as loud as the release \
         addressed elsewhere, so nothing distinguishes the two channels"
    );
}
