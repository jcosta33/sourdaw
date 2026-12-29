//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

/// A damper held down while a scheduled note is released holds that note,
/// and the hosted render is the worklet's own for the same programme.
///
/// The equality is the positive claim: the reference presses the pedal at
/// run 0 — where a live controller sent before the first callback lands —
/// and releases the key at the same run the store's note-off is written
/// for. The RMS comparison is the discriminating half: a body that dropped
/// the controller, or latched it to zero, renders the second reference
/// instead, whose strings are damped from the release onwards.
///
/// Reverting `GrandBouleBody::control_change`'s CC64 arm to a no-op fails
/// the equality; so does dropping the `SendMidiControl` drain arm.
#[test]
fn a_grand_boule_holds_a_released_note_while_the_damper_is_down() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 16;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    const RELEASE_RUN: usize = 4;
    const RELEASE_FRAME: u64 = (RELEASE_RUN * GRAND_BOULE_RUN_FRAMES) as u64;
    /// Far enough past the release that the damper-lift transient has died
    /// away, so the window reads strings ringing rather than the thud.
    const TAIL: usize = RENDERED / 2;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(pedal(CC_SUSTAIN, 127));
    harness.send(schedule_phrase(
        GRAND_BOULE_ID,
        &[(0, NOTE, true), (RELEASE_FRAME, NOTE, false)],
    ));
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let reference = |damper_down: bool| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                if damper_down {
                    instance.set_sustain(127.0 / CONTROLLER_FULL_SCALE);
                }
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if run == RELEASE_RUN {
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
        })
    };
    let (held_left, held_right) = reference(true);
    let (damped_left, _damped_right) = reference(false);

    assert!(
        rms(&damped_left[TAIL..]) < rms(&held_left[TAIL..]),
        "the two references sound the same past the release ({} against {}), so the \
         equality below would hold whether or not the damper reached the instrument",
        rms(&damped_left[TAIL..]),
        rms(&held_left[TAIL..])
    );
    assert_eq!(
        hosted_left, held_left,
        "the hosted left channel is not the signal a held damper renders"
    );
    assert_eq!(
        hosted_right, held_right,
        "the hosted right channel is not the signal a held damper renders"
    );
}

/// A damper lifted before the release damps the note, and the lift is the
/// controller's own doing rather than the body forgetting the press.
///
/// The lift is sent at the head of callback 1, after the press reached the
/// instrument and while the key is still down, so it exercises a second
/// controller landing on a body that already holds one. The RMS comparison
/// is against the render where the lift never arrives.
///
/// Making `control_change`'s CC64 arm ignore a zero value — a latch that
/// only ever presses — leaves the hosted render equal to the held
/// reference and fails the equality here.
#[test]
fn a_grand_boule_damps_a_released_note_when_the_damper_is_up() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 16;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const RUNS_PER_CALLBACK: usize = CALLBACK / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    const LIFT_CALLBACK: usize = 1;
    const LIFT_RUN: usize = LIFT_CALLBACK * RUNS_PER_CALLBACK;
    const RELEASE_RUN: usize = 4;
    const RELEASE_FRAME: u64 = (RELEASE_RUN * GRAND_BOULE_RUN_FRAMES) as u64;
    const TAIL: usize = RENDERED / 2;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(pedal(CC_SUSTAIN, 127));
    harness.send(schedule_phrase(
        GRAND_BOULE_ID,
        &[(0, NOTE, true), (RELEASE_FRAME, NOTE, false)],
    ));
    let (hosted_left, hosted_right) = render_master_at_callback_heads(
        &mut harness,
        CALLBACK,
        CALLBACKS,
        |callback, harness| {
            if callback == LIFT_CALLBACK {
                harness.send(pedal(CC_SUSTAIN, 0));
            }
        },
    );

    let reference = |lifted: bool| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                instance.set_sustain(127.0 / CONTROLLER_FULL_SCALE);
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if lifted && run == LIFT_RUN {
                instance.set_sustain(0.0);
            }
            if run == RELEASE_RUN {
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
        })
    };
    let (damped_left, damped_right) = reference(true);
    let (held_left, _held_right) = reference(false);

    assert!(
        rms(&damped_left[TAIL..]) < rms(&held_left[TAIL..]),
        "lifting the damper changed nothing in the reference ({} against {}), so the \
         equality below cannot tell a delivered lift from a dropped one",
        rms(&damped_left[TAIL..]),
        rms(&held_left[TAIL..])
    );
    assert_eq!(
        hosted_left, damped_left,
        "the hosted left channel is not the signal a lifted damper renders"
    );
    assert_eq!(
        hosted_right, damped_right,
        "the hosted right channel is not the signal a lifted damper renders"
    );
}

/// A pedal pressed on one callback is still pressed on every callback
/// after it.
///
/// A controller is a state write on the instance, not a block-local event,
/// so nothing clears it at a block boundary. The note-off is stamped inside
/// callback five of twelve, so a body that cleared the pedal with its
/// block-local MIDI — or applied the controller for one block only — damps
/// the note the reference holds. That body is the second reference here,
/// which lifts the pedal at the head of the callback after the press.
#[test]
fn a_grand_boule_pedal_survives_the_callback_that_pressed_it() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 12;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const RUNS_PER_CALLBACK: usize = CALLBACK / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    /// A run inside callback five, chosen off a callback boundary.
    const RELEASE_RUN: usize = 11;
    const RELEASE_FRAME: u64 = (RELEASE_RUN * GRAND_BOULE_RUN_FRAMES) as u64;
    const TAIL: usize = (RELEASE_RUN + 2) * GRAND_BOULE_RUN_FRAMES;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(pedal(CC_SUSTAIN, 127));
    harness.send(schedule_phrase(
        GRAND_BOULE_ID,
        &[(0, NOTE, true), (RELEASE_FRAME, NOTE, false)],
    ));
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let reference = |survives: bool| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                instance.set_sustain(127.0 / CONTROLLER_FULL_SCALE);
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if !survives && run == RUNS_PER_CALLBACK {
                instance.set_sustain(0.0);
            }
            if run == RELEASE_RUN {
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
        })
    };
    let (held_left, held_right) = reference(true);
    let (one_callback_left, _one_callback_right) = reference(false);

    assert!(
        rms(&one_callback_left[TAIL..]) < rms(&held_left[TAIL..]),
        "a pedal cleared after one callback renders the same tail as one that survives \
         ({} against {}), so the equality below proves nothing about its lifetime",
        rms(&one_callback_left[TAIL..]),
        rms(&held_left[TAIL..])
    );
    assert_eq!(
        hosted_left, held_left,
        "the hosted left channel is not the signal a pedal held across callbacks renders"
    );
    assert_eq!(
        hosted_right, held_right,
        "the hosted right channel is not the signal a pedal held across callbacks renders"
    );
}

/// A stop and a locate silence a pedalled piano and leave its pedals
/// exactly where the player's foot left them.
///
/// The programme puts all three pedals in a position where they are really
/// holding the note: the key is struck, sostenuto captures the sounding
/// voice, una corda engages, the damper goes down, and only then is the key
/// released. A note-off cannot discharge that state — the instrument routes
/// one to `release_key` while a pedal holds — so what the edge has to do is
/// kill the voices without moving the foot.
///
/// Two windows say the voices died: the note is ringing before the edge and
/// the tail behind it is decisively below that. A second key struck and
/// released past the edge is what says the foot did not move — it rings on
/// under a damper nobody lifted, and the reference that lifted all three at
/// the edge damps it instead, which is what makes the equality
/// discriminating.
///
/// Both edges, because both owe the graph's live keys through
/// `AudioScheduler::owe_all_releases` and neither may lift a pedal: adding
/// a `reset_controllers` call beside the kill in
/// `AudioScheduler::pay_owed_releases` renders the lifted reference, and
/// dropping that kill leaves the pedalled voice ringing through the tail
/// window. The kill lands at the payment, which for a device the edge's
/// own drain leaves receiving a block is the head of that same block —
/// which is why the reference still writes it at the edge's run.
#[test]
fn a_transport_stop_silences_a_pedalled_grand_boule_and_keeps_the_pedals_down() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 24;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const RUNS_PER_CALLBACK: usize = CALLBACK / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    /// Where the three pedals go down and the key is let go.
    const PEDAL_CALLBACK: usize = 1;
    const PEDAL_RUN: usize = PEDAL_CALLBACK * RUNS_PER_CALLBACK;
    /// Where the edge arrives, well after the pedals took the note.
    const EDGE_CALLBACK: usize = 8;
    const EDGE_RUN: usize = EDGE_CALLBACK * RUNS_PER_CALLBACK;
    /// A second key struck past the edge, to read the pedal state it left.
    const SECOND_NOTE_CALLBACK: usize = 12;
    const SECOND_NOTE_RUN: usize = SECOND_NOTE_CALLBACK * RUNS_PER_CALLBACK;
    const SECOND_RELEASE_CALLBACK: usize = 16;
    const SECOND_RELEASE_RUN: usize = SECOND_RELEASE_CALLBACK * RUNS_PER_CALLBACK;
    /// The frame a locate jumps to. Ahead of the playhead and off every
    /// clip, so the locate is a real move and moves nothing but the
    /// position.
    const LOCATE_FRAME: u64 = 480_000;
    /// The note ringing under the pedals, past the release transient and
    /// before the edge.
    const BEFORE: std::ops::Range<usize> =
        (PEDAL_CALLBACK + 2) * CALLBACK..EDGE_CALLBACK * CALLBACK;
    /// What the edge left, before the second key is struck.
    const AFTER: std::ops::Range<usize> =
        (EDGE_CALLBACK + 1) * CALLBACK..SECOND_NOTE_CALLBACK * CALLBACK;
    /// What the second key left once it was released.
    const SECOND_AFTER: std::ops::Range<usize> =
        (SECOND_RELEASE_CALLBACK + 2) * CALLBACK..CALLBACKS * CALLBACK;
    /// How far below the ringing window the silenced tail has to sit. A
    /// kill is immediate, so this is a margin against an unrelated decay
    /// rather than a tuned figure.
    const DECISIVE: f32 = 100.0;

    /// Which trigger takes the player's hands off the keys in one render.
    #[derive(Clone, Copy)]
    enum Edge {
        /// The transport parking.
        Stop,
        /// A locate while it keeps playing.
        Locate,
    }

    let render = |edge: Edge| {
        let mut harness = Harness::new(32);
        track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
        harness.playing();
        harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
        render_master_at_callback_heads(
            &mut harness,
            CALLBACK,
            CALLBACKS,
            move |callback, harness| match callback {
                PEDAL_CALLBACK => {
                    harness.send(pedal(CC_SOSTENUTO, 127));
                    harness.send(pedal(CC_UNA_CORDA, 127));
                    harness.send(pedal(CC_SUSTAIN, 127));
                    harness.send(GraphCommand::SendMidiNote(
                        GRAND_BOULE_ID,
                        grand_boule_release(NOTE),
                    ));
                }
                EDGE_CALLBACK => {
                    harness.send(match edge {
                        Edge::Stop => stop_transport(),
                        Edge::Locate => GraphCommand::SeekFrames(LOCATE_FRAME),
                    });
                }
                SECOND_NOTE_CALLBACK => {
                    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
                }
                SECOND_RELEASE_CALLBACK => {
                    harness.send(GraphCommand::SendMidiNote(
                        GRAND_BOULE_ID,
                        grand_boule_release(NOTE),
                    ));
                }
                _ => {}
            },
        )
    };

    let reference = |lifts_pedals: bool| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if run == PEDAL_RUN {
                instance.set_sostenuto(true);
                instance.set_una_corda(true);
                instance.set_sustain(127.0 / CONTROLLER_FULL_SCALE);
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
            if run == EDGE_RUN {
                // The whole of what the edge does to a pedalled body: the
                // voices the pedals were holding are killed, and the pedals
                // themselves are not written at all. No note-off joins it —
                // the key was already let go, so the device holds no bit
                // the release could spend.
                instance.all_notes_off();
                if lifts_pedals {
                    // The order `GrandBouleBody::reset_controllers` writes
                    // them in, which is what the engine used to do here.
                    instance.set_sustain(0.0);
                    instance.set_sostenuto(false);
                    instance.set_una_corda(false);
                }
            }
            if run == SECOND_NOTE_RUN {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if run == SECOND_RELEASE_RUN {
                assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
            }
        })
    };
    let (kept_left, kept_right) = reference(false);
    let (lifted_left, _lifted_right) = reference(true);

    assert!(
        rms(&kept_left[SECOND_AFTER]) > 0.0,
        "the second key left nothing ringing under the pedals the edge kept down, so the \
         comparison below says nothing about the foot"
    );
    assert_ne!(
        kept_left[SECOND_AFTER], lifted_left[SECOND_AFTER],
        "keeping the pedals at the edge renders exactly what lifting them renders, so the \
         equalities below say nothing about where the foot was left"
    );

    for (edge_name, edge) in [("a stop", Edge::Stop), ("a locate", Edge::Locate)] {
        let (hosted_left, hosted_right) = render(edge);

        assert!(
            rms(&hosted_left[BEFORE]) > 0.0,
            "the pedals were holding nothing before {edge_name}, so its tail proves nothing"
        );
        assert!(
            rms(&hosted_left[AFTER]) * DECISIVE < rms(&hosted_left[BEFORE]),
            "{edge_name} left {} against the {} the pedals were holding, so the pedalled \
             voice rang on through it",
            rms(&hosted_left[AFTER]),
            rms(&hosted_left[BEFORE])
        );
        assert_eq!(
            hosted_left, kept_left,
            "the hosted left channel is not the signal {edge_name} that kills and keeps the \
             pedals renders"
        );
        assert_eq!(
            hosted_right, kept_right,
            "the hosted right channel is not the signal {edge_name} that kills and keeps the \
             pedals renders"
        );
    }
}
