//! Tests for the owned built-in body.

// @generated-imports-begin
use crate::midi::note_store::TimedMidiNote;
use crate::plugin_slot::MidiChannelMessage;
use crate::plugin_slot::MidiControlEvent;
use crate::plugin_slot::MidiNoteEvent;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::devices::instruments::levain::LEVAIN_RUN_FRAMES;
use crate::scheduler::devices::registry::PluginCore;
use crate::scheduler::midi_rules::CC_SUSTAIN_PEDAL;
use crate::scheduler::tests::support::*;
// @generated-imports-end

use super::*;

/// A controller the instance is handed reaches the instrument before the
/// block it arrived on renders.
///
/// Addressed at [`PluginCore`] rather than at the body, because the
/// instance-side match is where a controller is dispatched or dropped: a
/// Levain arm that fell back to the no-op every effect body takes would
/// leave the body's own handling unreachable and every gesture inaudible.
///
/// Expression closed to zero, so the claim is readable in the render: the
/// instrument carries that controller as a gain on what it sounds, and the
/// inequality against the render that took no controller is what refuses a
/// dropped message. A controller is a state write with no frame, so it
/// applies at the head of the block that drained it — which is the run the
/// reference hands it to the instrument on.
#[test]
fn a_levain_body_sounds_the_controller_gestures_it_is_handed() {
    let events = [levain_hit(LEVAIN_SPEC_NOTE, 0, 0)];
    let mut core = PluginCore::levain_with_patch(levain_instance(), &[]);
    core.control_change(MidiControlEvent {
        controller: LEVAIN_SPEC_EXPRESSION_CC,
        value: 0,
        channel: 0,
    });
    let PluginCore::Levain(mut body) = core else {
        unreachable!("levain_with_patch builds the levain variant");
    };
    let (body_left, body_right) = levain_render(&mut body, LEVAIN_PARITY_FRAMES, &events);

    let (closed_left, closed_right) =
        render_levain_reference(LEVAIN_PARITY_FRAMES, |run, instance| {
            if run == 0 {
                instance.handle_cc(LEVAIN_SPEC_EXPRESSION_CC, 0);
                instance.note_on_with_channel(LEVAIN_SPEC_NOTE, LEVAIN_SPEC_VELOCITY, 0);
            }
        });
    let (open_left, _) = render_levain_reference(LEVAIN_PARITY_FRAMES, |run, instance| {
        if run == 0 {
            instance.note_on_with_channel(LEVAIN_SPEC_NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
    });

    assert_eq!(
        body_left, closed_left,
        "the body's left channel is not what the instrument renders after the same controller"
    );
    assert_eq!(
        body_right, closed_right,
        "the body's right channel is not what the instrument renders after the same controller"
    );
    assert_ne!(
        closed_left, open_left,
        "closing expression changed nothing in the render, so the equalities above would hold \
         for a body that took the controller and dropped it"
    );
}

/// A transport stop silences the voices a pedalled Levain is holding, and
/// leaves its pedal exactly where the player's foot left it.
///
/// The programme puts the instrument in the one state a note-off cannot
/// discharge: the sustain pedal goes down, the key is struck, and the key
/// is let go while the pedal is still down — which the instrument defers
/// rather than releasing (`LevainEngine::note_off`). So the note-offs a
/// stop pays reach that deferred queue rather than a voice, and what the
/// edge has to do is kill the voices without moving the foot.
///
/// Every door is the engine's own. The instrument is hosted on a track
/// ([`track_with_levain`]), the pedal arrives as
/// [`GraphCommand::SendMidiControl`], the key and its release as
/// [`GraphCommand::SendMidiNote`], and the edge is the transport parking
/// ([`stop_transport`]) — which owes the graph's live keys
/// ([`AudioScheduler::owe_all_releases`]) and then asks a pedalled slot's
/// instance for the kill where it would otherwise spend them
/// ([`AudioScheduler::pay_owed_releases`]). A Levain arm missing from
/// either match, and a stop that never reaches one, are both a body a stop
/// leaves ringing.
///
/// The kill lands at the payment, which runs at the end of the drain that
/// carried the stop — before the block that drain precedes, so at the head
/// of the edge callback. That is why the reference writes it at that
/// callback's own first run.
///
/// Three renders. The reference is the instrument driven directly, killed
/// at the edge's own run with its pedal never written, and it is what the
/// two equalities claim the hosted master renders — the whole of what the
/// edge does to a pedalled body. The control is the same hosted programme
/// with no stop at all: it rings on at full level right through the tail
/// window, which is what refuses a vacuous pass, because a pedalled body
/// nothing silenced renders no decay there to mistake for one.
///
/// What a kill leaves behind is a decaying tail rather than a zero: it
/// hands every voice to its zone's release envelope, which falls
/// exponentially (`AdsrEnvelope::tick`). So the tail window is read far
/// enough past the edge for that fall to be decisive, and still inside the
/// fixture's one-second sample, where the control render is sounding
/// rather than out of recording.
fn assert_a_transport_stop_silences_a_pedalled_levain_body(pedal_down: u8) {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 176;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const RUNS_PER_CALLBACK: usize = CALLBACK / LEVAIN_RUN_FRAMES;
    /// Where the key is let go, into a pedal that defers the release.
    const RELEASE_CALLBACK: usize = 2;
    const RELEASE_RUN: usize = RELEASE_CALLBACK * RUNS_PER_CALLBACK;
    /// Where the edge arrives, well after the pedal took the note.
    const EDGE_CALLBACK: usize = 8;
    const EDGE_RUN: usize = EDGE_CALLBACK * RUNS_PER_CALLBACK;
    /// The note ringing under the pedal, past its deferred release and
    /// before the edge.
    const BEFORE: std::ops::Range<usize> =
        (RELEASE_CALLBACK + 2) * CALLBACK..EDGE_CALLBACK * CALLBACK;
    /// Where the tail window opens: far enough past the edge for the
    /// release envelope to have fallen, and short of the 48 000 frames the
    /// fixture's sample holds.
    const TAIL_CALLBACK: usize = 160;
    /// What the edge left, read out to the end of the render.
    const AFTER: std::ops::Range<usize> = TAIL_CALLBACK * CALLBACK..CALLBACKS * CALLBACK;
    /// How far below the pedalled ring the stopped tail has to sit. The
    /// renders decide it: over this window the stop leaves about 0.009
    /// where the pedal holding the same note reads about 0.34, a ratio
    /// near 38, so this is a margin against voice detail moving rather
    /// than a tuned figure — and still far above the 1.0 a body no stop
    /// reached would land on.
    const DECISIVE: f32 = 10.0;

    /// The hosted programme, with the edge taken at [`EDGE_CALLBACK`] or
    /// not taken at all. A `fn` item captures nothing, so the byte under
    /// test crosses as a parameter.
    fn render(stops: bool, pedal_down: u8) -> (Vec<f32>, Vec<f32>) {
        let mut harness = Harness::new(32);
        track_with_levain(&mut harness, LEVAIN_TRACK, LEVAIN_ID);
        harness.playing();
        harness.send(levain_control(CC_SUSTAIN_PEDAL, pedal_down));
        harness.send(GraphCommand::SendMidiNote(
            LEVAIN_ID,
            levain_hit(LEVAIN_SPEC_NOTE, 0, 0),
        ));
        render_master_at_callback_heads(
            &mut harness,
            CALLBACK,
            CALLBACKS,
            |callback, harness| {
                if callback == RELEASE_CALLBACK {
                    harness.send(GraphCommand::SendMidiNote(
                        LEVAIN_ID,
                        levain_release(LEVAIN_SPEC_NOTE, 0, 0),
                    ));
                }
                if stops && callback == EDGE_CALLBACK {
                    harness.send(stop_transport());
                }
            },
        )
    }

    let (killed_left, killed_right) = render_levain_reference(RENDERED, |run, instance| {
        if run == 0 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, pedal_down);
            instance.note_on_with_channel(LEVAIN_SPEC_NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if run == RELEASE_RUN {
            instance.note_off_on_channel(LEVAIN_SPEC_NOTE, 0);
        }
        if run == EDGE_RUN {
            // The whole of what the edge does to a pedalled body: the
            // voices the pedal was holding are killed, and the pedal
            // itself is not written at all.
            instance.all_notes_off();
        }
    });
    let (hosted_left, hosted_right) = render(true, pedal_down);
    let (control_left, _control_right) = render(false, pedal_down);

    assert!(
        rms(&hosted_left[BEFORE]) > 0.0,
        "the pedal was holding nothing before the stop, so its tail proves nothing"
    );
    assert!(
        rms(&hosted_left[AFTER]) * DECISIVE < rms(&hosted_left[BEFORE]),
        "the stop left {} against the {} the pedal was holding, so the pedalled voices rang \
         on through the tail window",
        rms(&hosted_left[AFTER]),
        rms(&hosted_left[BEFORE])
    );
    assert!(
        rms(&hosted_left[AFTER]) * DECISIVE < rms(&control_left[AFTER]),
        "the same programme without the stop left {} where the stopped render left {}, so the \
         tail window decays whether or not anything silenced the body and the equalities \
         below say nothing",
        rms(&control_left[AFTER]),
        rms(&hosted_left[AFTER])
    );
    assert_eq!(
        hosted_left, killed_left,
        "the hosted left channel is not the signal a stop that kills and keeps the pedal \
         renders"
    );
    assert_eq!(
        hosted_right, killed_right,
        "the hosted right channel is not the signal a stop that kills and keeps the pedal \
         renders"
    );
}

#[test]
fn a_transport_stop_silences_a_pedalled_levain_body() {
    assert_a_transport_stop_silences_a_pedalled_levain_body(127);
}

/// The same stop against a pedal parked at a partial position: CC64=63 is
/// a held position under the nonzero-holds law the engine and this mirror
/// share, so the stop must still find the mirror up and kill the deferred
/// release. A `>= 64` mirror reads this pedal as up and leaves the body
/// ringing past the stop.
#[test]
fn a_transport_stop_silences_a_levain_body_pedalled_at_a_partial_position() {
    assert_a_transport_stop_silences_a_pedalled_levain_body(63);
}

/// A hosted Levain takes a pedal, a strike, a deferred release, the pedal
/// coming up and a stop without allocating.
///
/// A controller and a stop are both applied on the audio thread, inside the
/// command drain, so they are held to ADR 0020 exactly as a render is. The
/// pedal has two routes through the instrument — a press that makes every
/// later note-off defer, and a lift that fires the whole deferred queue
/// (`LevainEngine::handle_cc`) — and `silence_pedal_held_voices` has a
/// third that kills the voices and clears that queue, so all three are
/// driven here rather than one standing in for the others.
///
/// Every controller is followed by a render, because a pedal's cost is
/// mostly paid on the block after it: the deferred releases the lift fires
/// and the voices the kill retires are state the next `process` walks, and
/// a guard holding controllers alone would never enter those paths.
///
/// The bank is loaded outside the guard, where a sampler's samples, zone
/// map and mic mixer are legitimately allocated (ADR 0020); everything the
/// audio thread would do is inside it, first block included, because a
/// sampler that grew a buffer on its first tick would otherwise spend that
/// growth where nothing was watching.
///
/// The sounding reading is taken inside the guard and asserted outside it:
/// a failing `assert!` formats its message, and an allocation on the panic
/// path would abort the process instead of failing the test.
#[test]
fn a_levain_control_change_allocates_nothing() {
    const FRAMES: usize = 256;
    /// The pedal press, above [`MIDI_SWITCH_THRESHOLD`].
    const PEDAL_DOWN: u8 = 127;
    /// The pedal lift.
    const PEDAL_UP: u8 = 0;

    let strike = levain_hit(LEVAIN_SPEC_NOTE, 0, 0);
    let lift = levain_release(LEVAIN_SPEC_NOTE, 0, 0);
    let pedal = |value: u8| MidiControlEvent {
        controller: CC_SUSTAIN_PEDAL,
        value,
        channel: 0,
    };

    let mut left = vec![0.0_f32; FRAMES];
    let mut right = vec![0.0_f32; FRAMES];
    let mut body = levain_body(&[]);
    let mut sounded = false;

    assert_no_alloc::assert_no_alloc(|| {
        body.control_change(pedal(PEDAL_DOWN));
        body.process(&mut left, &mut right, FRAMES, std::slice::from_ref(&strike));
        sounded = left.iter().any(|sample| *sample != 0.0);
        // The release the pedal defers, and the block that renders behind
        // it with the voice still held.
        body.process(&mut left, &mut right, FRAMES, std::slice::from_ref(&lift));
        body.process(&mut left, &mut right, FRAMES, &[]);
        // The pedal coming up, which fires that deferred release.
        body.control_change(pedal(PEDAL_UP));
        body.process(&mut left, &mut right, FRAMES, &[]);
        // The stop's own route, on a body standing on the pedal with a
        // voice to kill: a body with the pedal up answers `false` and
        // reaches nothing.
        body.control_change(pedal(PEDAL_DOWN));
        body.process(&mut left, &mut right, FRAMES, std::slice::from_ref(&strike));
        body.silence_pedal_held_voices();
        body.process(&mut left, &mut right, FRAMES, &[]);
    });

    assert!(
        sounded,
        "the instrument never sounded, so the guard covered a silent path"
    );
}

#[test]
fn a_levain_honours_scheduled_cc64_and_expression_cc_via_schedule_and_chase() {
    const CALLBACK: usize = 256;
    const CALLBACKS: usize = 12;
    const RENDERED: usize = CALLBACK * CALLBACKS;
    const NOTE: u8 = LEVAIN_SPEC_NOTE;

    // 1. Scheduled CC64 sustain + CC11 expression via ScheduleMidiNotes.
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
                        controller: 11,
                        value: 64,
                    },
                ),
            },
            TimedMidiNote {
                at_frame: 0,
                event: levain_hit(NOTE, 0, 0),
            },
            TimedMidiNote {
                at_frame: 256,
                event: levain_release(NOTE, 0, 0),
            },
        ]),
    });
    let (hosted_left, hosted_right) =
        render_master(&mut scheduled_harness, CALLBACK, CALLBACKS);

    let expected = render_levain_reference(RENDERED, |run, instance| {
        if run == 0 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 127);
            instance.handle_cc(11, 64);
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if run == 256 / LEVAIN_RUN_FRAMES {
            instance.note_off_on_channel(NOTE, 0);
        }
    });
    let unsustained = render_levain_reference(RENDERED, |run, instance| {
        if run == 0 {
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if run == 256 / LEVAIN_RUN_FRAMES {
            instance.note_off_on_channel(NOTE, 0);
        }
    });

    assert_ne!(
        expected.0[1024..],
        unsustained.0[1024..],
        "reference must discriminate scheduled CC64/CC11"
    );
    assert_eq!(hosted_left, expected.0);
    assert_eq!(hosted_right, expected.1);

    // 2. ChaseMidi delivers CC64 sustain and stop lifts the stored pedal.
    let mut chase_harness = Harness::new(32);
    track_with_levain(&mut chase_harness, LEVAIN_TRACK, LEVAIN_ID);
    chase_harness.playing();
    chase_harness.send(GraphCommand::ChaseMidi(
        LEVAIN_ID,
        MidiNoteEvent::channel_message(
            0,
            MidiChannelMessage::ControlChange {
                controller: CC_SUSTAIN_PEDAL,
                value: 127,
            },
        ),
    ));
    chase_harness.send(GraphCommand::ChaseMidi(
        LEVAIN_ID,
        MidiNoteEvent::channel_message(
            0,
            MidiChannelMessage::ControlChange {
                controller: 11,
                value: 64,
            },
        ),
    ));
    chase_harness.send(GraphCommand::SendMidiNote(
        LEVAIN_ID,
        levain_hit(NOTE, 0, 0),
    ));
    chase_harness.send(GraphCommand::ScheduleMidiNotes {
        plugin_id: LEVAIN_ID,
        notes: Box::new([TimedMidiNote {
            at_frame: 256,
            event: levain_release(NOTE, 0, 0),
        }]),
    });
    let (chased_left, chased_right) = render_master(&mut chase_harness, CALLBACK, CALLBACKS);
    assert_eq!(chased_left, expected.0);
    assert_eq!(chased_right, expected.1);

    chase_harness.send(stop_transport());
    let _ = render_master(&mut chase_harness, CALLBACK, 2);
    chase_harness.send(GraphCommand::ClearMidiNotes {
        plugin_id: LEVAIN_ID,
        from_frame: 0,
        to_frame: u64::MAX,
    });
    // After stop lifted the chased CC64, a fresh note-on/note-off matches unsustained CC11=64
    // (with CC11 settled over the same prior elapsed frames) and differs from sustained CC64=127.
    chase_harness.send(GraphCommand::SendMidiNote(
        LEVAIN_ID,
        levain_hit(NOTE, 0, 0),
    ));
    let _ = render_master(&mut chase_harness, CALLBACK, 1);
    chase_harness.send(GraphCommand::SendMidiNote(
        LEVAIN_ID,
        levain_release(NOTE, 0, 0),
    ));
    let (after_stop_left, _) = render_master(&mut chase_harness, CALLBACK, CALLBACKS - 1);
    let stop_run = RENDERED / LEVAIN_RUN_FRAMES;
    let total_frames_before_retrigger = RENDERED + CALLBACK * 2;
    let retrigger_run = total_frames_before_retrigger / LEVAIN_RUN_FRAMES;
    let release_run = retrigger_run + CALLBACK / LEVAIN_RUN_FRAMES;
    let total_frames = total_frames_before_retrigger + RENDERED;
    let after_stop_expected = render_levain_reference(total_frames, |run, instance| {
        if run == 0 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 127);
            instance.handle_cc(11, 64);
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if run == 256 / LEVAIN_RUN_FRAMES {
            instance.note_off_on_channel(NOTE, 0);
        }
        if run == stop_run {
            instance.all_notes_off();
            instance.handle_cc(CC_SUSTAIN_PEDAL, 0);
        }
        if run == retrigger_run {
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if run == release_run {
            instance.note_off_on_channel(NOTE, 0);
        }
    });
    let still_sustained = render_levain_reference(total_frames, |run, instance| {
        if run == 0 {
            instance.handle_cc(CC_SUSTAIN_PEDAL, 127);
            instance.handle_cc(11, 64);
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if run == 256 / LEVAIN_RUN_FRAMES {
            instance.note_off_on_channel(NOTE, 0);
        }
        if run == stop_run {
            instance.all_notes_off();
        }
        if run == retrigger_run {
            instance.note_on_with_channel(NOTE, LEVAIN_SPEC_VELOCITY, 0);
        }
        if run == release_run {
            instance.note_off_on_channel(NOTE, 0);
        }
    });
    let after_stop_slice = &after_stop_expected.0[total_frames_before_retrigger + CALLBACK..];
    let still_sustained_slice = &still_sustained.0[total_frames_before_retrigger + CALLBACK..];
    assert_ne!(
        after_stop_slice, still_sustained_slice,
        "reference must discriminate a lifted CC64 from a still-held CC64"
    );
    assert_eq!(
        after_stop_left, after_stop_slice,
        "stop must lift chased/stored CC64 on Levain"
    );
}

#[test]
fn a_levain_scheduled_controller_allocates_nothing() {
    const FRAMES: usize = 256;
    let events = [
        MidiNoteEvent::channel_message(
            0,
            MidiChannelMessage::ControlChange {
                controller: CC_SUSTAIN_PEDAL,
                value: 127,
            },
        ),
        MidiNoteEvent::channel_message(
            0,
            MidiChannelMessage::ControlChange {
                controller: 11,
                value: 90,
            },
        ),
        levain_hit(LEVAIN_SPEC_NOTE, 0, 0),
        levain_release(LEVAIN_SPEC_NOTE, 0, 128),
    ];
    let mut left = vec![0.0_f32; FRAMES];
    let mut right = vec![0.0_f32; FRAMES];
    let mut body = levain_body(&[]);
    let mut sounded = false;

    assert_no_alloc::assert_no_alloc(|| {
        body.process(&mut left, &mut right, FRAMES, &events);
        sounded = left.iter().any(|sample| *sample != 0.0);
    });

    assert!(sounded, "guard must cover an audible Levain render");
}
