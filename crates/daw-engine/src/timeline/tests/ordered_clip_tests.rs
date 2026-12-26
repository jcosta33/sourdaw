use super::clips::{clip_id_bucket, CLIP_INDEX_CAPACITY};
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
    assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
    assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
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
    assert!(graph.track(1).unwrap().clips.is_empty());
    assert!(graph.add_clip(1, clip(0, 1.0)).is_none());
    assert_eq!(
        graph.track(1).unwrap().clip_ids().collect::<Vec<_>>(),
        vec![0]
    );
    assert!(graph.add_clip(999, clip(1, 0.0)).is_some());
    let mut invalid = clip(2, 0.0);
    invalid.playback.playback_rate = 0.0;
    assert!(graph.add_clip(1, invalid).is_some());
    assert_eq!(graph.diagnostics().unknown_targets, 2);
    assert_eq!(graph.diagnostics().invalid_clip_playbacks, 1);
}

#[test]
fn reverse_and_arbitrary_clip_batches_keep_linear_probes_and_exact_order() {
    let orders: [(&str, Vec<usize>, Vec<usize>); 3] = [
        (
            "reverse",
            (0..MAX_TRACK_CLIPS).rev().collect(),
            (0..MAX_TRACK_CLIPS).rev().collect(),
        ),
        (
            "middle_out",
            (0..MAX_TRACK_CLIPS).rev().collect(),
            (0..MAX_TRACK_CLIPS / 2)
                .flat_map(|offset| {
                    let mid = MAX_TRACK_CLIPS / 2;
                    [mid - 1 - offset, mid + offset]
                })
                .collect(),
        ),
        (
            "interleaved",
            (0..MAX_TRACK_CLIPS)
                .filter(|id| id % 2 == 1)
                .rev()
                .chain((0..MAX_TRACK_CLIPS).filter(|id| id % 2 == 0))
                .collect(),
            (0..MAX_TRACK_CLIPS)
                .filter(|id| id % 2 == 0)
                .rev()
                .chain((0..MAX_TRACK_CLIPS).filter(|id| id % 2 == 1))
                .collect(),
        ),
    ];

    for (name, add_order, remove_order) in orders {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        graph.track_mut(1).unwrap().clips.reset_probe_steps();

        for &id in &add_order {
            assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
        }
        let track = graph.track(1).unwrap();
        let add_probes = track.clips.probe_steps();
        assert!(
            add_probes <= 8 * MAX_TRACK_CLIPS,
            "{name} add probes exceeded linear bound: {add_probes}"
        );
        assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
        assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
        assert_eq!(track.clip_ids().collect::<Vec<_>>(), add_order);

        graph.track_mut(1).unwrap().clips.reset_probe_steps();
        for &id in &remove_order {
            assert!(graph.remove_clip(1, id).is_some());
        }
        let track = graph.track(1).unwrap();
        let remove_probes = track.clips.probe_steps();
        assert!(
            remove_probes <= 8 * MAX_TRACK_CLIPS,
            "{name} remove probes exceeded linear bound: {remove_probes}"
        );
        assert!(track.clips.is_empty());
        assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
        assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
    }
}

#[test]
fn strided_and_edge_clip_ids_stay_bounded_and_addressable() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());

    let mut ids: Vec<usize> = (0..MAX_TRACK_CLIPS - 4)
        .map(|k| k * CLIP_INDEX_CAPACITY)
        .collect();
    ids.extend([1, usize::MAX, 1 << (usize::BITS - 1), usize::MAX - 1]);
    assert_eq!(ids.len(), MAX_TRACK_CLIPS);

    graph.track_mut(1).unwrap().clips.reset_probe_steps();
    for &id in &ids {
        assert!(graph.add_clip(1, clip(id, 0.5)).is_none());
    }
    let add_probes = graph.track(1).unwrap().clips.probe_steps();
    assert!(
        add_probes <= 8 * MAX_TRACK_CLIPS,
        "strided/edge add probes exceeded linear bound: {add_probes}"
    );

    let moved = ClipPlacement {
        start_frame: 128,
        source_offset_frames: 4,
        length_frames: 32,
    };
    let tuned = ClipPlayback::at_gain(0.25);
    graph.track_mut(1).unwrap().clips.reset_probe_steps();
    for &id in &[
        0,
        1,
        usize::MAX,
        1 << (usize::BITS - 1),
        17 * CLIP_INDEX_CAPACITY,
    ] {
        graph.set_clip_placement(1, id, moved);
        graph.set_clip_playback(1, id, tuned);
        assert_eq!(graph.clip_placement(1, id), Some(moved));
        assert_eq!(graph.clip_playback(1, id), Some(tuned));
    }
    let edit_probes = graph.track(1).unwrap().clips.probe_steps();
    assert!(
        edit_probes <= 8 * 10,
        "edge edit probes exceeded bound: {edit_probes}"
    );

    graph.track_mut(1).unwrap().clips.reset_probe_steps();
    for &id in ids.iter().rev() {
        assert!(graph.remove_clip(1, id).is_some());
    }
    let remove_probes = graph.track(1).unwrap().clips.probe_steps();
    assert!(
        remove_probes <= 8 * MAX_TRACK_CLIPS,
        "strided/edge remove probes exceeded linear bound: {remove_probes}"
    );
    assert!(graph.track(1).unwrap().clips.is_empty());
}

#[test]
fn repeated_churn_without_tombstones_stays_bounded() {
    let mut graph = TimelineGraph::new();
    assert!(graph.add_track(TimelineTrack::new(1)).is_none());

    let mut live: Vec<usize> = (0..MAX_TRACK_CLIPS).collect();
    for &id in &live {
        assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
    }
    let mut next_id = MAX_TRACK_CLIPS;

    for round in 0..10usize {
        let mut removed = Vec::with_capacity(MAX_TRACK_CLIPS / 2);
        let mut kept = Vec::with_capacity(MAX_TRACK_CLIPS / 2);
        for (pos, &id) in live.iter().enumerate() {
            if pos % 2 == round % 2 {
                removed.push(id);
            } else {
                kept.push(id);
            }
        }

        let mut added = Vec::with_capacity(removed.len());
        for _ in 0..removed.len() {
            added.push(next_id);
            next_id += 1;
        }

        graph.track_mut(1).unwrap().clips.reset_probe_steps();
        for &id in removed.iter().rev() {
            assert!(graph.remove_clip(1, id).is_some());
        }
        for &id in &added {
            assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
        }

        kept.extend_from_slice(&added);
        live = kept;

        let track = graph.track(1).unwrap();
        let round_probes = track.clips.probe_steps();
        assert!(
            round_probes <= 8 * MAX_TRACK_CLIPS,
            "round {round} probes exceeded linear bound: {round_probes}"
        );
        assert_eq!(track.clips.slots.len(), MAX_TRACK_CLIPS);
        assert_eq!(track.clips.slots.capacity(), MAX_TRACK_CLIPS);
        assert_eq!(track.clip_ids().collect::<Vec<_>>(), live);
        for &id in &removed {
            assert!(track.clips.get(id).is_none());
        }
        for &id in &live {
            assert!(track.clips.get(id).is_some());
        }
    }
}

#[test]
fn backward_shift_wrap_around_preserves_cluster_lookups() {
    fn find_ids_for_bucket(target_bucket: usize, count: usize, start: &mut usize) -> Vec<usize> {
        let mut found = Vec::with_capacity(count);
        while found.len() < count {
            let candidate = *start;
            *start += 1;
            if clip_id_bucket(candidate) == target_bucket {
                found.push(candidate);
            }
        }
        found
    }

    let mut search = 0usize;
    let b_m2 = find_ids_for_bucket(CLIP_INDEX_CAPACITY - 2, 2, &mut search);
    let b_m1 = find_ids_for_bucket(CLIP_INDEX_CAPACITY - 1, 2, &mut search);
    let b_0 = find_ids_for_bucket(0, 2, &mut search);
    let b_1 = find_ids_for_bucket(1, 1, &mut search);

    // Insert order forces a contiguous cluster spanning
    // [CAP - 2, CAP - 1, 0, 1, 2, 3, 4], with b_m2[1]/b_m1[1] displaced past
    // the wrap boundary while b_0[0] sits at its home bucket after the wrap.
    let ordered = [b_m2[0], b_m2[1], b_m1[0], b_m1[1], b_0[0], b_0[1], b_1[0]];
    let deletions_to_test = [
        // Start of wrapped cluster
        vec![ordered[0]],
        // Slot right before wrap boundary
        vec![ordered[1]],
        // Slot right after wrap boundary
        vec![ordered[2]],
        // Middle and end combinations
        vec![ordered[0], ordered[3]],
        vec![ordered[1], ordered[4], ordered[6]],
        vec![ordered[6], ordered[2], ordered[0]],
    ];

    for remove_list in deletions_to_test {
        let mut graph = TimelineGraph::new();
        assert!(graph.add_track(TimelineTrack::new(1)).is_none());
        for &id in &ordered {
            assert!(graph.add_clip(1, clip(id, 0.0)).is_none());
        }

        let mut expected = ordered.to_vec();
        for id in remove_list {
            assert!(graph.remove_clip(1, id).is_some());
            expected.retain(|&live| live != id);
            assert!(graph.remove_clip(1, id).is_none());
        }

        assert_eq!(
            graph.track(1).unwrap().clip_ids().collect::<Vec<_>>(),
            expected
        );
        for &id in &expected {
            assert_eq!(
                graph.track(1).unwrap().clips.get(id).map(|c| c.clip_id),
                Some(id)
            );
            assert!(graph.add_clip(1, clip(id, 0.0)).is_some());
        }
        assert_eq!(graph.diagnostics().id_collisions, expected.len() as u64);
    }
}

#[cfg(debug_assertions)]
#[test]
fn fenced_large_arbitrary_clip_batch_renders_in_insertion_order_and_retires_all() {
    use crate::plugin_slot::TransportState;
    use crate::scheduler::{AudioScheduler, GraphCommand};

    let (mut tx, rx) = rtrb::RingBuffer::new(MAX_TRACK_CLIPS + 8);
    let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(MAX_TRACK_CLIPS + 9);
    let mut scheduler = AudioScheduler::new(rx, retired_tx, 48_000.0);

    tx.push(GraphCommand::BeginBatch { commands: 1 }).unwrap();
    tx.push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());

    // Insert 1,024 clips in reverse order; the three non-zero clips sum to
    // 1.0 ONLY in insertion order (1e20 + -1e20 + 1.0 == 1.0).
    let id_pos_huge = 900;
    let id_neg_huge = 500;
    let id_unit = 123;
    tx.push(GraphCommand::BeginBatch {
        commands: MAX_TRACK_CLIPS + 1,
    })
    .unwrap();
    for id in (0..MAX_TRACK_CLIPS).rev() {
        let sample = if id == id_pos_huge {
            1.0e20
        } else if id == id_neg_huge {
            -1.0e20
        } else if id == id_unit {
            1.0
        } else {
            0.0
        };
        tx.push(GraphCommand::AddClip(1, clip(id, sample))).unwrap();
    }
    tx.push(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }))
    .unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());

    // Initial reverse-order insertion yields [1e20, -1e20, 1.0] -> 1.0.
    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    assert_no_alloc::assert_no_alloc(|| scheduler.process_block(&mut left, &mut right, 4));
    assert_eq!(left, [1.0; 4]);
    assert_eq!(right, [1.0; 4]);

    // Verify duplicate and over-capacity rejections both retire without
    // audio-thread drops.
    tx.push(GraphCommand::BeginBatch { commands: 2 }).unwrap();
    tx.push(GraphCommand::AddClip(1, clip(id_unit, 0.0)))
        .unwrap();
    tx.push(GraphCommand::AddClip(1, clip(MAX_TRACK_CLIPS + 7, 0.0)))
        .unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    assert_eq!(scheduler.timeline().diagnostics().id_collisions, 1);
    assert_eq!(scheduler.timeline().diagnostics().capacity_refusals, 1);
    for _ in 0..2 {
        assert!(retired_rx.pop().is_ok());
    }
    assert!(retired_rx.pop().is_err());

    // Remove and re-insert around the overlapping clips to prove slot reuse
    // preserves exact insertion-order FP mixing, and edit an arbitrary ID.
    let edited_placement = ClipPlacement {
        start_frame: 64,
        source_offset_frames: 2,
        length_frames: 16,
    };
    let edited_playback = ClipPlayback::at_gain(0.25);
    tx.push(GraphCommand::BeginBatch { commands: 5 }).unwrap();
    tx.push(GraphCommand::RemoveClip(1, id_neg_huge)).unwrap();
    tx.push(GraphCommand::AddClip(1, clip(id_neg_huge, -1.0e20)))
        .unwrap();
    tx.push(GraphCommand::SetClipPlacement(1, 0, edited_placement))
        .unwrap();
    tx.push(GraphCommand::SetClipPlayback(1, 0, edited_playback))
        .unwrap();
    tx.push(GraphCommand::SeekFrames(0)).unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    assert_eq!(
        scheduler.timeline().clip_placement(1, 0),
        Some(edited_placement)
    );
    assert_eq!(
        scheduler.timeline().clip_playback(1, 0),
        Some(edited_playback)
    );
    // Now order is [1e20, 1.0, -1e20] which rounds to 0.0!
    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    assert_no_alloc::assert_no_alloc(|| scheduler.process_block(&mut left, &mut right, 4));
    assert_eq!(left, [0.0; 4]);
    assert_eq!(right, [0.0; 4]);
    assert!(retired_rx.pop().is_ok());
    assert!(retired_rx.pop().is_err());

    // Remove id_unit and re-append at tail so order is [1e20, -1e20, 1.0] -> 1.0.
    tx.push(GraphCommand::BeginBatch { commands: 3 }).unwrap();
    tx.push(GraphCommand::RemoveClip(1, id_unit)).unwrap();
    tx.push(GraphCommand::AddClip(1, clip(id_unit, 1.0)))
        .unwrap();
    tx.push(GraphCommand::SeekFrames(0)).unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    assert_no_alloc::assert_no_alloc(|| scheduler.process_block(&mut left, &mut right, 4));
    assert_eq!(left, [1.0; 4]);
    assert_eq!(right, [1.0; 4]);
    assert!(retired_rx.pop().is_ok());
    assert!(retired_rx.pop().is_err());

    // Remove all 1,024 clips in arbitrary non-head order (back, middle, and
    // front of the insertion list) and verify all retire.
    tx.push(GraphCommand::BeginBatch {
        commands: MAX_TRACK_CLIPS,
    })
    .unwrap();
    let remove_order = (0..MAX_TRACK_CLIPS)
        .filter(|id| id % 2 == 0)
        .chain((0..MAX_TRACK_CLIPS).filter(|id| id % 2 == 1).rev());
    for id in remove_order {
        tx.push(GraphCommand::RemoveClip(1, id)).unwrap();
    }
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    assert!(scheduler.timeline().track(1).unwrap().clips.is_empty());
    for _ in 0..MAX_TRACK_CLIPS {
        assert!(retired_rx.pop().is_ok());
    }
    assert!(retired_rx.pop().is_err());
}

#[cfg(debug_assertions)]
#[test]
fn fenced_clip_removal_defers_under_retirement_backpressure() {
    use crate::scheduler::{AudioScheduler, GraphCommand};

    let (mut tx, rx) = rtrb::RingBuffer::new(16);
    let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(17);
    let mut scheduler = AudioScheduler::new(rx, retired_tx, 48_000.0);

    tx.push(GraphCommand::BeginBatch { commands: 5 }).unwrap();
    tx.push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    for id in [40, 10, 30, 20] {
        tx.push(GraphCommand::AddClip(1, clip(id, 0.5))).unwrap();
    }
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());

    // Fill the retirement ring so fewer than 5 slots remain free (batch of 4
    // needs retired_tx.slots() > 4).
    for id in 100..113 {
        tx.push(GraphCommand::AddClip(1, clip(id, 0.0))).unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
        tx.push(GraphCommand::RemoveClip(1, id)).unwrap();
        assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    }
    assert_eq!(retired_rx.slots(), 13);

    tx.push(GraphCommand::BeginBatch { commands: 4 }).unwrap();
    for id in [40, 20, 30, 10] {
        tx.push(GraphCommand::RemoveClip(1, id)).unwrap();
    }
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    assert_eq!(
        scheduler
            .timeline()
            .track(1)
            .unwrap()
            .clip_ids()
            .collect::<Vec<_>>(),
        vec![40, 10, 30, 20],
        "entire removal batch must defer when retirement ring lacks headroom"
    );

    for _ in 0..13 {
        assert!(retired_rx.pop().is_ok());
    }
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    assert!(scheduler.timeline().track(1).unwrap().clips.is_empty());
    for _ in 0..4 {
        assert!(retired_rx.pop().is_ok());
    }
    assert!(retired_rx.pop().is_err());
}

#[cfg(debug_assertions)]
#[test]
fn remove_track_with_windowed_clips_clears_count_and_retires_without_alloc() {
    use crate::scheduler::{AudioScheduler, GraphCommand};

    let (mut tx, rx) = rtrb::RingBuffer::new(8);
    let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(9);
    let mut scheduler = AudioScheduler::new(rx, retired_tx, 48_000.0);

    let (windowed, _reader) = TimelineClip::new_windowed(
        77,
        ClipPlacement {
            start_frame: 0,
            source_offset_frames: 0,
            length_frames: 64,
        },
        ClipPlayback::at_gain(1.0),
        1,
        64,
    )
    .unwrap();

    tx.push(GraphCommand::BeginBatch { commands: 2 }).unwrap();
    tx.push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    tx.push(GraphCommand::AddClip(1, windowed)).unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    assert_eq!(scheduler.timeline().windowed_clips, 1);

    tx.push(GraphCommand::BeginBatch { commands: 1 }).unwrap();
    tx.push(GraphCommand::RemoveTrack(1)).unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    assert_eq!(scheduler.timeline().windowed_clips, 0);
    assert!(retired_rx.pop().is_ok());
    assert!(retired_rx.pop().is_err());
}
