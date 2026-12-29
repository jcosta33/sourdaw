//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::note_store::TimedMidiNote;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::grand_boule::constants::GRAND_BOULE_RUN_FRAMES;
use crate::scheduler::tests::support::*;
use crate::transport_map::LoopRegion;
// @generated-imports-end

use super::*;

fn scheduled_cc(at_frame: u64, channel: i16, controller: u8, value: u8) -> TimedMidiNote {
    TimedMidiNote {
        at_frame,
        event: MidiNoteEvent::channel_message(
            channel,
            MidiChannelMessage::ControlChange { controller, value },
        ),
    }
}

fn scheduled_note(at_frame: u64, note: u8, is_note_on: bool) -> TimedMidiNote {
    TimedMidiNote {
        at_frame,
        event: MidiNoteEvent {
            note,
            is_note_on,
            ..note_on(note)
        },
    }
}

fn window_rms(samples: &[f32]) -> f32 {
    let power: f32 = samples.iter().map(|s| s * s).sum();
    (power / samples.len() as f32).sqrt()
}

#[test]
fn a_grand_boule_honours_scheduled_cc64_sustain_at_exact_offset() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 24;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;
    const PEDAL_DOWN_FRAME: u64 = 100;
    const RELEASE_FRAME: u64 = 512;
    const PEDAL_UP_FRAME: u64 = 3072;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([
            scheduled_note(0, NOTE, true),
            scheduled_cc(PEDAL_DOWN_FRAME, 9, CC_SUSTAIN, 127),
            scheduled_note(RELEASE_FRAME, NOTE, false),
            scheduled_cc(PEDAL_UP_FRAME, 9, CC_SUSTAIN, 0),
        ]),
    });
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let sustained_ref = render_grand_boule_reference(RUNS, move |run, instance| {
        let run_start = (run * GRAND_BOULE_RUN_FRAMES) as u64;
        let run_end = run_start + GRAND_BOULE_RUN_FRAMES as u64;
        if run_start == 0 {
            assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
        }
        if PEDAL_DOWN_FRAME >= run_start && PEDAL_DOWN_FRAME < run_end {
            assert!(instance.push_sustain(
                127.0 / CONTROLLER_FULL_SCALE,
                (PEDAL_DOWN_FRAME - run_start) as u32
            ));
        }
        if RELEASE_FRAME >= run_start && RELEASE_FRAME < run_end {
            assert!(instance.push_note_off_on_channel(
                NOTE,
                0,
                (RELEASE_FRAME - run_start) as u32
            ));
        }
        if PEDAL_UP_FRAME >= run_start && PEDAL_UP_FRAME < run_end {
            assert!(instance.push_sustain(0.0, (PEDAL_UP_FRAME - run_start) as u32));
        }
    });
    let unsustained_ref = render_grand_boule_reference(RUNS, move |run, instance| {
        let run_start = (run * GRAND_BOULE_RUN_FRAMES) as u64;
        let run_end = run_start + GRAND_BOULE_RUN_FRAMES as u64;
        if run_start == 0 {
            assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
        }
        if RELEASE_FRAME >= run_start && RELEASE_FRAME < run_end {
            assert!(instance.push_note_off_on_channel(
                NOTE,
                0,
                (RELEASE_FRAME - run_start) as u32
            ));
        }
    });

    // Sustained energy between note-off and pedal-up clearly exceeds unsustained decay.
    let held_rms = window_rms(&hosted_left[2048..3072]);
    let dry_rms = window_rms(&unsustained_ref.0[2048..3072]);
    let after_lift_rms = window_rms(&hosted_left[5120..6144]);
    assert!(
        held_rms > dry_rms * 3.0,
        "scheduled CC64 must sustain note past note-off (held={held_rms}, dry={dry_rms})"
    );
    assert!(
        after_lift_rms < held_rms * 0.5,
        "scheduled CC64=0 must let the note decay (after={after_lift_rms}, held={held_rms})"
    );
    assert_eq!(hosted_left, sustained_ref.0);
    assert_eq!(hosted_right, sustained_ref.1);
}

#[test]
fn a_grand_boule_honours_scheduled_cc66_cc67_and_cc121() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 16;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS: usize = RENDERED / GRAND_BOULE_RUN_FRAMES;
    const NOTE: u8 = 60;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([
            scheduled_note(0, NOTE, true),
            scheduled_cc(256, 9, CC_SOSTENUTO, 127),
            scheduled_note(512, NOTE, false),
            scheduled_cc(768, 9, CC_UNA_CORDA, 127),
            scheduled_cc(2048, 9, CC_PANIC_RESET_CONTROLLERS, 0),
        ]),
    });
    let (hosted_left, hosted_right) = render_master(&mut harness, CALLBACK, CALLBACKS);

    let expected = render_grand_boule_reference(RUNS, move |run, instance| {
        let start = (run * GRAND_BOULE_RUN_FRAMES) as u64;
        if start == 0 {
            assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
        }
        if start == 256 {
            assert!(instance.push_sostenuto(true, 0));
        }
        if start == 512 {
            assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
        }
        if start == 768 {
            assert!(instance.push_una_corda(true, 0));
        }
        if start == 2048 {
            assert!(instance.push_sustain(0.0, 0));
            assert!(instance.push_sostenuto(false, 0));
            assert!(instance.push_una_corda(false, 0));
        }
    });
    let no_reset = render_grand_boule_reference(RUNS, move |run, instance| {
        let start = (run * GRAND_BOULE_RUN_FRAMES) as u64;
        if start == 0 {
            assert!(instance.push_note_on(NOTE, grand_boule_velocity(), 0, 0));
        }
        if start == 256 {
            assert!(instance.push_sostenuto(true, 0));
        }
        if start == 512 {
            assert!(instance.push_note_off_on_channel(NOTE, 0, 0));
        }
        if start == 768 {
            assert!(instance.push_una_corda(true, 0));
        }
    });

    assert_ne!(
        expected.0[2560..],
        no_reset.0[2560..],
        "reference must discriminate CC121 reset"
    );
    assert_eq!(hosted_left, expected.0);
    assert_eq!(hosted_right, expected.1);
}

#[test]
fn a_grand_boule_stop_and_loop_wrap_lift_stored_cc64_but_spare_live_send_midi_control() {
    const CALLBACK: usize = 256;
    const NOTE: u8 = 60;

    // 1. Stop lifts stored CC64: a subsequent note-on/note-off after resume decays unsustained.
    let mut stop_harness = Harness::new(32);
    track_with_grand_boule(&mut stop_harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    stop_harness.playing();
    stop_harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([
            scheduled_cc(0, 0, CC_SUSTAIN, 127),
            scheduled_note(0, NOTE, true),
        ]),
    });
    let _ = render_master(&mut stop_harness, CALLBACK, 4);
    stop_harness.send(stop_transport());
    let _ = render_master(&mut stop_harness, CALLBACK, 2);
    stop_harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        from_frame: 0,
        to_frame: u64::MAX,
    });
    stop_harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut stop_harness, CALLBACK, 2);
    stop_harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (after_stop_left, _) = render_master(&mut stop_harness, CALLBACK, 12);

    // 2. Live SendMidiControl CC64 on the same channel is spared across stop when stored CC64 also pressed.
    let mut live_harness = Harness::new(32);
    track_with_grand_boule(&mut live_harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    live_harness.playing();
    live_harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([scheduled_cc(0, 0, CC_SUSTAIN, 127)]),
    });
    live_harness.send(GraphCommand::SendMidiControl(
        GRAND_BOULE_ID,
        MidiControlEvent {
            controller: CC_SUSTAIN,
            value: 127,
            channel: 0,
        },
    ));
    live_harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut live_harness, CALLBACK, 4);
    live_harness.send(stop_transport());
    let _ = render_master(&mut live_harness, CALLBACK, 2);
    live_harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut live_harness, CALLBACK, 2);
    live_harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (spared_left, _) = render_master(&mut live_harness, CALLBACK, 12);

    let after_stop_rms = window_rms(&after_stop_left[2048..3072]);
    let spared_rms = window_rms(&spared_left[2048..3072]);
    assert!(
        spared_rms > after_stop_rms * 4.0,
        "stop must lift stored CC64 while sparing live SendMidiControl CC64 (spared={spared_rms}, after_stop={after_stop_rms})"
    );

    // 3. Loop wrap lifts stored CC64.
    let mut wrap_harness = Harness::new(32);
    track_with_grand_boule(&mut wrap_harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    wrap_harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: 1024,
    }));
    wrap_harness.playing();
    wrap_harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([scheduled_cc(256, 0, CC_SUSTAIN, 127)]),
    });
    let _ = render_master(&mut wrap_harness, CALLBACK, 4);
    // Clear so pass 2 does not re-press CC64; the wrap owed lift must have lifted it.
    wrap_harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        from_frame: 0,
        to_frame: u64::MAX,
    });
    wrap_harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut wrap_harness, CALLBACK, 2);
    wrap_harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (after_wrap_left, _) = render_master(&mut wrap_harness, CALLBACK, 12);
    let after_wrap_rms = window_rms(&after_wrap_left[2048..3072]);
    assert!(
        spared_rms > after_wrap_rms * 4.0,
        "loop wrap must lift stored CC64 (spared={spared_rms}, after_wrap={after_wrap_rms})"
    );
}

#[test]
fn a_grand_boule_channel_agnostic_live_control_spares_stored_cc64_on_ch9_across_stop_and_wrap()
{
    const CALLBACK: usize = 256;
    const NOTE: u8 = 60;

    // Control: stored CC64 on ch 9 lifted by stop.
    let mut dry_harness = Harness::new(32);
    track_with_grand_boule(&mut dry_harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    dry_harness.playing();
    dry_harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([scheduled_cc(0, 9, CC_SUSTAIN, 127)]),
    });
    let _ = render_master(&mut dry_harness, CALLBACK, 4);
    dry_harness.send(stop_transport());
    let _ = render_master(&mut dry_harness, CALLBACK, 2);
    dry_harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        from_frame: 0,
        to_frame: u64::MAX,
    });
    dry_harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut dry_harness, CALLBACK, 2);
    dry_harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (dry_left, _) = render_master(&mut dry_harness, CALLBACK, 12);
    let dry_rms = window_rms(&dry_left[2048..3072]);

    // Subject: stored CC64 on ch 9 + live SendMidiControl CC64 on ch 0.
    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: 1024,
    }));
    harness.playing();
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([scheduled_cc(0, 9, CC_SUSTAIN, 127)]),
    });
    harness.send(GraphCommand::SendMidiControl(
        GRAND_BOULE_ID,
        MidiControlEvent {
            controller: CC_SUSTAIN,
            value: 127,
            channel: 0,
        },
    ));
    // Cross a loop wrap first.
    let _ = render_master(&mut harness, CALLBACK, 5);
    harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        from_frame: 0,
        to_frame: u64::MAX,
    });
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut harness, CALLBACK, 2);
    harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (after_wrap_left, _) = render_master(&mut harness, CALLBACK, 12);
    let after_wrap_rms = window_rms(&after_wrap_left[2048..3072]);
    assert!(
        after_wrap_rms > dry_rms * 4.0,
        "live ch0 SendMidiControl must spare stored ch9 CC64 across loop wrap (held={after_wrap_rms}, dry={dry_rms})"
    );

    // Now cross a transport stop with stored ch9 CC64 re-engaged.
    harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: GRAND_BOULE_ID,
        notes: Box::new([scheduled_cc(0, 9, CC_SUSTAIN, 127)]),
    });
    let _ = render_master(&mut harness, CALLBACK, 4);
    harness.send(stop_transport());
    let _ = render_master(&mut harness, CALLBACK, 2);
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut harness, CALLBACK, 2);
    harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (after_stop_left, _) = render_master(&mut harness, CALLBACK, 12);
    let after_stop_rms = window_rms(&after_stop_left[2048..3072]);
    assert!(
        after_stop_rms > dry_rms * 4.0,
        "live ch0 SendMidiControl must spare stored ch9 CC64 across stop (held={after_stop_rms}, dry={dry_rms})"
    );
}

#[test]
fn a_live_send_midi_control_supersedes_a_stale_queued_pedal_lift() {
    const CALLBACK: usize = 256;
    const NOTE: u8 = 60;

    let mut harness = Harness::new(32);
    track_with_grand_boule(&mut harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    harness.playing();
    // Prime a stale queued pedal lift on ch 9 directly in pending_midi.
    let slot = harness
        .scheduler
        .effect_index
        .lookup(GRAND_BOULE_ID)
        .expect("grand boule registered");
    let stale_lift = MidiNoteEvent::channel_message(
        9,
        MidiChannelMessage::ControlChange {
            controller: CC_SUSTAIN,
            value: 0,
        },
    );
    assert!(harness.scheduler.effects[slot]
        .pending_midi
        .try_push(stale_lift));
    harness.scheduler.effects[slot].spared_midi_prefix = 1;

    // Send immediate live press on ch 0 in the same drain.
    harness.send(GraphCommand::SendMidiControl(
        GRAND_BOULE_ID,
        MidiControlEvent {
            controller: CC_SUSTAIN,
            value: 127,
            channel: 0,
        },
    ));
    harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    harness.scheduler.update_graph();

    assert!(
        harness.scheduler.effects[slot]
            .pending_midi
            .as_slice()
            .iter()
            .all(|ev| ev.message
                != MidiChannelMessage::ControlChange {
                    controller: CC_SUSTAIN,
                    value: 0,
                }),
        "stale queued CC64=0 on ch9 must be stripped by live CC64=127 on ch0"
    );
    assert_eq!(
        harness.scheduler.effects[slot].pending_midi.len(),
        1,
        "only the live note-on should remain in pending_midi after stripping the stale lift"
    );
    assert!(harness.scheduler.effects[slot].pending_midi.as_slice()[0].is_note());
    assert_eq!(harness.scheduler.effects[slot].spared_midi_prefix, 1);

    let mut left = [0.0f32; CALLBACK];
    let mut right = [0.0f32; CALLBACK];
    for _ in 0..2 {
        harness
            .scheduler
            .process_block(&mut left, &mut right, CALLBACK);
    }
    harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (held_left, _) = render_master(&mut harness, CALLBACK, 12);

    let mut dry_harness = Harness::new(32);
    track_with_grand_boule(&mut dry_harness, GRAND_BOULE_TRACK, GRAND_BOULE_ID);
    dry_harness.playing();
    dry_harness.send(GraphCommand::SendMidiNote(GRAND_BOULE_ID, note_on(NOTE)));
    let _ = render_master(&mut dry_harness, CALLBACK, 2);
    dry_harness.send(GraphCommand::SendMidiNote(
        GRAND_BOULE_ID,
        grand_boule_release(NOTE),
    ));
    let (dry_left, _) = render_master(&mut dry_harness, CALLBACK, 12);

    let held_rms = window_rms(&held_left[2048..3072]);
    let dry_rms = window_rms(&dry_left[2048..3072]);
    assert!(
        held_rms > dry_rms * 4.0,
        "live SendMidiControl CC64=127 must survive stale queued lift (held={held_rms}, dry={dry_rms})"
    );
}
