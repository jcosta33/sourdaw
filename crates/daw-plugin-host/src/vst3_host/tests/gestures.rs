use crate::traits::HostParameterUpdate;
use crate::vst3_host::gestures::{overwrite_seam, ParameterGestureQueue};
use crate::vst3_host::{MAX_PARAMETER_GESTURES, SLOT_READY, SLOT_WRITING};
use std::sync::atomic::Ordering;
use vst3::Steinberg::Vst::{ParamID, ParamValue};

fn waiting(queue: &ParameterGestureQueue) -> Vec<(ParamID, ParamValue)> {
    let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
    let count = queue.peek(&mut out);
    out[..count]
        .iter()
        .map(|update| (update.param_id, update.value))
        .collect()
}

#[test]
fn a_peek_leaves_every_value_waiting_and_a_settle_clears_what_was_delivered() {
    let queue = ParameterGestureQueue::new();
    queue.record(7, 0.25);
    queue.record(3, 0.5);

    assert_eq!(waiting(&queue), [(3, 0.5), (7, 0.25)]);
    assert_eq!(
        waiting(&queue),
        [(3, 0.5), (7, 0.25)],
        "a peek takes nothing"
    );

    queue.settle(7, 0.25);
    assert_eq!(waiting(&queue), [(3, 0.5)]);
}

#[test]
fn a_settle_keeps_a_value_recorded_after_the_peek() {
    let queue = ParameterGestureQueue::new();
    queue.record(7, 0.25);
    let _ = waiting(&queue);

    queue.record(7, 0.8);
    queue.settle(7, 0.25);

    assert_eq!(waiting(&queue), [(7, 0.8)], "the newer edit is not lost");
}

#[test]
fn a_discard_drops_every_waiting_value_and_keeps_a_later_record() {
    let queue = ParameterGestureQueue::new();
    queue.record(7, 0.25);
    queue.record(3, 0.5);
    let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];

    queue.discard_waiting();

    assert_eq!(queue.drain(&mut out), 0, "a discarded value was delivered");

    queue.record(7, 0.8);
    assert_eq!(queue.drain(&mut out), 1);
    assert_eq!((out[0].param_id, out[0].value), (7, 0.8));
}

const EDITED: ParamID = 7;
const RECLAIMING: ParamID = 3;

fn drain_then_reclaim_for_another_parameter(queue: &ParameterGestureQueue) {
    let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
    assert_eq!(queue.drain(&mut out), 1);
    queue.record(RECLAIMING, 0.5);
}

fn discard_then_reclaim_for_another_parameter(queue: &ParameterGestureQueue) {
    queue.discard_waiting();
    queue.record(RECLAIMING, 0.5);
}

#[test]
fn an_overwrite_leaves_a_slot_a_drain_handed_to_another_parameter() {
    let queue = ParameterGestureQueue::new();
    queue.record(EDITED, 0.25);

    overwrite_seam::arm(drain_then_reclaim_for_another_parameter);
    queue.record(EDITED, 0.75);

    assert_eq!(
        waiting(&queue),
        [(RECLAIMING, 0.5), (EDITED, 0.75)],
        "the reclaimed parameter keeps its value and the edit lands in its own slot"
    );
}

#[test]
fn an_overwrite_leaves_a_slot_a_discard_handed_to_another_parameter() {
    let queue = ParameterGestureQueue::new();
    queue.record(EDITED, 0.25);

    overwrite_seam::arm(discard_then_reclaim_for_another_parameter);
    queue.record(EDITED, 0.75);

    assert_eq!(
        waiting(&queue),
        [(RECLAIMING, 0.5), (EDITED, 0.75)],
        "the reclaimed parameter keeps its value and the edit lands in its own slot"
    );
}

/// Holds slot 0 — the first slot `record(EDITED, _)` takes — the way a
/// concurrent overwrite or a drain mid-claim does, so the next record for
/// the same parameter cannot match it and opens a second slot.
fn record_past_a_held_slot(queue: &ParameterGestureQueue, value: ParamValue) {
    queue.slots[0].state.store(SLOT_WRITING, Ordering::Release);
    queue.record(EDITED, value);
    queue.slots[0].state.store(SLOT_READY, Ordering::Release);
}

fn drained_pairs(queue: &ParameterGestureQueue) -> Vec<(ParamID, ParamValue)> {
    let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
    let count = queue.drain(&mut out);
    out[..count]
        .iter()
        .map(|update| (update.param_id, update.value))
        .collect()
}

#[test]
fn a_drain_delivers_one_update_per_parameter_when_a_record_raced_past_a_held_slot() {
    let queue = ParameterGestureQueue::new();
    queue.record(EDITED, 0.25);
    record_past_a_held_slot(&queue, 0.75);

    assert_eq!(drained_pairs(&queue), [(EDITED, 0.75)]);
}

#[test]
fn a_drain_delivers_the_newest_value_when_it_landed_in_the_earlier_slot() {
    let queue = ParameterGestureQueue::new();
    queue.record(EDITED, 0.25);
    record_past_a_held_slot(&queue, 0.5);
    // Overwrites the first ready slot for the parameter: slot 0, ahead of
    // the slot that holds the older 0.5.
    queue.record(EDITED, 0.75);

    assert_eq!(drained_pairs(&queue), [(EDITED, 0.75)]);
}

#[test]
fn a_settle_of_a_peeked_duplicate_leaves_nothing_waiting() {
    let queue = ParameterGestureQueue::new();
    queue.record(EDITED, 0.25);
    record_past_a_held_slot(&queue, 0.75);
    queue.record(RECLAIMING, 0.5);

    let mut out = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
    let peeked = queue.peek(&mut out);
    let delivered: Vec<_> = out[..peeked]
        .iter()
        .map(|update| (update.param_id, update.value))
        .collect();
    assert_eq!(delivered, [(RECLAIMING, 0.5), (EDITED, 0.75)]);

    for update in &out[..peeked] {
        queue.settle(update.param_id, update.value);
    }

    assert_eq!(waiting(&queue), [], "a superseded value is never delivered");
}
