//! Rendered-block tests for this timeline subject.

// @generated-imports-begin
use rtrb::RingBuffer;

use super::support::*;
use crate::plugin_slot::TransportState;
use crate::scheduler::commands::protocol::GraphCommand;
use crate::scheduler::engine::AudioScheduler;
use crate::scheduler::tests::support::*;
use crate::timeline::AutomationEvent;
use crate::timeline::AutomationTarget;
use crate::timeline::AutomationWrite;
use crate::timeline::ClipPlayback;
use crate::timeline::RampShape;
use crate::timeline::TimelineClip;
use crate::timeline::TimelineTrack;
use crate::transport_map::LoopRegion;
// @generated-imports-end

#[test]
fn stopping_the_transport_drops_the_automation_window_the_stop_made_stale() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 16);
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(1),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 8,
            duration_frames: 0,
            value: 0.5,
            shape: RampShape::Step,
        }),
    });

    let (first, _) = harness.render(4);
    assert_eq!(first, vec![1.0; 4]);

    // Stopping at frame 4 holds every parameter and drops what each had
    // queued: the window was pushed ahead of a playhead that no longer
    // advances, and the control thread that owns the curve re-issues it.
    harness.send(GraphCommand::SetTransport(TransportState::default()));
    harness.playing();
    let (second, _) = harness.render(8);
    assert_eq!(
        second,
        vec![1.0; 8],
        "a change stamped past the stop must not fire on its own later"
    );
}

#[test]
fn a_locate_drops_the_automation_beyond_it_and_keeps_what_it_passed_over() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 16);
    for (at_frame, value) in [(4u64, 0.5_f32), (12, 0.25)] {
        harness.send(GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(1),
            write: AutomationWrite::Append(AutomationEvent {
                at_frame,
                duration_frames: 0,
                value,
                shape: RampShape::Step,
            }),
        });
    }

    harness.send(GraphCommand::SeekFrames(8));
    let (left, _) = harness.render(8);

    // The change the locate skipped lands and puts the fader on the curve
    // where the playhead now stands. The one beyond the locate is gone: it
    // belongs to the window the control thread pushed for the old position
    // and re-issues for the new one. Kept, frames 12 onward would drop to
    // 0.25 without anyone asking.
    assert_eq!(left, vec![0.5; 8]);
}

/// rtrb publishes per element, so a live block boundary can land while
/// only a prefix of a batch is visible. The fence must make that window
/// unobservable: until the whole batch is visible, the block renders the
/// pre-batch graph — never a new strip at its parameter defaults because
/// its frame-0 state write had not crossed yet.
#[test]
fn a_fenced_batch_with_a_split_visible_prefix_renders_the_pre_batch_graph() {
    let mut harness = Harness::new(32);
    harness.playing();

    // The batch: a track, its clip, and its frame-0 fader state (0.5).
    // Deliberately split: the fence, the track and the clip are visible,
    // the state write is not — the exact window where an unfenced drain
    // rendered the strip at the RampedParam default of 1.0.
    assert!(harness
        .command_tx
        .push(GraphCommand::BeginBatch { commands: 3 })
        .is_ok());
    assert!(harness
        .command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(1)))
        .is_ok());
    assert!(harness
        .command_tx
        .push(GraphCommand::AddClip(
            1,
            TimelineClip::new(
                9,
                vec![0.5; 64].into(),
                [].into(),
                placement(0, 0, 64),
                ClipPlayback::at_gain(1.0),
            ),
        ))
        .is_ok());

    harness.scheduler.update_graph();
    let (split, _) = harness.render(4);
    assert_eq!(
        split,
        vec![0.0; 4],
        "a partially visible batch must leave the pre-batch graph rendering"
    );
    assert_eq!(harness.scheduler.timeline().track_count(), 0);

    // The batch completes: everything applies together, and the strip is
    // first observable with its authored state, never with the default.
    assert!(harness
        .command_tx
        .push(GraphCommand::AutomateParam {
            target: AutomationTarget::TrackGain(1),
            write: AutomationWrite::Replace(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.5,
                shape: RampShape::Step,
            }),
        })
        .is_ok());
    harness.scheduler.update_graph();
    assert_eq!(harness.scheduler.timeline().track_count(), 1);

    // The frame-0 stamp is behind the playhead now; it resolves to its
    // end state, so the strip is first heard at its authored 0.5 fader.
    let (complete, _) = harness.render(4);
    assert_eq!(
        complete,
        vec![0.25; 4],
        "the post-batch graph renders the authored 0.5 material * 0.5 fader"
    );
}

/// Retirement backpressure used to suspend a drain mid-batch
/// (`flush_pending_retirement` returning early). It must now defer only
/// at batch boundaries: a batch whose worst-case retirements the ring
/// cannot absorb is deferred whole, and applies whole once the reclaimer
/// frees slots.
#[test]
fn retirement_backpressure_defers_a_fenced_batch_whole_at_its_boundary() {
    let (mut command_tx, command_rx) = RingBuffer::new(16);
    let (retired_tx, mut retired_rx) = RingBuffer::new(4);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

    // Occupy the retirement ring with two unreclaimed objects.
    for id in [1, 2] {
        command_tx
            .push(GraphCommand::AddTrack(TimelineTrack::new(id)))
            .unwrap();
        command_tx.push(GraphCommand::RemoveTrack(id)).unwrap();
    }
    scheduler.update_graph();
    assert_eq!(scheduler.timeline().track_count(), 0);

    // A three-command batch needs three retirement slots plus the
    // reserved shutdown slot; only two are free, so the batch defers
    // whole — the graph shows none of it.
    command_tx
        .push(GraphCommand::BeginBatch { commands: 3 })
        .unwrap();
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(7)))
        .unwrap();
    command_tx
        .push(GraphCommand::AddTrack(TimelineTrack::new(8)))
        .unwrap();
    command_tx.push(GraphCommand::RemoveTrack(8)).unwrap();
    scheduler.update_graph();
    assert_eq!(
        scheduler.timeline().track_count(),
        0,
        "a batch the retirement ring cannot absorb must not partially apply"
    );

    // The reclaimer catches up; the next drain applies the batch whole.
    while retired_rx.pop().is_ok() {}
    scheduler.update_graph();
    assert_eq!(scheduler.timeline().track_count(), 1);
    assert!(scheduler.timeline().track(7).is_some());
}

/// The tempo-ownership law: the graph transport owns playback state and
/// song position; tempo and time signature belong to the plugin-transport
/// path and survive a graph write untouched. Before this law a graph
/// set-transport assigned the whole state and reset a live session to the
/// 120 BPM 4/4 engine default.
#[test]
fn a_graph_transport_write_preserves_plugin_visible_tempo_and_time_signature() {
    let mut harness = Harness::new(16);
    harness.send(GraphCommand::SetTransport(TransportState {
        tempo: 174.0,
        time_sig_num: 7,
        time_sig_denom: 8,
        is_playing: true,
        song_pos_beats: 0.0,
        song_pos_seconds: 0.0,
    }));

    harness.send(GraphCommand::SetTransportPlayback {
        is_playing: true,
        song_pos_seconds: 10.0,
    });

    let transport = harness.scheduler.transport;
    assert_eq!(transport.tempo, 174.0);
    assert_eq!(transport.time_sig_num, 7);
    assert_eq!(transport.time_sig_denom, 8);
    assert!(transport.is_playing);
    assert_eq!(transport.song_pos_seconds, 10.0);
    // Beats re-derive from the tempo the write does not own: 10 s at
    // 174 BPM is exactly 29 quarter-note beats.
    assert_eq!(transport.song_pos_beats, 29.0);
}

/// A stop through the graph transport is still a stop: it holds every
/// mixer parameter and drops the automation window the stop made stale,
/// exactly as the plugin-transport stop does.
#[test]
fn a_graph_transport_stop_drops_the_automation_window_the_stop_made_stale() {
    let mut harness = Harness::new(32);
    harness.playing();
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 16);
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(1),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 8,
            duration_frames: 0,
            value: 0.5,
            shape: RampShape::Step,
        }),
    });

    let (first, _) = harness.render(4);
    assert_eq!(first, vec![1.0; 4]);

    harness.send(GraphCommand::SetTransportPlayback {
        is_playing: false,
        song_pos_seconds: 0.0,
    });
    harness.playing();
    let (second, _) = harness.render(8);
    assert_eq!(
        second,
        vec![1.0; 8],
        "a change stamped past the stop must not fire on its own later"
    );
}

/// The loop seam is closed on its own sample. Every frame of the region is
/// played exactly once per pass: a seam that dropped a frame would skip a
/// stamp, and one that doubled a frame would repeat the region's last.
#[test]
fn a_loop_wraps_on_the_region_boundary_without_dropping_or_doubling_a_frame() {
    const LOOP_START: u64 = 512;
    const LOOP_END: u64 = 1_536;
    const MATERIAL: usize = 4_096;

    let mut harness = Harness::new(32);
    track_with_frame_stamped_clip(&mut harness, 1, MATERIAL);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: LOOP_START,
        end_frame: LOOP_END,
    }));
    harness.playing();
    harness.send(GraphCommand::SeekFrames(LOOP_START));

    // One callback long enough to hold the seam and keep going past it.
    let (left, _right) = harness.render(1_536);

    let stamp_at = |frame: u64| (frame + 1) as f32;
    let expected: Vec<f32> = (LOOP_START..LOOP_END)
        .chain(LOOP_START..LOOP_START + 512)
        .map(stamp_at)
        .collect();
    assert_eq!(left, expected);

    // And the playhead stands where the last rendered frame left it, one
    // wrap later.
    let position = harness.scheduler.transport_position();
    assert_eq!(position.playhead_frame, LOOP_START + 512);
    assert_eq!(position.loop_wraps, 1);
}

/// A loop region the engine refuses to honour changes nothing: playback
/// runs straight through it. The floor exists to bound the seam split, so
/// a region under it must be inert rather than half-applied.
#[test]
fn a_loop_region_shorter_than_the_floor_plays_straight_through() {
    const MATERIAL: usize = 2_048;

    let mut harness = Harness::new(32);
    track_with_frame_stamped_clip(&mut harness, 1, MATERIAL);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: crate::transport_map::MIN_LOOP_FRAMES - 1,
    }));
    harness.playing();

    let (left, _right) = harness.render(1_024);

    let expected: Vec<f32> = (0..1_024u64).map(|frame| (frame + 1) as f32).collect();
    assert_eq!(left, expected);
    assert_eq!(harness.scheduler.transport_position().loop_wraps, 0);
}

/// A wrap keeps the automation the first pass never reached. The graph
/// holds a window rather than a curve, so a wrap that treated itself as a
/// locate would drop the whole region's queue and leave every later pass
/// running on the level the first pass ended on.
#[test]
fn a_loop_wrap_keeps_the_automation_the_first_pass_had_not_reached() {
    const LOOP_END: u64 = 1_024;

    let mut harness = Harness::new(32);
    track_with_constant_clip(&mut harness, 1, 9, 1.0, 4_096);
    harness.send(GraphCommand::SetLoopRegion(LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: LOOP_END,
    }));
    harness.playing();
    // Stamped inside the region and never reached on the first pass,
    // because that pass only renders as far as frame 512.
    harness.send(GraphCommand::AutomateParam {
        target: AutomationTarget::TrackGain(1),
        write: AutomationWrite::Append(AutomationEvent {
            at_frame: 768,
            duration_frames: 0,
            value: 0.25,
            shape: RampShape::Step,
        }),
    });

    let (first, _) = harness.render(512);
    assert_eq!(first, vec![1.0; 512]);

    // Second callback runs 512 → 1024, wraps, then 0 → 512 again. The
    // stamp at 768 falls inside it and must still be there.
    let (second, _) = harness.render(1_024);
    assert_eq!(second[0], 1.0, "before the stamp the gain is still unity");
    assert_eq!(second[256], 0.25, "the stamp at frame 768 landed");
    assert_eq!(
        second[512], 0.25,
        "and the level it set carries across the seam"
    );
    assert_eq!(harness.scheduler.transport_position().loop_wraps, 1);
}
