//! Scheduler tests for this subject.

// @generated-imports-begin
use assert_no_alloc::assert_no_alloc;
use rtrb::RingBuffer;

use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::effects::table::EFFECT_TABLE_CAPACITY;
use crate::scheduler::engine::AudioScheduler;
use crate::scheduler::tests::support::*;
use crate::timeline::ClipPlacement;
use crate::timeline::ClipPlayback;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
// @generated-imports-end

/// A strip teardown arrives as a fenced batch of removals applied in
/// one callback, and removal is exactly where the table's size used
/// to be the deadline: a compaction removal memmoved every inline
/// `ActiveEffect` behind the vacated slot. The fill and the fence sit
/// outside the guard (control-side pushes allocate their boxes); the
/// guarded drain is the callback's work alone. Removal ids run
/// front-to-back, the worst case for swap-remove churn — every
/// removal moves the table's tail — and the guard proves that move is
/// the only one: no allocation, and by construction no compaction.
#[test]
fn a_fenced_teardown_of_a_large_table_applies_without_allocating() {
    let (mut command_tx, command_rx) = RingBuffer::new(EFFECT_TABLE_CAPACITY + 8);
    let (retired_tx, mut retired_rx) = RingBuffer::new(EFFECT_TABLE_CAPACITY + 8);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

    let fill = 2_048;
    for id in 0..fill {
        command_tx
            .push(GraphCommand::AddPlugin(
                id,
                Box::new(FakeNativePlugin { value: 0.0 }),
                None,
            ))
            .unwrap();
    }
    scheduler.update_graph();
    assert_eq!(scheduler.effects.len(), fill);

    let removals = 1_024;
    command_tx
        .push(GraphCommand::BeginBatch { commands: removals })
        .unwrap();
    for id in 0..removals {
        command_tx.push(GraphCommand::RemovePlugin(id)).unwrap();
    }

    assert_no_alloc(|| {
        scheduler.update_graph();
    });

    // The teardown shrank the table by exactly the batch, and every
    // survivor still resolves through the index at the slot that
    // really holds it — the state a compaction would also have
    // produced, minus the memmove the guard just proved absent.
    assert_eq!(scheduler.effects.len(), fill - removals);
    for (slot, effect) in scheduler.effects.iter().enumerate() {
        assert_eq!(scheduler.effect_index.lookup(effect.id), Some(slot));
    }
    for id in 0..removals {
        assert_eq!(scheduler.effect_index.lookup(id), None);
    }

    // One retirement crossed the ring per removed effect.
    let mut retired_count = 0;
    while retired_rx.pop().is_ok() {
        retired_count += 1;
    }
    assert_eq!(retired_count, removals);
}

#[test]
fn fenced_clip_mutation_and_ordered_overlap_render_without_allocations() {
    let (mut tx, rx) = rtrb::RingBuffer::new(16);
    let (retired_tx, mut retired_rx) = rtrb::RingBuffer::new(17);
    let mut scheduler = AudioScheduler::new(rx, retired_tx, 48_000.0);
    let make_clip = |id, sample| {
        TimelineClip::new(
            id,
            vec![sample; 4].into(),
            [].into(),
            ClipPlacement {
                start_frame: 0,
                source_offset_frames: 0,
                length_frames: 4,
            },
            ClipPlayback::at_gain(1.0),
        )
    };
    let clips = [
        make_clip(9, 1.0e20),
        make_clip(2, -1.0e20),
        make_clip(7, 1.0),
    ];
    tx.push(GraphCommand::BeginBatch { commands: 5 }).unwrap();
    tx.push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .unwrap();
    for clip in clips {
        tx.push(GraphCommand::AddClip(1, clip)).unwrap();
    }
    tx.push(GraphCommand::SetTransport(TransportState {
        is_playing: true,
        ..TransportState::default()
    }))
    .unwrap();
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    let mut left = [0.0; 4];
    let mut right = [0.0; 4];
    assert_no_alloc::assert_no_alloc(|| scheduler.process_block(&mut left, &mut right, 4));
    assert_eq!(left, [1.0; 4]);
    assert_eq!(right, [1.0; 4]);
    tx.push(GraphCommand::BeginBatch { commands: 3 }).unwrap();
    for id in [9, 7, 2] {
        tx.push(GraphCommand::RemoveClip(1, id)).unwrap();
    }
    assert_no_alloc::assert_no_alloc(|| scheduler.update_graph());
    for _ in 0..3 {
        assert!(retired_rx.pop().is_ok());
    }
    assert!(retired_rx.pop().is_err());
}
