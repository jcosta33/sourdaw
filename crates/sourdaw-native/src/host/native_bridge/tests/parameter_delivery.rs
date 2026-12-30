//! Audio-thread parameter delivery through the hosted runtime and slot.

use super::support::*;
use super::*;

/// The scheduler lands a stamped automation write on the audio thread, so
/// the write has to reach the plugin without the control path's lock. It
/// must arrive on the very next process call: queued a block late, the
/// parameter moves after the audio it was written for.
#[test]
fn an_audio_thread_parameter_write_reaches_the_next_process() {
    let (mut slot, _shared, processed) = process_recording_slot();

    assert!(slot.apply_parameter_on_audio_thread(3, 0.75, 0));
    render_one_block(&mut slot);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(3, 0.75, 0)]]
    );
}

/// Two producers now write the same queue. A parameter the user is holding
/// and an automation lane writing the same id at the head of one process
/// call must reach the plugin as one value — the later of the two — rather
/// than as two updates the plugin applies in whatever order the slots
/// happen to sit in.
#[test]
fn an_audio_thread_write_coalesces_with_a_control_write_by_sequence() {
    let (mut slot, shared, processed) = process_recording_slot();

    shared
        .enqueue_parameter(3, 0.1)
        .expect("the pending queue has room");
    assert!(slot.apply_parameter_on_audio_thread(3, 0.9, 0));
    render_one_block(&mut slot);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(3, 0.9, 0)]]
    );
}

/// The engine's offset travels with the write into the update the runtime
/// is handed, and a UI edit queued beside the automation stays at the head
/// of the block. Several automation points for one parameter all reach the
/// plugin, in sample order, in the one process call they were queued for.
#[test]
fn an_audio_thread_write_reaches_the_plugin_at_its_sample_offset() {
    let (mut slot, shared, processed) = process_recording_slot();

    assert!(slot.apply_parameter_on_audio_thread(4, 0.2, 10));
    assert!(slot.apply_parameter_on_audio_thread(4, 0.8, 200));
    shared
        .enqueue_parameter(9, 0.5)
        .expect("the pending queue has room");
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(9, 0.5, 0), (4, 0.2, 10), (4, 0.8, 200)]]
    );
}

/// A block the plugin is not handed leaves its writes queued, and the
/// offsets they carry name samples of a block that has passed. They are
/// delivered late, at the head of the next block the plugin receives, and
/// ahead of that block's own points — never sorted in among them as if
/// they were still on time.
#[test]
fn a_write_queued_for_an_unserved_block_lands_at_the_head_of_the_next() {
    let (mut slot, shared, processed) = process_recording_slot();

    assert!(slot.apply_parameter_on_audio_thread(4, 0.2, 200));
    let control = shared
        .try_claim_control()
        .expect("an idle seam can be claimed");
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);
    drop(control);

    assert!(slot.apply_parameter_on_audio_thread(4, 0.8, 100));
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(4, 0.2, 0), (4, 0.8, 100)]],
        "the unserved block's write arrives once, at the head, ahead of the \
         next block's own point"
    );
}

/// Every late point of one parameter lands at the same sample, so they are
/// one write: the queue folds them into the latest on the restamp rather
/// than holding a slot each until the next served block. Held, the points
/// of a ramp from consecutive unserved blocks would fill the queue and the
/// newest writes of that ramp would be the ones refused.
#[test]
fn late_points_of_one_parameter_do_not_hold_a_slot_each() {
    let (mut slot, shared, processed) = process_recording_slot();

    for offset in 1..=PENDING_PARAMETER_CAPACITY as u32 {
        assert!(slot.apply_parameter_on_audio_thread(4, f64::from(offset) / 100.0, offset));
    }
    let control = shared
        .try_claim_control()
        .expect("an idle seam can be claimed");
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);
    drop(control);

    assert!(
        slot.apply_parameter_on_audio_thread(4, 0.99, 5),
        "the unserved block's points hold one slot, so the next write has room"
    );
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(4, 0.64, 0), (4, 0.99, 5)]],
        "the late points arrive as their last value at the head, ahead of \
         the next block's own point"
    );
}

/// A write another thread holds mid-claim when the unserved block ends is
/// still late: the audio thread cannot rewrite a slot it does not own, so
/// lateness is a fact of the write's sequence, not of the slot's offset.
/// Mutation: restamp only the slots the audio thread manages to claim —
/// the write drains at offset 200 of the next block.
#[test]
fn a_late_write_whose_slot_another_thread_holds_still_lands_at_the_head() {
    let (mut slot, shared, processed) = process_recording_slot();
    let queue = &shared.pending_parameters;

    assert!(slot.apply_parameter_on_audio_thread(4, 0.2, 200));
    // Another thread's claim on the slot, as `coalesce` takes one.
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_WRITING, Ordering::Release);
    let control = shared
        .try_claim_control()
        .expect("an idle seam can be claimed");
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);
    drop(control);
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);

    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(4, 0.2, 0)]]
    );
}

/// A served block's drain takes only published slots; a write whose slot
/// another thread holds mid-claim stays queued, and it was issued before
/// that block ended, so the next block delivers it at the head, ahead of
/// its own newer points, rather than at its old offset behind them.
/// Mutation: drop the drain's post-drain advance of `late_through` — the
/// next block delivers `[(4, 0.8, 10), (4, 0.2, 200)]` and ends on 0.2.
#[test]
fn a_write_a_served_drain_skipped_is_late_for_the_next_block() {
    let (mut slot, shared, processed) = process_recording_slot();
    let queue = &shared.pending_parameters;

    assert!(slot.apply_parameter_on_audio_thread(4, 0.2, 200));
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_WRITING, Ordering::Release);
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);
    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![Vec::new()],
        "the held slot is not taken by the served block"
    );
    queue.slots[0]
        .state
        .store(PENDING_PARAMETER_READY, Ordering::Release);

    assert!(slot.apply_parameter_on_audio_thread(4, 0.8, 10));
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![Vec::new(), vec![(4, 0.2, 0), (4, 0.8, 10)]]
    );
}

/// A late slot holds the head of the next block, so a write for that
/// block's own sample 200 is a separate point, and one for the head folds
/// into the late write by sequence.
#[test]
fn a_new_write_never_folds_into_a_late_slot_at_a_different_sample() {
    let (mut slot, shared, processed) = process_recording_slot();

    assert!(slot.apply_parameter_on_audio_thread(4, 0.2, 200));
    let control = shared
        .try_claim_control()
        .expect("an idle seam can be claimed");
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);
    drop(control);
    assert!(slot.apply_parameter_on_audio_thread(4, 0.8, 200));
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);

    let control = shared
        .try_claim_control()
        .expect("an idle seam can be claimed");
    assert!(slot.apply_parameter_on_audio_thread(4, 0.3, 200));
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);
    drop(control);
    assert!(slot.apply_parameter_on_audio_thread(4, 0.9, 0));
    slot.process_audio(&mut [0.0f32; 256], &mut [0.0f32; 256], 256);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(4, 0.2, 0), (4, 0.8, 200)], vec![(4, 0.9, 0)]],
        "a write at 200 keeps its own sample beside the late one, and a \
         newer write at the head replaces a late one"
    );
}

/// A slot republished for another parameter between `coalesce`'s unclaimed
/// pre-check and its claim must keep its own value: the claim re-reads the
/// parameter. Mutation: drop the re-check — Q's pending value is
/// overwritten with P's.
#[test]
fn a_fold_claim_on_a_slot_holding_another_parameter_leaves_it_alone() {
    let queue = PendingParameterQueue::new();
    assert!(queue.enqueue(8, 0.25, 0).is_ok());

    // `coalesce` for parameter 7 found slot 0 holding 7 and claims it, but
    // the slot now holds 8: the claim itself has to notice.
    let late_through = queue.late_through.load(Ordering::Acquire);
    let folded = PendingParameterQueue::fold_into_ready_slot(
        &queue.slots[0],
        7,
        0,
        0.9f64.to_bits(),
        queue.next_sequence.fetch_add(1, Ordering::Relaxed),
        late_through,
    );

    assert!(!folded);
    let mut drained = [PendingParameterUpdate::default(); PENDING_PARAMETER_CAPACITY];
    assert_eq!(queue.drain(&mut drained), 1);
    assert_eq!(
        drained[0],
        PendingParameterUpdate {
            param_id: 8,
            value: 0.25,
            sample_offset: 0,
        }
    );
}

/// Both instrument paths owe their late parameter writes the same head
/// delivery as the effect path, one slot per parameter: a block the
/// instrument is not handed is followed by a block that receives every
/// late point of a parameter as one write at sample 0.
/// Mutation: delete the `mark_pending_late` call of `process_with_events`.
#[test]
fn an_unserved_instrument_block_delivers_its_late_parameter_writes_at_the_head() {
    let (mut slot, shared, processed) = process_recording_slot();
    let render = |slot: &mut HostedPluginSlot<ProcessRecordingPlugin>| {
        slot.process_with_events(
            &mut [0.0f32; 256],
            &mut [0.0f32; 256],
            256,
            &[],
            &TransportState::default(),
        );
    };

    for offset in 1..=PENDING_PARAMETER_CAPACITY as u32 {
        assert!(slot.apply_parameter_on_audio_thread(4, f64::from(offset) / 100.0, offset));
    }
    let control = shared
        .try_claim_control()
        .expect("an idle seam can be claimed");
    render(&mut slot);
    drop(control);

    assert!(
        slot.apply_parameter_on_audio_thread(4, 0.99, 5),
        "the unserved block's points hold one slot, so the next write has room"
    );
    render(&mut slot);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![vec![(4, 0.64, 0), (4, 0.99, 5)]]
    );
}

/// A non-finite value is refused before it can occupy a slot. A `NaN` handed
/// to a plugin is a parameter the host can never move back, and the queue
/// would carry it as readily as any other bit pattern.
#[test]
fn an_audio_thread_write_refuses_a_non_finite_value() {
    let (mut slot, _shared, processed) = process_recording_slot();

    assert!(!slot.apply_parameter_on_audio_thread(3, f64::NAN, 0));
    render_one_block(&mut slot);

    assert_eq!(
        *processed.lock().expect("the process log"),
        vec![Vec::new()],
        "the refused write reached neither the queue nor the plugin"
    );
}

#[test]
fn touch_takes_over_a_write_retained_by_an_unserved_hosted_block() {
    let (mut slot, shared, processed) = process_recording_slot();
    assert!(slot.apply_parameter_on_audio_thread(4, 0.1, 200));
    shared
        .enqueue_parameter(9, 0.5)
        .expect("live write admitted");
    assert!(slot.apply_parameter_on_audio_thread(8, 0.8, 100));
    let control = shared.try_claim_control().expect("idle seam");
    slot.process_audio(&mut [0.0; 256], &mut [0.0; 256], 256);
    assert!(!slot.acquire_parameter_on_audio_thread(4, 0.7));
    drop(control);
    assert!(slot.acquire_parameter_on_audio_thread(4, 0.7));
    render_one_block(&mut slot);
    assert_eq!(
        *processed.lock().expect("process log"),
        vec![vec![(9, 0.5, 0), (8, 0.8, 0), (4, 0.7, 0),]]
    );
}

#[test]
fn an_unserved_touch_refuses_before_mutating_selected_or_neighboring_pending_writes() {
    let (mut slot, shared, processed) = process_recording_slot();
    assert!(slot.apply_parameter_on_audio_thread(4, 0.1, 2));
    shared
        .enqueue_parameter(4, 0.2)
        .expect("selected live write");
    shared
        .enqueue_parameter(9, 0.5)
        .expect("neighbor live write");
    assert!(slot.apply_parameter_on_audio_thread(8, 0.8, 3));
    shared
        .with_control(Duration::from_millis(50), |plugin| {
            plugin.set_touch_ready(false);
            Ok::<_, String>(())
        })
        .expect("idle control visit");
    let sequence = shared
        .pending_parameters
        .next_sequence
        .load(Ordering::Acquire);

    assert!(!slot.acquire_parameter_on_audio_thread(4, 0.7));
    assert!(!slot.write_live_parameter_on_audio_thread(4, 0.9));
    assert!(!slot.acquire_parameter_on_audio_thread(9, 0.6));
    assert!(!slot.write_live_parameter_on_audio_thread(9, 0.6));
    assert_eq!(
        shared
            .pending_parameters
            .next_sequence
            .load(Ordering::Acquire),
        sequence
    );

    shared
        .with_control(Duration::from_millis(50), |plugin| {
            plugin.set_touch_ready(true);
            Ok::<_, String>(())
        })
        .expect("idle control visit");
    render_one_block(&mut slot);
    assert_eq!(
        *processed.lock().expect("process log"),
        vec![vec![(4, 0.2, 0), (9, 0.5, 0), (4, 0.1, 2), (8, 0.8, 3)]]
    );

    assert!(slot.acquire_parameter_on_audio_thread(4, 0.7));
    assert!(slot.write_live_parameter_on_audio_thread(4, 0.9));
    render_one_block(&mut slot);
    assert_eq!(processed.lock().expect("process log")[1], vec![(4, 0.9, 0)]);
}
