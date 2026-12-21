use super::*;

fn clip(id: usize, value: f32) -> Box<TimelineClip> {
    TimelineClip::new(
        id,
        vec![value; 4].into(),
        [].into(),
        ClipPlacement {
            start_frame: 0,
            source_offset_frames: 0,
            length_frames: 4,
        },
        ClipPlayback::at_gain(1.0),
    )
}

#[test]
fn wrapped_clip_order_and_id_reuse_keep_collision_and_capacity_precedence() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());
    for id in 0..MAX_TRACK_CLIPS {
        assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
    }
    assert!(graph.add_clip(1, clip(0, 0.0)).is_some());
    assert!(graph.add_clip(1, clip(MAX_TRACK_CLIPS, 0.0)).is_some());
    assert_eq!(graph.diagnostics().id_collisions, 1);
    assert_eq!(graph.diagnostics().capacity_refusals, 1);
    for id in 0..MAX_TRACK_CLIPS - 2 {
        assert!(graph.remove_clip(1, id).is_some());
    }
    for id in MAX_TRACK_CLIPS..(2 * MAX_TRACK_CLIPS - 2) {
        assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
    }
    let track = graph.track(1).unwrap();
    assert!(
        !track.clips.as_slices().1.is_empty(),
        "exercise wrapped storage"
    );
    assert_eq!(
        track.clips.iter().map(|c| c.clip_id).collect::<Vec<_>>(),
        (MAX_TRACK_CLIPS - 2..2 * MAX_TRACK_CLIPS - 2).collect::<Vec<_>>()
    );
    assert!(graph.remove_clip(1, MAX_TRACK_CLIPS + 4).is_some());
    assert!(graph.add_clip(1, clip(3, 0.0)).is_none());
    assert!(graph.add_clip(1, clip(3, 0.0)).is_some());
    assert!(graph.remove_clip(1, 3).is_some());
    assert!(graph.remove_clip(1, usize::MAX).is_none());
    while let Some(id) = graph.track(1).unwrap().clips.front().map(|c| c.clip_id) {
        assert!(graph.remove_clip(1, id).is_some());
    }
    assert_eq!(graph.track(1).unwrap().max_seen_clip_id, None);
    assert!(graph.add_clip(1, clip(0, 1.0)).is_none());
    assert_eq!(graph.track(1).unwrap().max_seen_clip_id, Some(0));
    assert!(graph.add_clip(999, clip(1, 0.0)).is_some());
    let mut invalid = clip(2, 0.0);
    invalid.playback.playback_rate = 0.0;
    assert!(graph.add_clip(1, invalid).is_some());
    assert_eq!(graph.diagnostics().unknown_targets, 2);
    assert_eq!(graph.diagnostics().invalid_clip_playbacks, 1);
}
