//! Off-thread commit drain, mirror push retry and retired-engine handoff.

use super::support::*;
use super::*;

/// The drain completes a handed-off take off the RT thread: SampleData
/// built with the right frames/content, engine mirror commands queued,
/// emptied buffers recycled.
#[test]
fn drain_completes_commit_off_thread() {
    let (mut instance, mut commit_tx, mut recycle_rx, mut cmd_rx) = instance_with_rings();
    let frames = 512;
    commit_tx
        .push(PendingRecordingCommit {
            left: vec![0.5f32; frames],
            right: vec![0.25f32; frames],
            sample_rate: 48_000,
            target_pad: 3,
        })
        .unwrap();

    drain_pending_recording_commits(&mut instance);

    // Command-side sample map holds the take with exact content.
    let sample = instance.samples.get(&1).expect("take registered");
    assert_eq!(sample.meta.frame_count as usize, frames);
    assert!(sample.left.iter().all(|&s| (s - 0.5).abs() < 1.0e-6));
    assert!(sample.right.iter().all(|&s| (s - 0.25).abs() < 1.0e-6));
    assert_eq!(instance.next_sample_id, 2);

    // Engine mirror commands were queued (AddSample then
    // AssignRecordedSample); the engine consumes these on the audio thread.
    let mut mirrored = Vec::new();
    while let Ok(cmd) = cmd_rx.pop() {
        mirrored.push(cmd);
    }
    assert_eq!(mirrored.len(), 2);
    assert!(matches!(
        mirrored[0],
        CrumbsCommand::AddSample { id: 1, .. }
    ));
    assert!(matches!(
        mirrored[1],
        CrumbsCommand::AssignRecordedSample {
            pad_index: 3,
            sample_id: 1
        }
    ));
    assert!(instance.pending_mirror.is_empty());

    // Emptied buffers with their capacity intact came back for reuse.
    let (buf_left, buf_right) = recycle_rx.pop().expect("buffers recycled");
    assert!(buf_left.is_empty());
    assert!(buf_right.is_empty());
    assert_eq!(buf_left.capacity(), frames);
    assert_eq!(buf_right.capacity(), frames);
}

/// PR #579 review (non-blocking): a mirror push that hits a full
/// command ring must be parked and retried — not silently dropped.
#[test]
fn drain_retries_mirror_pushes_after_ring_full() {
    let (mut instance, mut commit_tx, _recycle_rx, mut cmd_rx) = instance_with_rings();

    // Saturate the command ring (capacity 8 in the helper).
    fill_command_ring(&mut instance);
    commit_tx
        .push(PendingRecordingCommit {
            left: vec![0.5f32; 64],
            right: vec![0.5f32; 64],
            sample_rate: 48_000,
            target_pad: 3,
        })
        .unwrap();

    drain_pending_recording_commits(&mut instance);
    assert_eq!(
        instance.pending_mirror.len(),
        1,
        "a full command ring must park the mirror, not drop it"
    );
    assert!(
        instance.samples.contains_key(&1),
        "the take is registered command-side even while the mirror waits"
    );

    // Still full: the parked entry waits without churn.
    drain_pending_recording_commits(&mut instance);
    assert_eq!(instance.pending_mirror.len(), 1);

    // Free the ring (as the audio thread would) and re-drain: the
    // parked mirror is delivered.
    while cmd_rx.pop().is_ok() {}
    drain_pending_recording_commits(&mut instance);
    assert!(
        instance.pending_mirror.is_empty(),
        "parked mirror must be delivered once the ring drains"
    );
    let mut saw_add = false;
    let mut saw_active = false;
    while let Ok(cmd) = cmd_rx.pop() {
        match cmd {
            CrumbsCommand::AddSample { id: 1, .. } => saw_add = true,
            CrumbsCommand::AssignRecordedSample {
                pad_index: 3,
                sample_id: 1,
            } => saw_active = true,
            _ => {}
        }
    }
    assert!(saw_add && saw_active);
}

/// Detaching replaces the slot, and the commit ring's command side goes
/// with it. A take the audio thread had already handed off is the
/// musician's performance, so it must land in the command-side sample map
/// before the ring holding it is dropped.
#[test]
fn detaching_a_retired_engine_keeps_a_take_the_audio_thread_handed_off() {
    let state = CrumbsState::default();
    let (instance, mut commit_tx, _recycle_rx, _cmd_rx) = instance_with_rings();
    state
        .instances
        .lock()
        .expect("crumbs state lock should be available")
        .insert("instance-1".to_string(), instance);
    commit_tx
        .push(PendingRecordingCommit {
            left: vec![0.5f32; 256],
            right: vec![0.25f32; 256],
            sample_rate: 48_000,
            target_pad: 0,
        })
        .expect("the commit ring takes the handoff");

    let work = detach_from_retired_engine(&state);
    let _retained = finish_detached_crumbs(work, &state);

    let instances = state
        .instances
        .lock()
        .expect("crumbs state lock should be available");
    let instance = instances.get("instance-1").expect("the instance survives");
    assert!(
        matches!(instance.engine_slot, CrumbsEngineSlot::Dormant(_)),
        "the instance must end dormant, which is what the next batch re-registers from"
    );
    let take = instance
        .samples
        .get(&1)
        .expect("the handed-off take must survive the slot the retire replaced");
    assert_eq!(take.meta.frame_count as usize, 256);
    assert!(take.left.iter().all(|&frame| (frame - 0.5).abs() < 1.0e-6));
    assert!(take
        .right
        .iter()
        .all(|&frame| (frame - 0.25).abs() < 1.0e-6));
}

/// A take the drain parks in `pending_mirror` — because the ring it would
/// mirror onto is full — must not survive the detach that follows it.
/// `pending_mirror` is a field of the instance, not of the slot the ring
/// belongs to, so a naive detach would carry the parked selection into
/// the replacement engine and reassert it there, even though the panel
/// never asked that attach for it. The take itself is not at risk either
/// way, because the drain lands it in `samples` before it ever tries the
/// ring.
#[test]
fn detaching_a_retired_engine_clears_a_mirror_the_drain_parked() {
    let state = CrumbsState::default();
    let (mut instance, mut commit_tx, _recycle_rx, _cmd_rx) = instance_with_rings();
    fill_command_ring(&mut instance);
    commit_tx
        .push(PendingRecordingCommit {
            left: vec![0.5f32; 256],
            right: vec![0.25f32; 256],
            sample_rate: 48_000,
            target_pad: 0,
        })
        .expect("the commit ring takes the handoff");
    state
        .instances
        .lock()
        .expect("crumbs state lock should be available")
        .insert("instance-1".to_string(), instance);

    let work = detach_from_retired_engine(&state);
    let _retained = finish_detached_crumbs(work, &state);

    let instances = state
        .instances
        .lock()
        .expect("crumbs state lock should be available");
    let instance = instances.get("instance-1").expect("the instance survives");
    assert!(
        matches!(instance.engine_slot, CrumbsEngineSlot::Dormant(_)),
        "the instance must end dormant, which is what the next batch re-registers from"
    );
    let take = instance
        .samples
        .get(&1)
        .expect("the handed-off take must survive the slot the retire replaced");
    assert_eq!(take.meta.frame_count as usize, 256);
    assert!(
        instance.pending_mirror.is_empty(),
        "a mirror parked against the retired slot's ring must not carry a stale \
         selection into the replacement engine"
    );
}

/// A mirror is a pair. One free slot takes the AddSample and leaves the
/// selection refused, so the entry that carries it must survive to be
/// retried — dropping it strands the engine on the wrong active sample.
#[test]
fn a_deferred_mirror_keeps_its_entry_until_its_selection_lands() {
    let (mut instance, _commit_tx, _recycle_rx, mut cmd_rx) = instance_with_rings();
    let sample = Arc::new(SampleData::from_stereo(
        vec![0.25f32; 32],
        vec![0.25f32; 32],
        48_000,
    ));
    instance.pending_mirror.push(PendingSampleMirror {
        id: 7,
        data: Arc::clone(&sample),
        target_pad: None,
    });

    // One free slot: the AddSample lands and the selection is refused.
    fill_command_ring(&mut instance);
    cmd_rx
        .pop()
        .expect("the filled ring holds commands to free");

    drain_pending_recording_commits(&mut instance);
    assert_eq!(
        instance.pending_mirror.len(),
        1,
        "an entry whose selection the ring refused must stay parked"
    );

    // Two free slots: the pair lands whole and the entry retires.
    while cmd_rx.pop().is_ok() {}
    drain_pending_recording_commits(&mut instance);
    assert!(
        instance.pending_mirror.is_empty(),
        "a mirror whose pair landed retires"
    );
    let mut delivered = Vec::new();
    while let Ok(command) = cmd_rx.pop() {
        match command {
            CrumbsCommand::AddSample { id, .. } => delivered.push(format!("add {id}")),
            CrumbsCommand::SetActiveSample(id) => delivered.push(format!("select {id}")),
            _ => {}
        }
    }
    assert_eq!(
        delivered.last().map(String::as_str),
        Some("select 7"),
        "the mirror ends on the selection it carried"
    );
    assert_eq!(
        delivered[delivered.len() - 2].as_str(),
        "add 7",
        "the selection follows the sample it selects"
    );
}

/// A commit still in flight when the instance is destroyed is dropped
/// with the rings — no panic, no use-after-free surface.
#[test]
fn destroy_with_pending_commit_drops_take_cleanly() {
    let (instance, mut commit_tx, _recycle_rx, _cmd_rx) = instance_with_rings();
    commit_tx
        .push(PendingRecordingCommit {
            left: vec![0.5f32; 128],
            right: vec![0.5f32; 128],
            sample_rate: 48_000,
            target_pad: 0,
        })
        .unwrap();

    // Mirrors destroy_crumbs: the instance (and its ring endpoints) is
    // removed/dropped without draining.
    drop(instance);
}
