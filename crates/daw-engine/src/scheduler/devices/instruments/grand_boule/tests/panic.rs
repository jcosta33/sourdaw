//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::plugin_slot::MidiControlEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

/// A spent edge record leaves no mark behind for a later un-bypass to be
/// killed by.
///
/// The mark is per-slot and outlives the record it was set for unless
/// something clears it. The stop that sets it is answered by
/// [`ActiveEffect::pay_owed_releases`], which clears it on full payment —
/// and that clear is the whole of what keeps a later, unrelated un-bypass
/// out of the kill arm. Nothing else in a session's life clears it except
/// a kill that already happened.
///
/// So the programme spends one: an unpedalled key sounding under a rolling
/// transport, parked, which owes ordinary note-offs and pays them in full.
/// Then it rolls again, sounds a second key, presses the damper, and takes
/// the device off the signal and back — an un-bypass with no transport
/// edge of its own, whose releases
/// [`AudioScheduler::owe_releases_on_resume`] deliberately does not mark.
/// With the mark spent the payment pays, and the damper the player is
/// standing on holds the strings. With a stale one it reads the pedal,
/// kills the voices and leaves the window behind the resume silent.
///
/// Deleting the clear in [`ActiveEffect::pay_owed_releases`] fails the
/// second assertion here; every other `grand_boule` spec stays green,
/// because none of them spends an edge record before the un-bypass it
/// reads.
#[test]
fn a_grand_boule_un_bypassed_after_a_spent_transport_edge_still_pays_under_the_damper() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 32;
    const NOTE: u8 = 60;
    /// Where the transport parks with the first, unpedalled key sounding:
    /// the edge marks the slot and the note-offs it owes are paid in full.
    const FIRST_STOP_CALLBACK: usize = 4;
    /// Where it rolls again.
    const ROLL_CALLBACK: usize = 8;
    /// Where the second key goes down.
    const SECOND_NOTE_CALLBACK: usize = 10;
    /// Where the damper goes down, with that key still held.
    const PEDAL_CALLBACK: usize = 12;
    /// Where the device leaves the signal.
    const BYPASS_CALLBACK: usize = 16;
    /// Where it comes back, which is where the banked release is paid —
    /// under the damper, and with no transport edge of its own.
    const RESUME_CALLBACK: usize = 20;
    /// The second key ringing under the damper, past its attack and before
    /// the bypass.
    const BEFORE: std::ops::Range<usize> =
        (SECOND_NOTE_CALLBACK + 2) * CALLBACK..BYPASS_CALLBACK * CALLBACK;
    /// What the resume left, past its own transient.
    const AFTER: std::ops::Range<usize> =
        (RESUME_CALLBACK + 2) * CALLBACK..CALLBACKS * CALLBACK;
    /// The loudest sample a silenced body would leave there, spelled the
    /// way the stop specs spell it.
    const SILENT: f32 = 1.0e-7;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let (left, _right) = render_master_at_callback_heads(
        &mut harness,
        CALLBACK,
        CALLBACKS,
        |callback, harness| match callback {
            FIRST_STOP_CALLBACK => {
                harness.send(stop_transport());
            }
            ROLL_CALLBACK => {
                harness.playing();
            }
            SECOND_NOTE_CALLBACK => {
                harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
            }
            PEDAL_CALLBACK => {
                harness.send(pedal(CC_SUSTAIN, 127));
            }
            BYPASS_CALLBACK => {
                harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, true));
            }
            RESUME_CALLBACK => {
                harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, false));
            }
            _ => {}
        },
    );

    assert!(
        peak(&left[BEFORE]) > 0.0,
        "the second key sounded nothing before the bypass, so the window behind the resume \
         proves nothing"
    );
    assert!(
        peak(&left[AFTER]) > SILENT,
        "the resume left a loudest sample of {} behind it, so the release it owed was \
         answered by the kill the earlier stop's mark asks for — a mark that stop's own \
         payment spent",
        peak(&left[AFTER])
    );
}

/// A stop that killed and forgot a live key leaves the next stop nothing
/// to pay for it.
///
/// The key is *still down* at the first stop, which is what puts a bit in
/// the device's live set for the kill to forget: a live note-off releases
/// that bit itself, so a key the player let go leaves nothing behind to
/// observe. The pedal is sostenuto with the damper up, the one state where
/// a release paid into a killed body is audible — the instrument finds no
/// voice and no capture and fires its damper-lift noise instead.
///
/// The programme then lifts the pedal, rolls again and parks a second
/// time. That second stop owes what the device still holds, and the only
/// reason it holds nothing is that the kill drained the live set as well
/// as the stored one. Deleting `ActiveEffect::forget_sounding`'s
/// `live_sounding` drain leaves the key down, so the second stop owes it,
/// pays it into an unpedalled silent body, and prints that thud into the
/// window this reads.
#[test]
fn a_second_stop_pays_nothing_for_a_live_grand_boule_key_the_first_stop_forgot() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 32;
    const NOTE: u8 = 60;
    /// Where sostenuto goes down, capturing the key the player is holding.
    const PEDAL_CALLBACK: usize = 1;
    /// Where the transport parks the first time, with the key still down.
    const FIRST_STOP_CALLBACK: usize = 8;
    /// Where the foot comes off the sostenuto pedal, so the second stop
    /// finds an unpedalled body and pays rather than killing.
    const LIFT_CALLBACK: usize = 12;
    /// Where the transport rolls again.
    const ROLL_CALLBACK: usize = 16;
    /// Where it parks the second time.
    const SECOND_STOP_CALLBACK: usize = 20;
    /// The note ringing under the capture, past the attack and before the
    /// first stop.
    const BEFORE: std::ops::Range<usize> =
        (PEDAL_CALLBACK + 2) * CALLBACK..FIRST_STOP_CALLBACK * CALLBACK;
    /// What the second stop left behind it, past its own block.
    const AFTER: std::ops::Range<usize> =
        (SECOND_STOP_CALLBACK + 1) * CALLBACK..CALLBACKS * CALLBACK;
    /// The loudest sample that window may carry, the same token above
    /// silence the sostenuto stop spec uses: a stop with nothing owed
    /// renders exact zeros there, while the damper-lift noise a wrongly
    /// paid release prints peaks at `1.3e-6` — thirteen times this bound,
    /// quiet in absolute terms and a noise the instrument had no reason to
    /// make.
    const SILENT: f32 = 1.0e-7;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let (hosted_left, hosted_right) = render_master_at_callback_heads(
        &mut harness,
        CALLBACK,
        CALLBACKS,
        |callback, harness| match callback {
            PEDAL_CALLBACK => {
                harness.send(pedal(CC_SOSTENUTO, 127));
            }
            FIRST_STOP_CALLBACK => {
                harness.send(stop_transport());
            }
            LIFT_CALLBACK => {
                harness.send(pedal(CC_SOSTENUTO, 0));
            }
            ROLL_CALLBACK => {
                harness.playing();
            }
            SECOND_STOP_CALLBACK => {
                harness.send(stop_transport());
            }
            _ => {}
        },
    );

    assert!(
        peak(&hosted_left[BEFORE]) > 0.0,
        "the capture was holding nothing before the first stop, so nothing was killed and \
         the window behind the second stop proves nothing"
    );
    assert!(
        peak(&hosted_left[AFTER]) < SILENT,
        "the second stop left a loudest sample of {} behind it, so it owed a release for a \
         key the first stop's kill was supposed to have forgotten and paid it into a silent \
         body as a damper-lift thud",
        peak(&hosted_left[AFTER])
    );
    assert!(
        peak(&hosted_right[AFTER]) < SILENT,
        "the second stop left a loudest sample of {} in the right channel behind it",
        peak(&hosted_right[AFTER])
    );
}

/// The renderer's panic silences the instrument even while the damper is
/// holding the note, and lifts the pedal on its way out.
///
/// A panic built out of note-offs cannot reach this state: with the damper
/// down the instrument's `note_off` routes to `release_key`, so the key
/// going up leaves the strings ringing. The programme puts the body exactly
/// there — key struck, damper down, key let go — and then sends the two
/// channel-mode messages a panic is made of.
///
/// Three renders of one programme, differing only in what arrives at the
/// panic callback. The first sends nothing and is the control: its tail
/// proves the note really was still ringing, so silence in the others is
/// the panic's doing rather than the note having decayed. The second sends
/// All Sound Off alone, which kills the voices but leaves the damper down.
/// The third sends All Sound Off and Reset All Controllers, which is what
/// `panicLiveNotes` sends.
///
/// The second render is what makes the pedal lift observable: a note struck
/// and released after the panic rings on under a damper nobody lifted, and
/// damps under one Reset All Controllers raised. Dropping either arm from
/// `GrandBouleBody::control_change` therefore fails a different assertion.
#[test]
fn a_panic_sequence_silences_a_damper_held_grand_boule() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 24;
    const NOTE: u8 = 60;
    /// Where the damper goes down and the key is let go.
    const PEDAL_CALLBACK: usize = 1;
    /// Where the panic arrives, well after the damper took the note.
    const PANIC_CALLBACK: usize = 8;
    /// A second key struck past the panic, to read the pedal state it left.
    const SECOND_NOTE_CALLBACK: usize = 12;
    const SECOND_RELEASE_CALLBACK: usize = 16;
    /// The note ringing under the damper, past the release transient and
    /// before the panic.
    const BEFORE: std::ops::Range<usize> =
        (PEDAL_CALLBACK + 2) * CALLBACK..PANIC_CALLBACK * CALLBACK;
    /// What the panic left, before the second key is struck.
    const AFTER: std::ops::Range<usize> =
        (PANIC_CALLBACK + 1) * CALLBACK..SECOND_NOTE_CALLBACK * CALLBACK;
    /// What the second key left once it was released.
    const SECOND_AFTER: std::ops::Range<usize> = (SECOND_RELEASE_CALLBACK + 2) * CALLBACK
        ..(SECOND_RELEASE_CALLBACK + 2) * CALLBACK + 4 * CALLBACK;
    /// How far below the ringing window the panicked tail has to sit. A
    /// kill is immediate, so this is a margin against an unrelated decay
    /// rather than a tuned figure.
    const DECISIVE: f32 = 100.0;

    /// What arrives at the panic callback in one render.
    #[derive(Clone, Copy, PartialEq)]
    enum Panic {
        /// Nothing: the control render.
        None,
        /// All Sound Off alone, leaving the damper down.
        SoundOff,
        /// The whole sequence `panicLiveNotes` sends.
        SoundOffAndReset,
    }

    let render = |panic: Panic| {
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
                    harness.send(pedal(CC_SUSTAIN, 127));
                    harness.send(GraphCommand::SendMidiNote(
                        GRAND_BOULE_ID,
                        grand_boule_release(NOTE),
                    ));
                }
                PANIC_CALLBACK => {
                    if panic != Panic::None {
                        harness.send(pedal(CC_PANIC_ALL_SOUND_OFF, 0));
                    }
                    if panic == Panic::SoundOffAndReset {
                        harness.send(pedal(CC_PANIC_RESET_CONTROLLERS, 0));
                    }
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

    let (control_left, _control_right) = render(Panic::None);
    let (sound_off_left, _sound_off_right) = render(Panic::SoundOff);
    let (panicked_left, _panicked_right) = render(Panic::SoundOffAndReset);

    assert!(
        rms(&panicked_left[BEFORE]) > 0.0,
        "the instrument was already silent before the panic, so its tail proves nothing"
    );
    assert!(
        rms(&control_left[AFTER]) > 0.0,
        "the note had decayed on its own by {}, so the silence below is not the panic's doing",
        AFTER.start
    );
    assert!(
        rms(&panicked_left[AFTER]) * DECISIVE < rms(&panicked_left[BEFORE]),
        "the panic left {} against the {} it was holding, so the damper-held voice went on \
         ringing through it",
        rms(&panicked_left[AFTER]),
        rms(&panicked_left[BEFORE])
    );

    assert!(
        rms(&sound_off_left[SECOND_AFTER]) > 0.0,
        "the second key left nothing ringing even with the damper still down, so the \
         comparison below says nothing about the pedal being lifted"
    );
    assert!(
        rms(&panicked_left[SECOND_AFTER]) < rms(&sound_off_left[SECOND_AFTER]),
        "a key released after the whole panic rang as long as one released under a damper \
         nobody lifted ({} against {}), so Reset All Controllers never reached the pedals",
        rms(&panicked_left[SECOND_AFTER]),
        rms(&sound_off_left[SECOND_AFTER])
    );
}

#[test]
fn a_grand_boule_panel_panic_silences_only_the_addressed_piano() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 12;
    const TARGET: usize = GRAND_BOULE_ID;
    const PEER: usize = 8;
    const TARGET_NOTE: u8 = 60;
    const PEER_NOTE: u8 = 67;
    const PANIC_CALLBACK: usize = 8;
    const AFTER: std::ops::Range<usize> = PANIC_CALLBACK * CALLBACK..CALLBACKS * CALLBACK;

    #[derive(Clone, Copy, PartialEq)]
    enum Target {
        Silent,
        Sounding,
        Panicked,
    }

    let render = |target: Target, released: bool| {
        let mut harness = Harness::new(32);
        track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, TARGET);
        track_with_grand_boule(&mut harness, 2, PEER);
        harness.playing();
        harness.send(GraphCommand::SendMidiNote(PEER, note_on(PEER_NOTE)));
        if target != Target::Silent {
            harness.send(GraphCommand::SendMidiNote(TARGET, note_on(TARGET_NOTE)));
        }
        render_master_at_callback_heads(
            &mut harness,
            CALLBACK,
            CALLBACKS,
            |callback, harness| {
                if target != Target::Silent && callback == 1 {
                    harness.send(GraphCommand::SendMidiControl(
                        TARGET,
                        MidiControlEvent {
                            controller: CC_SUSTAIN,
                            value: 127,
                            channel: 0,
                        },
                    ));
                }
                if target != Target::Silent && released && callback == 2 {
                    harness.send(GraphCommand::SendMidiNote(
                        TARGET,
                        grand_boule_release(TARGET_NOTE),
                    ));
                }
                if target == Target::Panicked && callback == PANIC_CALLBACK {
                    harness.send(GraphCommand::SendMidiControl(
                        TARGET,
                        MidiControlEvent {
                            controller: CC_PANIC_ALL_SOUND_OFF,
                            value: 0,
                            channel: 0,
                        },
                    ));
                }
            },
        )
    };

    for released in [false, true] {
        let peer = render(Target::Silent, released);
        let sounding = render(Target::Sounding, released);
        let panicked = render(Target::Panicked, released);

        assert!(rms(&peer.0[AFTER]) > 0.0, "the peer must remain audible");
        assert_ne!(
            sounding.0[AFTER], peer.0[AFTER],
            "the target must still sound without Panic"
        );
        let panicked_stereo = (&panicked.0[AFTER.clone()], &panicked.1[AFTER.clone()]);
        let peer_stereo = (&peer.0[AFTER.clone()], &peer.1[AFTER.clone()]);
        assert_eq!(
            panicked_stereo, peer_stereo,
            "Panic must silence only the target (released={released})"
        );
    }
}

/// Sostenuto on its own captures the key that is sounding, and it is CC66
/// that carries it.
///
/// The reference engages exactly one pedal before the note-off, so the
/// equality names which pedal the body reached for. The inequality against
/// the una corda reference is the discriminating half: swapping the CC66
/// and CC67 arms in `GrandBouleBody::control_change` makes the hosted
/// render the other reference and fails the equality here.
#[test]
fn a_grand_boule_sostenuto_pedal_alone_captures_the_held_key() {
    let (hosted, own, other) = render_one_grand_boule_pedal(CC_SOSTENUTO);

    assert!(
        rms(&own.0[SINGLE_PEDAL_TAIL..]) > 0.0,
        "the sostenuto reference captured nothing, so its tail proves nothing"
    );
    assert_ne!(
        own.0[SINGLE_PEDAL_TAIL..],
        other.0[SINGLE_PEDAL_TAIL..],
        "a captured key renders exactly what the soft pedal renders, so the equality below \
         cannot tell one pedal from the other"
    );
    assert_eq!(
        hosted.0, own.0,
        "the hosted left channel is not the signal a sostenuto capture renders"
    );
    assert_eq!(
        hosted.1, own.1,
        "the hosted right channel is not the signal a sostenuto capture renders"
    );
}

/// Una corda on its own softens the instrument, and it is CC67 that carries
/// it.
///
/// The sibling of the sostenuto spec above, with the two references the
/// other way round. The soft pedal's coupling ratio is read on every block
/// rather than at the hammer, so engaging it mid-note moves the signal and
/// the equality below can tell a delivered CC67 from a dropped one.
#[test]
fn a_grand_boule_una_corda_pedal_alone_softens_the_hammers() {
    let (hosted, own, other) = render_one_grand_boule_pedal(CC_UNA_CORDA);

    assert_ne!(
        own.0[SINGLE_PEDAL_TAIL..],
        other.0[SINGLE_PEDAL_TAIL..],
        "the soft pedal renders exactly what a sostenuto capture renders, so the equality \
         below cannot tell one pedal from the other"
    );
    assert_eq!(
        hosted.0, own.0,
        "the hosted left channel is not the signal an engaged soft pedal renders"
    );
    assert_eq!(
        hosted.1, own.1,
        "the hosted right channel is not the signal an engaged soft pedal renders"
    );
}
