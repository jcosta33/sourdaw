//! Rendered-block tests for prepared same-authored-loop tempo transitions.

use std::sync::Arc;

use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::commands::protocol::LoopInstallMode;
use crate::scheduler::tests::support::*;
use crate::scheduler::timeline_tests::support::track_with_frame_stamped_clip;
use crate::scheduler::timeline_tests::tempo_maps::tempo_maps;
use crate::timeline::AutomationEvent;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ClipPlayback;
use crate::timeline::RampShape;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
use crate::transport_map::AuthoredLoopBounds;
use crate::transport_map::LoopRegion;
use crate::transport_map::TempoMap;
use crate::transport_map::TempoSegment;
use crate::transport_map::TimeSignatureMap;
use crate::transport_map::TransportMaps;

fn loop_install(
    bpm: f64,
    start: u64,
    end: u64,
    authored: AuthoredLoopBounds,
    mode: LoopInstallMode,
) -> GraphCommand {
    GraphCommand::InstallTransportMaps {
        maps: tempo_maps(&[TempoSegment {
            start_frame: 0,
            beats_per_minute: bpm,
        }]),
        region: LoopRegion {
            enabled: true,
            start_frame: start,
            end_frame: end,
        },
        authored_loop: Some(authored),
        mode,
    }
}

#[test]
fn loop_tempo_ordinary_batch_keeps_a_cursor_beyond_the_new_loop_end() {
    let bounds = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    let mut h = Harness::new(32);
    track_with_frame_stamped_clip(&mut h, 1, 600_000);
    h.send(loop_install(
        120.0,
        0,
        192_000,
        bounds,
        LoopInstallMode::KeepFrame,
    ));
    h.playing();
    for _ in 0..703 {
        h.render(256);
    }
    h.render(32);
    let before = h.scheduler.transport_position();
    assert_eq!((before.playhead_frame, before.loop_wraps), (180_000, 0));

    let material: Arc<[f32]> = (0..600_000).map(|frame| (frame + 1) as f32).collect();
    h.send_in_one_drain([
        GraphCommand::SetTransportMaps(tempo_maps(&[TempoSegment {
            start_frame: 0,
            beats_per_minute: 140.0,
        }])),
        GraphCommand::SetLoopRegion(LoopRegion {
            enabled: true,
            start_frame: 0,
            end_frame: 164_571,
        }),
        GraphCommand::RemoveClip(1, 1),
        GraphCommand::AddClip(
            1,
            TimelineClip::new(
                1,
                material,
                [].into(),
                placement(0, 0, 600_000),
                ClipPlayback::at_gain(1.0),
            ),
        ),
    ]);
    let first = h.render(256).0[0];
    let mut last = 0.0;
    for _ in 1..1_286 {
        last = h.render(256).0[255];
    }
    let after = h.scheduler.transport_position();
    assert!(after.playing);
    assert_eq!((after.playhead_frame, after.loop_wraps), (509_216, 0));
    assert_eq!((first, last), (180_001.0, 509_216.0));
}

#[test]
fn loop_tempo_prepared_batch_preserves_phase_and_wraps_naturally() {
    let bounds = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    let mut h = Harness::new(32);
    track_with_frame_stamped_clip(&mut h, 1, 600_000);
    h.send(loop_install(
        120.0,
        0,
        192_000,
        bounds,
        LoopInstallMode::KeepFrame,
    ));
    h.playing();
    for _ in 0..703 {
        h.render(256);
    }
    h.render(32);
    assert_eq!(
        (
            h.scheduler.transport_position().playhead_frame,
            h.scheduler.graph_progress().loop_wraps
        ),
        (180_000, 0)
    );

    let material: Arc<[f32]> = (0..600_000).map(|frame| (frame + 1) as f32).collect();
    h.send_in_one_drain([
        loop_install(
            140.0,
            0,
            164_571,
            bounds,
            LoopInstallMode::PreparedContinuity,
        ),
        GraphCommand::RemoveClip(1, 1),
        GraphCommand::AddClip(
            1,
            TimelineClip::new(
                1,
                material,
                [].into(),
                placement(0, 0, 600_000),
                ClipPlayback::at_gain(1.0),
            ),
        ),
    ]);
    assert_eq!(h.scheduler.graph_progress().loop_wraps, 0);
    assert_eq!(h.render(1).0[0], 154_287.0);
    for _ in 0..1_286 {
        h.render(256);
    }
    let after = h.scheduler.transport_position();
    assert!(after.playing && after.playhead_frame < 164_571 && after.loop_wraps >= 2);
    let sample = h.render(1).0[0];
    assert!(sample > 0.0 && sample <= 164_571.0);
}

#[test]
fn prepared_loop_install_preserves_rolling_phase_and_closest_controls() {
    let bounds = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    for (frame, expected, playing, next_bounds) in [
        (180_000, 154_286, true, bounds),
        (164_571, 141_061, true, bounds),
        (150_000, 150_000, true, bounds),
        (200_000, 200_000, true, bounds),
        (180_000, 180_000, false, bounds),
    ] {
        let mut h = Harness::new(32);
        track_with_frame_stamped_clip(&mut h, 1, 400_000);
        h.send(loop_install(
            120.0,
            0,
            192_000,
            bounds,
            LoopInstallMode::KeepFrame,
        ));
        h.send(GraphCommand::SeekFrames(frame));
        if playing {
            h.playing();
        }
        h.send(loop_install(
            140.0,
            0,
            164_571,
            next_bounds,
            LoopInstallMode::PreparedContinuity,
        ));
        let position = h.scheduler.transport_position();
        assert_eq!(
            position.playhead_frame, expected,
            "frame {frame}, playing {playing}"
        );
        assert_eq!(position.loop_region.end_frame, 164_571);
        assert_eq!(position.authored_loop, Some(next_bounds));
        assert_eq!(h.scheduler.graph_progress().loop_wraps, 0);
        if playing {
            assert_eq!(h.render(1).0[0], (expected + 1) as f32);
        }
    }
}

#[test]
fn prepared_loop_install_keeps_frame_when_authored_region_moves() {
    let mut h = Harness::new(32);
    let old = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    let moved = AuthoredLoopBounds::new(1.0, 7.0).unwrap();
    h.send(loop_install(
        120.0,
        0,
        192_000,
        old,
        LoopInstallMode::KeepFrame,
    ));
    h.send(GraphCommand::SeekFrames(180_000));
    h.playing();
    h.send(loop_install(
        140.0,
        20_571,
        144_000,
        moved,
        LoopInstallMode::PreparedContinuity,
    ));
    assert_eq!(h.scheduler.transport_position().playhead_frame, 180_000);
}

#[test]
fn prepared_loop_install_continues_and_closes_real_seams() {
    let bounds = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    let mut h = Harness::new(32);
    track_with_frame_stamped_clip(&mut h, 1, 200_000);
    h.send(loop_install(
        120.0,
        0,
        192_000,
        bounds,
        LoopInstallMode::KeepFrame,
    ));
    h.playing();
    for _ in 0..1_453 {
        h.render(256);
    }
    h.render(32);
    let old = h.scheduler.graph_progress();
    assert_eq!(
        (old.playhead_frame, old.loop_wraps, old.last_wrap_frame),
        (180_000, 1, 192_000)
    );
    let command = loop_install(
        140.0,
        0,
        164_571,
        bounds,
        LoopInstallMode::PreparedContinuity,
    );
    h.command_tx.push(command).ok().unwrap();
    assert_no_alloc::assert_no_alloc(|| h.scheduler.update_graph());
    let admitted = h.scheduler.graph_progress();
    assert_eq!(
        (admitted.loop_wraps, admitted.last_wrap_frame),
        (old.loop_wraps, old.last_wrap_frame)
    );
    let first = h.render(1).0[0];
    assert_eq!(first, 154_287.0);
    for _ in 0..1_286 {
        h.render(256);
    }
    let progress = h.scheduler.graph_progress();
    assert!(h.scheduler.transport_position().playing);
    assert!(progress.playhead_frame < 164_571);
    assert!(progress.loop_wraps >= 3);
    assert_eq!(progress.last_wrap_frame, 164_571);
    let sample = h.render(1).0[0];
    assert!(sample > 0.0 && sample <= 164_571.0);
}

#[test]
fn prepared_loop_install_handles_disjoint_frame_regions_and_rejects_wrong_rate() {
    let bounds = AuthoredLoopBounds::new(8.0, 16.0).unwrap();
    let mut h = Harness::new(32);
    track_with_frame_stamped_clip(&mut h, 1, 400_000);
    h.send(loop_install(
        120.0,
        192_000,
        384_000,
        bounds,
        LoopInstallMode::KeepFrame,
    ));
    h.send(GraphCommand::SeekFrames(300_000));
    h.playing();
    h.send(loop_install(
        240.0,
        96_000,
        192_000,
        bounds,
        LoopInstallMode::PreparedContinuity,
    ));
    assert_eq!(h.render(1).0[0], 150_001.0);
    let before = h.scheduler.transport_position();
    let bad = Box::new(TransportMaps {
        tempo: TempoMap::flat(140.0, 44_100.0).unwrap(),
        time_signature: TimeSignatureMap::flat(4, 4).unwrap(),
        sample_rate: 44_100.0,
    });
    h.send(GraphCommand::InstallTransportMaps {
        maps: bad,
        region: LoopRegion {
            enabled: true,
            start_frame: 0,
            end_frame: 164_571,
        },
        authored_loop: None,
        mode: LoopInstallMode::PreparedContinuity,
    });
    assert_eq!(h.scheduler.transport_position(), before);
}

#[test]
fn prepared_loop_install_with_replaced_clip_and_midi_in_one_drain() {
    fn clip(offset: u64) -> Box<TimelineClip> {
        let material: Arc<[f32]> = (0..200_000u64)
            .map(|frame| (frame + offset) as f32)
            .collect();
        TimelineClip::new(
            1,
            material,
            [].into(),
            placement(0, 0, 200_000),
            ClipPlayback::at_gain(1.0),
        )
    }
    let bounds = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    let mut h = Harness::new(64);
    let received = track_with_recording_instrument(&mut h, 1, 7);
    h.send(GraphCommand::AddTrack(TimelineTrack::new(2)));
    h.send(GraphCommand::AddClip(2, clip(1)));
    h.send(loop_install(
        120.0,
        0,
        192_000,
        bounds,
        LoopInstallMode::KeepFrame,
    ));
    h.send(schedule_phrase(
        7,
        &[(154_286, 60, true), (154_287, 60, false)],
    ));
    h.playing();
    h.send(GraphCommand::SendMidiNote(7, live_note_on(72)));
    for _ in 0..703 {
        h.render(256);
    }
    h.render(32);
    assert_eq!(h.scheduler.transport_position().playhead_frame, 180_000);
    // Diagnostic late stamp proves no seek clears the queue. A prepared audio
    // bridge must refuse pending old automation and MIDI before publishing.
    h.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(2),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 154_292,
            duration_frames: 0,
            value: 0.5,
            shape: RampShape::Step,
        }),
    });
    h.send_in_one_drain([
        loop_install(
            140.0,
            0,
            164_571,
            bounds,
            LoopInstallMode::PreparedContinuity,
        ),
        GraphCommand::RemoveClip(2, 1),
        GraphCommand::AddClip(2, clip(500_001)),
        GraphCommand::ClearMidiNotes {
            plugin_id: 7,
            from_frame: 0,
            to_frame: u64::MAX,
        },
        schedule_phrase(
            7,
            &[
                (132_245, 60, true),
                (132_246, 60, false),
                (154_290, 61, true),
                (154_291, 61, false),
            ],
        ),
    ]);
    let (samples, _) = h.render(8);
    assert_eq!(samples[0], 654_287.0);
    assert_eq!(samples[6], 654_293.0 * 0.5);
    let log = received_notes(&received);
    assert_eq!(
        log.iter()
            .filter(|(_, note, on)| *note == 60 && *on)
            .count(),
        1
    );
    assert_eq!(
        log.iter()
            .filter(|(_, note, on)| *note == 61 && *on)
            .count(),
        1
    );
    assert_eq!(
        log.iter()
            .filter(|(_, note, on)| *note == 72 && *on)
            .count(),
        1
    );
    assert_eq!(
        log.iter()
            .filter(|(_, note, on)| *note == 72 && !*on)
            .count(),
        0
    );
    assert_eq!(h.scheduler.graph_progress().loop_wraps, 0);
}

#[test]
fn prepared_loop_install_with_dense_clip_replacement_is_allocation_free() {
    const TRACKS: usize = 48;
    const CLIPS: usize = 64;
    let bounds = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    let material: Arc<[f32]> = vec![0.001; 128].into();
    let mut h = Harness::new(6_200);
    for track in 0..TRACKS {
        h.send(GraphCommand::AddTrack(TimelineTrack::new(track)));
        for id in 0..CLIPS {
            h.send(GraphCommand::AddClip(
                track,
                TimelineClip::new(
                    id,
                    material.clone(),
                    [].into(),
                    placement(153_600 + (id * 128) as u64, 0, 128),
                    ClipPlayback::at_gain(1.0),
                ),
            ));
        }
    }
    h.send(loop_install(
        120.0,
        0,
        192_000,
        bounds,
        LoopInstallMode::KeepFrame,
    ));
    h.send(GraphCommand::SeekFrames(180_000));
    h.playing();
    let mut commands = Vec::new();
    commands.push(loop_install(
        140.0,
        0,
        164_571,
        bounds,
        LoopInstallMode::PreparedContinuity,
    ));
    for track in 0..TRACKS {
        for id in 0..CLIPS {
            commands.push(GraphCommand::RemoveClip(track, id));
        }
        for id in 0..CLIPS {
            commands.push(GraphCommand::AddClip(
                track,
                TimelineClip::new(
                    id,
                    material.clone(),
                    [].into(),
                    placement(153_600 + (id * 128) as u64, 0, 128),
                    ClipPlayback::at_gain(1.0),
                ),
            ));
        }
    }
    assert_eq!(commands.len(), 6_145);
    h.command_tx
        .push(GraphCommand::BeginBatch {
            commands: commands.len(),
        })
        .ok()
        .unwrap();
    for command in commands {
        h.command_tx.push(command).ok().unwrap();
    }
    let mut left = [0.0f32; 128];
    let mut right = [0.0f32; 128];
    assert_no_alloc::assert_no_alloc(|| {
        h.scheduler.update_graph();
        h.scheduler.process_block(&mut left, &mut right, 128);
    });
    assert_eq!(h.scheduler.graph_progress().batches_applied, 1);
    assert_eq!(h.scheduler.transport_position().playhead_frame, 154_414);
    assert!((left[0] - 0.048).abs() < 0.00001);
    assert_eq!(left, right);
}
