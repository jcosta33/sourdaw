//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

/// A stop of a piano held by sostenuto alone leaves silence behind it, not
/// a felt thud per key.
///
/// The state that exposes it: sostenuto engaged with the damper up. The
/// stop kills the voices the capture was holding, and a release paid into
/// that killed body afterwards finds no voice to release and no capture
/// standing — so the instrument reads it as felt landing back on the
/// string and fires its damper-lift noise, once per key, into the silence
/// the stop just made. With the damper down instead the same releases are
/// swallowed as sustained, which is why only the sostenuto-only state says
/// anything here.
///
/// The key is still down at the stop, deliberately: the sounding bits are
/// what a release is owed against, and a key already let go leaves none —
/// so a programme that released it first would render the same silence
/// whether the engine forgot the keys or paid them.
///
/// The second render is the discriminating half, and it asks about the
/// foot rather than the thud. Sostenuto captures on its rising edge alone,
/// so pressing it again after the stop is the only read of whether it was
/// already down: with the foot where the player left it that press is no
/// edge at all and the second key damps when it is let go, while the same
/// press onto a pedal something lifted captures the key and leaves it
/// ringing. The two renders differ in nothing but a sostenuto lift sent
/// right behind the stop, so an engine that lifted the pedal itself
/// renders them alike and fails the comparison.
#[test]
fn a_transport_stop_of_a_sostenuto_held_grand_boule_leaves_no_damper_thud() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 96;
    const NOTE: u8 = 60;
    /// Where sostenuto goes down, capturing the key the player is holding.
    const PEDAL_CALLBACK: usize = 1;
    /// Where the stop arrives, well after the capture took the note.
    const EDGE_CALLBACK: usize = 8;
    /// A second key struck past the stop, to read the pedal it left.
    const SECOND_NOTE_CALLBACK: usize = 12;
    /// Sostenuto pressed again, behind that key so a rising edge would
    /// capture it.
    const REPRESS_CALLBACK: usize = 14;
    const SECOND_RELEASE_CALLBACK: usize = 16;
    /// The note ringing under the capture, past the attack and before the
    /// stop.
    const BEFORE: std::ops::Range<usize> =
        (PEDAL_CALLBACK + 2) * CALLBACK..EDGE_CALLBACK * CALLBACK;
    /// What the stop left, from the block after it until the second key is
    /// struck.
    const AFTER: std::ops::Range<usize> =
        (EDGE_CALLBACK + 1) * CALLBACK..SECOND_NOTE_CALLBACK * CALLBACK;
    /// What the second key left long after it was let go. Late enough
    /// that a damped string has decayed to nothing while a string the
    /// pedal is still holding up has barely begun: read at the release the
    /// two are within a factor of two of each other, which decides
    /// nothing.
    const SECOND_TAIL_CALLBACK: usize = 64;
    const SECOND_AFTER: std::ops::Range<usize> =
        SECOND_TAIL_CALLBACK * CALLBACK..CALLBACKS * CALLBACK;
    /// How far below a lifted pedal's ringing tail the damped one has to
    /// sit.
    const DECISIVE: f32 = 20.0;
    /// The loudest sample the stopped window may carry.
    ///
    /// A stop that forgets its killed keys renders exact zeros there, so
    /// this is a token above silence rather than a tuned figure. The thud
    /// a paid release prints instead peaks at `1.3e-6` in this window,
    /// which is an order of magnitude above the bound — quiet in absolute
    /// terms, and a noise the instrument had no reason to make.
    const SILENT: f32 = 1.0e-7;

    let render = |lifts_pedal: bool| {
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
                }
                EDGE_CALLBACK => {
                    harness.send(stop_transport());
                    if lifts_pedal {
                        // Behind the stop, so both renders reach the stop
                        // in the same state and differ only in where the
                        // pedal stands after it.
                        harness.send(pedal(CC_SOSTENUTO, 0));
                    }
                }
                SECOND_NOTE_CALLBACK => {
                    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
                }
                REPRESS_CALLBACK => {
                    harness.send(pedal(CC_SOSTENUTO, 127));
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

    let (kept_left, kept_right) = render(false);
    let (lifted_left, _lifted_right) = render(true);

    assert!(
        peak(&kept_left[BEFORE]) > 0.0,
        "the capture was holding nothing before the stop, so the window behind it proves \
         nothing"
    );
    assert!(
        peak(&kept_left[AFTER]) < SILENT,
        "the stop left a loudest sample of {} in the window behind it, so a release was paid \
         into the killed body and the instrument answered it with its damper-lift noise",
        peak(&kept_left[AFTER])
    );
    assert!(
        peak(&kept_right[AFTER]) < SILENT,
        "the stop left a loudest sample of {} in the right channel behind it",
        peak(&kept_right[AFTER])
    );
    assert!(
        peak(&lifted_left[SECOND_AFTER]) > 0.0,
        "the second key left nothing ringing even under a pedal this render lifted, so the \
         comparison below says nothing about the foot"
    );
    assert!(
        peak(&kept_left[SECOND_AFTER]) * DECISIVE < peak(&lifted_left[SECOND_AFTER]),
        "the second key let go left {} where the same key left {} in the render whose \
         sostenuto was lifted behind the stop, so the stop moved the player's foot",
        peak(&kept_left[SECOND_AFTER]),
        peak(&lifted_left[SECOND_AFTER])
    );
}

/// A stop with no pedal down releases the key softly rather than killing
/// it.
///
/// The other half of the rule above, and the reason the kill is conditional
/// rather than unconditional: with nothing holding the strings the queued
/// note-off damps them the way the player's own hand does, which is a
/// different and better sound than a hard stop. The key is still down at
/// the stop, so the release the stop queues is the one that lands.
///
/// The discriminating half is the reference that kills at the stop:
/// silencing every body regardless of its pedals renders that one instead.
#[test]
fn a_transport_stop_soft_releases_an_unpedalled_grand_boule() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 16;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const RUNS_PER_CALLBACK: usize = CALLBACK / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    /// Where the transport parks, with the key still held.
    const STOP_CALLBACK: usize = 4;
    const STOP_RUN: usize = STOP_CALLBACK * RUNS_PER_CALLBACK;
    /// Everything the stop left behind it.
    const AFTER: std::ops::Range<usize> = STOP_CALLBACK * CALLBACK..CALLBACKS * CALLBACK;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let (hosted_left, hosted_right) = render_master_at_callback_heads(
        &mut harness,
        CALLBACK,
        CALLBACKS,
        |callback, harness| {
            if callback == STOP_CALLBACK {
                harness.send(stop_transport());
            }
        },
    );

    let reference = |kills: bool| {
        render_grand_boule_reference(RUNS, move |run, instance| {
            if run == 0 {
                assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
            }
            if run == STOP_RUN {
                if kills {
                    instance.all_notes_off();
                } else {
                    assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
                }
            }
        })
    };
    let (released_left, released_right) = reference(false);
    let (killed_left, _killed_right) = reference(true);

    assert!(
        rms(&killed_left[AFTER]) < rms(&released_left[AFTER]),
        "a kill and a soft release leave the same tail ({} against {}), so the equality \
         below cannot tell one from the other",
        rms(&killed_left[AFTER]),
        rms(&released_left[AFTER])
    );
    assert_eq!(
        hosted_left, released_left,
        "the hosted left channel is not the signal a soft release at the stop renders"
    );
    assert_eq!(
        hosted_right, released_right,
        "the hosted right channel is not the signal a soft release at the stop renders"
    );
}

/// A bypassed Grand Boule still takes a controller, so the pedal it stands
/// on is current the moment the device is placed back in the signal.
///
/// A controller is a state write on the body rather than a queued event:
/// the body holds it with no process call, exactly as a `Builtin` parameter
/// stamp does, and the value therefore has to be right when the device is
/// un-bypassed. The discard law queued MIDI follows cannot reach it — a
/// write dropped at the door is a pedal left pressed on a body the player
/// has since let go of, with no message anywhere that could lift it.
///
/// Two hosted renders of one programme, differing only in whether the
/// damper lift is sent during the bypassed callback. Un-bypassing pays the
/// release the device banked while nothing handed it a block, so the key
/// goes up at the head of the block it comes back on: with the lift taken
/// it damps, and without it the string rings on under a damper nothing
/// moved. The oracle is that pair rather than a reference render, because a
/// bypassed body is handed no block at all — an instance driven straight
/// through the gap is in a different state on the far side of it.
///
/// Restoring the `receives_no_block` gate to the `SendMidiControl` arm
/// makes the two renders identical and fails the comparison below.
#[test]
fn a_bypassed_grand_boule_takes_a_controller_it_reads_on_resume() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 24;
    const NOTE: u8 = 60;
    /// Where the damper goes down, with the key already sounding.
    const PEDAL_CALLBACK: usize = 1;
    /// Where the device leaves the signal, well after the damper took it.
    const BYPASS_CALLBACK: usize = 8;
    /// Where it comes back, which is where the banked release is paid.
    const RESUME_CALLBACK: usize = 12;
    /// What that release left, past its own transient.
    const AFTER: std::ops::Range<usize> =
        (RESUME_CALLBACK + 2) * CALLBACK..CALLBACKS * CALLBACK;

    let render = |lift_while_bypassed: bool| {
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
                }
                BYPASS_CALLBACK => {
                    // The bypass first, so the lift behind it is written
                    // into a body the drain already reads as receiving no
                    // block.
                    harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, true));
                    if lift_while_bypassed {
                        harness.send(pedal(CC_SUSTAIN, 0));
                    }
                }
                RESUME_CALLBACK => {
                    harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, false));
                }
                _ => {}
            },
        )
    };

    let (lifted_left, _lifted_right) = render(true);
    let (held_left, _held_right) = render(false);

    assert!(
        rms(&held_left[AFTER]) > 0.0,
        "the key paid on resume left nothing ringing even with the damper still down, so the \
         comparison below says nothing about the write"
    );
    assert!(
        rms(&lifted_left[AFTER]) < rms(&held_left[AFTER]),
        "a damper lifted while the device was bypassed left the same tail as one never \
         lifted ({} against {}), so the controller was dropped at the door",
        rms(&lifted_left[AFTER]),
        rms(&held_left[AFTER])
    );
}

/// A damper pressed after a stop, while nothing is handing the body a
/// block, does not hold the notes that stop was owed.
///
/// The hole a kill decided at the edge leaves open. A pedal is a state
/// write and reaches a bypassed body, while the release the stop owes is
/// paid at the first block that body is handed — so the foot can land
/// between the two. Bypass a sounding body, park the transport, press the
/// damper, put the device back: the edge saw no pedal and owed note-offs,
/// and by the time they are spent the damper is at full travel, where
/// `GrandBouleEngine::note_off` routes them to `release_key` and the
/// strings ring on under a stopped transport.
///
/// So the pedal is read where the release is paid. The window behind the
/// resume is what says so: it is silence when the payment re-asks, and it
/// carries the whole ringing chord when it does not.
///
/// The second render asks the other half — that the re-ask silenced the
/// voices without moving the foot. The damper lift is sent behind the
/// resume, so both renders reach the payment standing on the same pedal
/// and differ only in where it stands after it: a key struck and let go
/// past the resume rings under the damper the payment left down, and damps
/// in the render that lifted it.
#[test]
fn a_damper_pressed_between_a_stop_and_its_payment_does_not_hold_the_grand_boule_notes() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 96;
    const NOTE: u8 = 60;
    /// Where the device leaves the signal, with the key still down.
    const BYPASS_CALLBACK: usize = 4;
    /// Where the transport parks, on a device nothing hands a block to.
    const STOP_CALLBACK: usize = 5;
    /// Where the player's foot lands, behind the stop and still on a
    /// bypassed body.
    const PEDAL_CALLBACK: usize = 6;
    /// Where the device comes back, which is where the stop's record is
    /// spent.
    const RESUME_CALLBACK: usize = 8;
    /// A second key struck past the resume, to read the pedal it left.
    const SECOND_NOTE_CALLBACK: usize = 12;
    const SECOND_RELEASE_CALLBACK: usize = 16;
    /// The note sounding before the device left the signal, past its
    /// attack.
    const BEFORE: std::ops::Range<usize> = CALLBACK..BYPASS_CALLBACK * CALLBACK;
    /// What the resume left, past its own transient and before the second
    /// key is struck.
    const AFTER: std::ops::Range<usize> =
        (RESUME_CALLBACK + 2) * CALLBACK..SECOND_NOTE_CALLBACK * CALLBACK;
    /// What the second key left long after it was let go, read the way
    /// `a_transport_stop_of_a_sostenuto_held_grand_boule_leaves_no_damper_thud`
    /// reads its own: late enough that a damped string has decayed to
    /// nothing while one the damper is still holding has barely begun.
    const SECOND_TAIL_CALLBACK: usize = 64;
    const SECOND_AFTER: std::ops::Range<usize> =
        SECOND_TAIL_CALLBACK * CALLBACK..CALLBACKS * CALLBACK;
    /// How far below a lifted damper's ringing tail the damped one has to
    /// sit.
    const DECISIVE: f32 = 20.0;
    /// The loudest sample the resumed window may carry.
    ///
    /// A payment that re-asks kills the voices, so the window is exact
    /// zeros and this is a token above silence rather than a tuned figure.
    /// The note a payment made under the damper leaves ringing there peaks
    /// at `0.269` — six orders of magnitude above this bound.
    const SILENT: f32 = 1.0e-7;

    let render = |lifts_damper: bool| {
        let mut harness = Harness::new(32);
        track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
        harness.playing();
        harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
        render_master_at_callback_heads(
            &mut harness,
            CALLBACK,
            CALLBACKS,
            move |callback, harness| match callback {
                BYPASS_CALLBACK => {
                    harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, true));
                }
                STOP_CALLBACK => {
                    harness.send(stop_transport());
                }
                PEDAL_CALLBACK => {
                    harness.send(pedal(CC_SUSTAIN, 127));
                }
                RESUME_CALLBACK => {
                    harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, false));
                    if lifts_damper {
                        // Behind the resume, which is its own drain, so
                        // both renders reach the payment with the damper
                        // down and differ only in where it stands after.
                        harness.send(pedal(CC_SUSTAIN, 0));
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

    let (kept_left, kept_right) = render(false);
    let (lifted_left, _lifted_right) = render(true);

    assert!(
        peak(&kept_left[BEFORE]) > 0.0,
        "the instrument sounded nothing before the bypass, so the window behind the resume \
         proves nothing"
    );
    assert!(
        peak(&kept_left[AFTER]) < SILENT,
        "the resume left a loudest sample of {} in the window behind it, so the note-offs \
         the stop owed were paid into a damper the player pressed after it and the strings \
         rang on under a stopped transport",
        peak(&kept_left[AFTER])
    );
    assert!(
        peak(&kept_right[AFTER]) < SILENT,
        "the resume left a loudest sample of {} in the right channel behind it",
        peak(&kept_right[AFTER])
    );
    assert!(
        peak(&kept_left[SECOND_AFTER]) > 0.0,
        "the second key left nothing ringing under the damper the payment was supposed to \
         leave down, so the comparison below says nothing about the foot"
    );
    assert!(
        peak(&lifted_left[SECOND_AFTER]) * DECISIVE < peak(&kept_left[SECOND_AFTER]),
        "the second key let go left {} where the same key left {} in the render whose damper \
         was lifted behind the resume, so the payment moved the player's foot",
        peak(&lifted_left[SECOND_AFTER]),
        peak(&kept_left[SECOND_AFTER])
    );
}

/// An un-bypass with no transport edge behind it still pays its releases,
/// and a damper the player is standing on sustains them.
///
/// The other half of the rule above, and the reason the re-ask is
/// conditional. Nothing here took the player's hands off the keys: the
/// transport rolls throughout, and the device only left the signal and
/// came back. The releases it banked while nothing handed it a block are
/// paid on resume, and with the damper down the instrument routes them to
/// `release_key` — the strings ring on, which is what a real piano does
/// and what the player asked for with their foot.
///
/// Two renders of one programme, differing in nothing but whether the
/// damper was ever pressed. A payment that re-asked the kill regardless of
/// the trigger would silence the pedalled render instead, so the ringing
/// tail is the discriminating read; the unpedalled one is the oracle for
/// what a damped release leaves behind.
#[test]
fn an_un_bypassed_grand_boule_with_no_transport_edge_still_pays_its_releases_under_the_damper()
{
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 24;
    const NOTE: u8 = 60;
    /// Where the damper goes down, with the key already sounding.
    const PEDAL_CALLBACK: usize = 1;
    /// Where the device leaves the signal, with the key still down.
    const BYPASS_CALLBACK: usize = 8;
    /// Where it comes back, which is where the banked release is paid.
    const RESUME_CALLBACK: usize = 12;
    /// What that release left, past its own transient.
    const AFTER: std::ops::Range<usize> =
        (RESUME_CALLBACK + 2) * CALLBACK..CALLBACKS * CALLBACK;
    /// The loudest sample a silenced body would leave there, spelled the
    /// way the stop specs spell it.
    const SILENT: f32 = 1.0e-7;

    let render = |damper_down: bool| {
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
                    if damper_down {
                        harness.send(pedal(CC_SUSTAIN, 127));
                    }
                }
                BYPASS_CALLBACK => {
                    harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, true));
                }
                RESUME_CALLBACK => {
                    harness.send(GraphCommand::SetBypass(GRAND_BOULE_ID, false));
                }
                _ => {}
            },
        )
    };

    let (held_left, _held_right) = render(true);
    let (damped_left, _damped_right) = render(false);

    assert!(
        peak(&held_left[AFTER]) > SILENT,
        "the release paid on resume left a loudest sample of {} under a damper nothing \
         lifted, so the resume silenced a body no transport edge had touched",
        peak(&held_left[AFTER])
    );
    assert!(
        rms(&damped_left[AFTER]) < rms(&held_left[AFTER]),
        "the same release left the same tail with the damper up as with it down ({} against \
         {}), so the comparison says nothing about the release being paid",
        rms(&damped_left[AFTER]),
        rms(&held_left[AFTER])
    );
}
