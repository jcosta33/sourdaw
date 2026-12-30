//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::effect::EffectPlacement;
use crate::scheduler::tests::support::*;
use crate::timeline::AutomationEvent;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ClipPlayback;
use crate::timeline::RampShape;
use crate::timeline::RetiredTimelineObject;
use crate::timeline::RouteTarget;
use crate::timeline::SendTap;
use crate::timeline::TimelineBus;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
use crate::timeline::MAX_TIMELINE_TRACKS;
// @generated-imports-end

#[test]
fn a_track_routed_to_a_bus_is_heard_through_that_buss_gain() {
    let mut harness = Harness::new(16);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::BusGain(50),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 0,
            value: 0.25,
            shape: RampShape::Step,
        }),
    });

    let (left, _) = harness.render(4);
    assert_eq!(left, vec![0.25; 4]);
}

#[test]
fn a_bus_routed_at_a_track_enters_that_track_device_chain() {
    let mut harness = Harness::new(32);
    harness.playing();
    // Track 1 stands in for the master strip: no clip of its own, a 0.5
    // insert, output to the engine sum. Track 2 is muted so only its
    // pre-fader send reaches the bus. The bus then feeds track 1. A bus
    // that still dumped onto the sum would bypass the insert and render 1.
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(ScalingPlugin { factor: 0.5 }),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
    track_with_constant_clip(&mut harness, 2, 9, 1.0, MUTE_SETTLE_FRAMES);
    harness.send(GraphCommand::SetTrackMute(2, true));
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddSend {
        track_id: 2,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });
    harness.send(GraphCommand::SetBusOutput(50, RouteTarget::Track(1)));

    assert_eq!(
        harness.scheduler.timeline().bus(50).map(|bus| bus.output()),
        Some(RouteTarget::Track(1))
    );
    // The mute gate declicks, so the read comes from the settled tail:
    // track 2's own arm is exactly gone and the bus's contribution has
    // been through track 1's insert alone.
    let (left, _) = harness.render(MUTE_SETTLE_FRAMES);
    assert_eq!(left[MUTE_SETTLE_FRAMES - 96..], [0.5; 96]);
}

#[test]
fn a_bus_and_track_that_feed_each_other_are_refused_as_a_cycle() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Bus(50)));
    harness.send(GraphCommand::SetBusOutput(50, RouteTarget::Track(1)));

    assert_eq!(harness.diagnostics().routing_cycles_refused, 1);
    assert_eq!(
        harness.scheduler.timeline().bus(50).map(|bus| bus.output()),
        Some(RouteTarget::Master)
    );
}

#[test]
fn a_send_into_a_bus_that_feeds_the_same_track_is_refused_as_a_cycle() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::SetBusOutput(50, RouteTarget::Track(1)));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });

    assert_eq!(harness.diagnostics().routing_cycles_refused, 1);
    assert_eq!(harness.scheduler.timeline().send_tap(1, 50), None);
}

#[test]
fn a_track_feeding_another_track_is_rendered_ahead_of_it_and_enters_its_device_chain() {
    let mut harness = Harness::new(32);
    harness.playing();
    // Track 2 is added first, so insertion order alone would render it
    // before the track that feeds it and lose a block of audio.
    track_with_constant_clip(&mut harness, 2, 8, 1.0, 4);
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(ScalingPlugin { factor: 0.5 }),
        None,
    ));
    harness.send(insert_track_device(2, effect(7), 0));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(2)));

    // Both clips reach track 2's input, so the whole sum is halved by the
    // device on track 2. A track rendered out of order would leave track
    // 1's contribution behind.
    let (left, _) = harness.render(4);
    assert_eq!(left, vec![1.0; 4]);
}

#[test]
fn a_routing_change_that_would_feed_a_track_back_into_itself_is_refused() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    harness.send(GraphCommand::SetTrackOutput(1, RouteTarget::Track(2)));
    harness.send(GraphCommand::SetTrackOutput(2, RouteTarget::Track(1)));

    assert_eq!(harness.diagnostics().routing_cycles_refused, 1);
    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(2)
            .map(|track| track.output()),
        Some(RouteTarget::Master)
    );
}

#[test]
fn a_device_on_a_track_chain_shapes_that_track_alone_and_not_the_master_sum() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    track_with_constant_clip(&mut harness, 2, 8, 1.0, 4);
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(ScalingPlugin { factor: 0.5 }),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));

    // One track halved plus one untouched. The same device left on the
    // master insert chain would have halved the sum instead, giving 1.0.
    let (left, _) = harness.render(4);
    assert_eq!(left, vec![1.5; 4]);
    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(1)
            .map(|t| chain_ids(t.device_chain())),
        Some(vec![7])
    );

    // Taking it off the chain returns it to the master insert chain rather
    // than unloading it.
    harness.send(GraphCommand::RemoveTrackDevice {
        track_id: 1,
        effect_id: 7,
    });
    harness.send(GraphCommand::SeekFrames(0));
    let (after, _) = harness.render(4);
    assert_eq!(after, vec![1.0; 4]);
}

#[test]
fn a_removed_tracks_device_stops_processing_instead_of_falling_onto_the_master_mix() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    track_with_constant_clip(&mut harness, 2, 8, 1.0, 4);
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(ScalingPlugin { factor: 0.5 }),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));
    harness.send(GraphCommand::RemoveTrack(1));
    harness.send(GraphCommand::SeekFrames(0));

    // Track 2 alone, unshaped. A device that fell back onto the master
    // chain would have halved the surviving track's audio because the
    // track it belonged to was deleted.
    let (left, _) = harness.render(4);
    assert_eq!(left, vec![1.0; 4]);
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );
}

#[test]
fn a_removed_track_leaves_the_audio_thread_over_the_retirement_channel_with_its_clips() {
    let mut harness = Harness::new(16);
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            10,
            vec![1.0; 4].into(),
            [].into(),
            placement(0, 0, 4),
            ClipPlayback::at_gain(1.0),
        ),
    ));
    harness.send(GraphCommand::RemoveTrack(1));

    assert_eq!(harness.scheduler.timeline().track_count(), 0);
    let retired = harness
        .retired_rx
        .pop()
        .expect("the removed track should be handed off, never freed on the callback");
    // Every sample buffer the track and its clips own has to leave with
    // it: dropping them here is exactly the free the audio thread may not
    // perform.
    match &retired.timeline_object {
        Some(RetiredTimelineObject::Track { _track: track }) => {
            assert_eq!(track.id(), 1);
            assert_eq!(track.clip_ids().collect::<Vec<_>>(), vec![9, 10]);
        }
        _ => panic!("expected the track and its clips on the retirement channel"),
    }
}

#[test]
fn a_removed_clip_and_a_removed_bus_are_retired_rather_than_dropped_on_the_callback() {
    let mut harness = Harness::new(16);
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::RemoveClip(1, 9));
    harness.send(GraphCommand::RemoveBus(50));

    let clip = harness.retired_rx.pop().expect("the removed clip");
    assert!(matches!(
        clip.timeline_object,
        Some(RetiredTimelineObject::Clip { _clip: _ })
    ));
    let bus = harness.retired_rx.pop().expect("the removed bus");
    assert!(matches!(
        bus.timeline_object,
        Some(RetiredTimelineObject::Bus { _bus: _ })
    ));
}

#[test]
fn a_colliding_track_is_handed_back_rather_than_displacing_the_live_one() {
    let mut harness = Harness::new(16);
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));

    assert_eq!(harness.scheduler.timeline().track_count(), 1);
    assert_eq!(harness.diagnostics().id_collisions, 1);
    assert_eq!(
        harness
            .scheduler
            .timeline()
            .track(1)
            .map(|track| track.clip_ids().count()),
        Some(1),
        "the live track must keep its clips"
    );
    assert!(matches!(
        harness
            .retired_rx
            .pop()
            .expect("the rejected track")
            .timeline_object,
        Some(RetiredTimelineObject::Track { _track: _ })
    ));
}

#[test]
fn a_track_past_the_graphs_capacity_is_refused_and_retired_rather_than_grown() {
    let mut harness = Harness::new(MAX_TIMELINE_TRACKS + 8);
    for id in 0..MAX_TIMELINE_TRACKS {
        harness.send(GraphCommand::AddTrack(TimelineTrack::new(id)));
    }
    assert_eq!(
        harness.scheduler.timeline().track_count(),
        MAX_TIMELINE_TRACKS
    );

    // Growing the vector would have called the allocator inside the audio
    // deadline. A counted refusal is the alternative, not an option.
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(
        MAX_TIMELINE_TRACKS,
    )));
    assert_eq!(
        harness.scheduler.timeline().track_count(),
        MAX_TIMELINE_TRACKS
    );
    assert_eq!(harness.diagnostics().capacity_refusals, 1);
    assert!(matches!(
        harness
            .retired_rx
            .pop()
            .expect("the refused track")
            .timeline_object,
        Some(RetiredTimelineObject::Track { _track: _ })
    ));
}

#[test]
fn a_centred_pan_is_an_exact_identity_and_a_hard_pan_folds_the_signal_across() {
    let mut harness = Harness::new(32);
    harness.playing();
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));
    harness.send(GraphCommand::AddClip(
        1,
        TimelineClip::new(
            9,
            vec![1.0; 4].into(),
            vec![0.0; 4].into(),
            placement(0, 0, 4),
            ClipPlayback::at_gain(1.0),
        ),
    ));

    let (centred_left, centred_right) = harness.render(4);
    assert_eq!(centred_left, vec![1.0; 4]);
    assert_eq!(centred_right, vec![0.0; 4]);

    // Rewound first and written afterwards, which is the order the control
    // thread issues these in: a locate drops the automation window it made
    // stale, and the window for the new position is pushed after it.
    harness.send(GraphCommand::SeekFrames(0));
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackPan(1),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 0,
            duration_frames: 0,
            value: 1.0,
            shape: RampShape::Step,
        }),
    });

    // Hard right folds the left channel's material into the right rather
    // than discarding it, which is the stereo panning rule the app's own
    // strip already pans by.
    let (panned_left, panned_right) = harness.render(4);
    assert!(panned_left.iter().all(|sample| sample.abs() < 1e-6));
    assert_eq!(panned_right, vec![1.0; 4]);
}

#[test]
fn the_playhead_advances_only_while_the_transport_is_playing() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::AddTrack(TimelineTrack::new(1)));

    harness.render(64);
    assert_eq!(harness.scheduler.playhead_frames(), 0);

    harness.playing();
    harness.render(64);
    harness.render(64);
    assert_eq!(harness.scheduler.playhead_frames(), 128);

    harness.send(GraphCommand::SeekFrames(1_000));
    assert_eq!(harness.scheduler.playhead_frames(), 1_000);
}

#[test]
fn a_command_naming_a_track_that_does_not_exist_is_counted_rather_than_ignored() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::SetTrackMute(404, true));
    harness.send(GraphCommand::RemoveTrack(404));
    harness.send(GraphCommand::SetClipPlacement(404, 9, placement(0, 0, 1)));

    assert_eq!(harness.diagnostics().unknown_targets, 3);
}

#[test]
fn a_clip_under_a_parked_playhead_is_silent_while_its_devices_tail_still_drains() {
    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(TailPlugin { value: 0.25 }),
        None,
    ));
    harness.send(insert_track_device(1, effect(7), 0));

    // The playhead stands still while the transport is stopped, so a clip
    // rendered anyway would repeat the same span every callback — a
    // buffer-length loop, and one the sends would pump into the buses.
    // The chain still runs, so a device with a tail keeps draining it.
    let (first, right) = harness.render(4);
    assert_eq!(first, vec![0.25; 4]);
    assert_eq!(right, first);
    let (second, _) = harness.render(4);
    assert_eq!(second, vec![0.25; 4]);
    assert_eq!(harness.scheduler.playhead_frames(), 0);

    // The same clip under the same playhead sounds the moment the
    // transport rolls, so the silence above is the transport's doing and
    // not a clip that never played.
    harness.playing();
    let (playing, _) = harness.render(4);
    assert_eq!(playing, vec![1.25; 4]);
}

#[test]
fn a_removed_send_stops_feeding_its_bus() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 2 * MUTE_SETTLE_FRAMES);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PreFader,
        level: 1.0,
        delay: uncompensated(),
    });
    // Muted, so the bus hears the send alone and nothing of the track's
    // own output. The gate declicks, so both reads come from the settled
    // tail of their callback.
    harness.send(GraphCommand::SetTrackMute(1, true));

    let (before, _) = harness.render(MUTE_SETTLE_FRAMES);
    assert_eq!(before[MUTE_SETTLE_FRAMES - 96..], [1.0; 96]);

    harness.send(GraphCommand::RemoveSend {
        track_id: 1,
        bus_id: 50,
    });
    harness.send(GraphCommand::SeekFrames(0));
    let (after, _) = harness.render(MUTE_SETTLE_FRAMES);
    assert_eq!(after[MUTE_SETTLE_FRAMES - 96..], [0.0; 96]);
    assert_eq!(harness.scheduler.timeline().send_tap(1, 50), None);
}

#[test]
fn a_bus_insert_is_placed_on_that_bus_and_detaches_when_the_bus_goes() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4);
    harness.send(GraphCommand::AddBus(TimelineBus::new(50)));
    harness.send(GraphCommand::AddPlugin(
        7,
        Box::new(ScalingPlugin { factor: 0.5 }),
        None,
    ));
    harness.send(GraphCommand::AddSend {
        track_id: 1,
        bus_id: 50,
        tap: SendTap::PostFader,
        level: 1.0,
        delay: uncompensated(),
    });
    harness.send(insert_bus_device(50, effect(7), 0));

    // The effect runs on the bus, not on the master chain: the track's own
    // output reaches the sum untouched and only the send is halved. A bus
    // insert left on the master chain would have halved both, giving 0.75.
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Bus(50)
    );
    let (left, _) = harness.render(4);
    assert_eq!(left, vec![1.5; 4]);

    // The bus's inserts outlive the bus and stop processing, exactly as a
    // track's do — falling back onto the master mix would put a deleted
    // bus's reverb across everything.
    harness.send(GraphCommand::RemoveBus(50));
    assert_eq!(
        harness.scheduler.effects[0].placement,
        EffectPlacement::Detached
    );
    harness.send(GraphCommand::SeekFrames(0));
    let (after, _) = harness.render(4);
    assert_eq!(after, vec![1.0; 4]);
}
