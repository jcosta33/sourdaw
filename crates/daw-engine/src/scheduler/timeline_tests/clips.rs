//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::tests::support::*;
use crate::timeline::AutomationEvent;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ClipPlayback;
use crate::timeline::RampShape;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

#[test]
fn a_clip_sounds_on_the_frame_it_starts_and_stops_on_the_frame_it_ends() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            9,
            vec![1.0; 8].into(),
            [].into(),
            placement(3, 0, 2),
            ClipPlayback::at_gain(1.0),
        ),
    ));

    // The clip names frames 3 and 4. A block-granular scheduler would put
    // it at the block boundary; the whole point of carrying the absolute
    // frame into the render is that it lands on the sample it names.
    let (left, right) = harness.render(8);
    assert_eq!(left, vec![0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0]);
    assert_eq!(right, left);
}

#[test]
fn a_clip_starting_mid_block_carries_across_the_block_boundary() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            9,
            vec![1.0; 8].into(),
            [].into(),
            placement(3, 0, 4),
            ClipPlayback::at_gain(1.0),
        ),
    ));

    let (first, _) = harness.render(4);
    assert_eq!(first, vec![0.0, 0.0, 0.0, 1.0]);
    assert_eq!(harness.scheduler.playhead_frames(), 4);

    // The second block continues the same clip: the playhead, not the
    // block index, decides which part of the material is due.
    let (second, _) = harness.render(4);
    assert_eq!(second, vec![1.0, 1.0, 1.0, 0.0]);
}

#[test]
fn trimming_a_clip_moves_the_window_and_leaves_the_source_material_intact() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            9,
            vec![0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0].into(),
            [].into(),
            placement(0, 2, 3),
            ClipPlayback::at_gain(1.0),
        ),
    ));

    let (left, _) = harness.render(4);
    assert_eq!(left, vec![2.0, 3.0, 4.0, 0.0]);

    // Trim to a different window and play the same span again. A
    // destructive trim would have consumed or rewritten the material and
    // could not produce the later samples.
    harness.send(GraphCommand::SetClipPlacement(1, 9, placement(0, 5, 3)));
    harness.send(GraphCommand::SeekFrames(0));
    let (retrimmed, _) = harness.render(4);
    assert_eq!(retrimmed, vec![5.0, 6.0, 7.0, 0.0]);
    assert_eq!(
        harness.scheduler.timeline().clip_placement(1, 9),
        Some(placement(0, 5, 3))
    );
}

#[test]
fn a_stereo_clip_keeps_its_channels_and_a_mono_clip_is_heard_on_both() {
    let mut harness = Harness::new(16);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            9,
            vec![1.0; 2].into(),
            vec![0.25; 2].into(),
            placement(0, 0, 2),
            ClipPlayback::at_gain(1.0),
        ),
    ));
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(GraphCommand::AddClip(
        2,
        TimelineClip::new(
            8,
            vec![0.5; 2].into(),
            [].into(),
            placement(0, 0, 2),
            ClipPlayback::at_gain(1.0),
        ),
    ));

    let (left, right) = harness.render(2);
    assert_eq!(left, vec![1.5, 1.5]);
    assert_eq!(right, vec![0.75, 0.75]);
}

#[test]
fn a_linear_gain_ramp_is_interpolated_frame_by_frame_inside_the_block() {
    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 8);
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(1),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 4,
            value: 0.0,
            shape: RampShape::Linear,
        }),
    });

    // A ramp applied once per block would step: this is the stair-step the
    // intra-block interpolation exists to remove.
    let (left, _) = harness.render(8);
    assert_eq!(left, vec![1.0, 0.75, 0.5, 0.25, 0.0, 0.0, 0.0, 0.0]);
}

#[test]
fn a_stamped_change_lands_on_the_frame_it_names_not_on_the_block_that_carries_it() {
    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 8);
    // Queued while the playhead is at 0, three blocks before it is due.
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(1),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 6,
            duration_frames: 0,
            value: 0.5,
            shape: RampShape::Step,
        }),
    });

    let (first, _) = harness.render(4);
    assert_eq!(first, vec![1.0, 1.0, 1.0, 1.0]);

    let (second, _) = harness.render(4);
    assert_eq!(second, vec![1.0, 1.0, 0.5, 0.5]);
}

#[test]
fn an_exponential_gain_ramp_reaches_the_mix_at_a_constant_ratio() {
    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(1),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 4,
            value: 0.25,
            shape: RampShape::Exponential,
        }),
    });

    // Two halvings across four frames, so the halfway frame carries the
    // geometric mean 0.5 rather than the 0.625 a linear ramp would land
    // on. The fallback to linear is the substitution this shape makes only
    // through zero, and it must not happen here.
    let (left, _) = harness.render(4);
    assert!((left[0] - 1.0).abs() < 1e-6, "{left:?}");
    assert!((left[2] - 0.5).abs() < 1e-6, "{left:?}");
    assert_eq!(harness.diagnostics().exponential_ramp_fallbacks, 0);
}

#[test]
fn a_pre_fader_send_survives_the_mute_that_silences_the_tracks_own_output() {
    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, MUTE_SETTLE_FRAMES);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });
    harness.send(GraphCommand::SetTrackMute(1, true));

    // The mute sits after the fader and before the panner, so the muted
    // track contributes nothing directly while its pre-fader send keeps
    // feeding the bus — the whole reason a cue mix is taken pre-fader.
    // The gate declicks, so the strip's own arm glides away across the
    // callback; settled, the master reads the send alone.
    let (left, _) = harness.render(MUTE_SETTLE_FRAMES);
    assert_eq!(left[MUTE_SETTLE_FRAMES - 96..], [1.0; 96]);
    assert_eq!(
        harness.scheduler.timeline().send_tap(1, 50),
        Some(SendTap::PreFader)
    );
}

#[test]
fn a_post_fader_send_is_silenced_by_the_same_mute() {
    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, MUTE_SETTLE_FRAMES);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PostFader,
        level: 1.0,
        delay: uncompensated(),
    });
    harness.send(GraphCommand::SetTrackMute(1, true));

    // The post-fader tap sits behind the mute gate, so the mute silences
    // the send exactly as it silences the strip: settled, both arms are
    // exactly gone. A tap ahead of the gate would leave this at 1.0.
    let (left, _) = harness.render(MUTE_SETTLE_FRAMES);
    assert_eq!(left[MUTE_SETTLE_FRAMES - 96..], [0.0; 96]);
}

#[test]
fn a_post_fader_send_follows_the_fader_and_a_pre_fader_send_does_not() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    track_with_constant_clip(&mut harness, 2, 8, 1.0, 4);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });
    harness.send(GraphCommand::AddSend {
        track_id: 2,
        bus_id: 50,
        tap: SendTap::PostFader,
        level: 1.0,
        delay: uncompensated(),
    });
    for track_id in [1, 2] {
        harness.send(GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(track_id),
            write: AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.5,
                shape: RampShape::Step,
            }),
        });
        harness.send(GraphCommand::SetTrackOutput(track_id, RouteTarget::Bus(50)));
    }

    // Track 1: pre-fader send at unity plus its own halved output.
    // Track 2: post-fader send halved plus its own halved output.
    let (left, _) = harness.render(4);
    assert_eq!(left, vec![1.0 + 0.5 + 0.5 + 0.5; 4]);
}
