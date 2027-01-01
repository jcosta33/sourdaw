//! Single-thread queue and processor-lane behavior.

use super::support::drained;
use crate::parameter_events::{
    take_pending_parameter_events_signal, PluginParameterEvent, PluginParameterEventQueue,
};

#[test]
fn a_pushed_event_is_drained_back_unchanged() {
    let queue = PluginParameterEventQueue::default();

    assert!(queue.push(PluginParameterEvent::value(7, 0.25)));

    assert_eq!(drained(&queue), vec![PluginParameterEvent::value(7, 0.25)]);
}

/// Order is the payload: a gesture boundary only means anything relative to
/// the values between it and its partner, so a queue that coalesced or
/// reordered would destroy exactly the fact this path exists to carry.
#[test]
fn events_drain_in_the_order_the_plugin_produced_them() {
    let queue = PluginParameterEventQueue::default();

    queue.push(PluginParameterEvent::gesture_begin(3));
    queue.push(PluginParameterEvent::value(3, 0.1));
    queue.push(PluginParameterEvent::value(3, 0.9));
    queue.push(PluginParameterEvent::gesture_end(3));

    assert_eq!(
        drained(&queue),
        vec![
            PluginParameterEvent::gesture_begin(3),
            PluginParameterEvent::value(3, 0.1),
            PluginParameterEvent::value(3, 0.9),
            PluginParameterEvent::gesture_end(3),
        ]
    );
}

#[test]
fn a_drain_clears_the_queue() {
    let queue = PluginParameterEventQueue::default();
    queue.push(PluginParameterEvent::value(1, 0.5));

    drained(&queue);

    assert!(!queue.has_pending());
    assert!(drained(&queue).is_empty());
}

/// The producer is the audio thread and it may not wait, so the only answer
/// to a full queue is a refusal it counts. The count is what tells the
/// consumer its stream went lossy.
#[test]
fn a_full_queue_refuses_and_counts_rather_than_overwriting() {
    let queue = PluginParameterEventQueue::with_capacity(4);

    for step in 0..4u32 {
        assert!(queue.push(PluginParameterEvent::value(step, f64::from(step))));
    }
    assert!(!queue.push(PluginParameterEvent::value(99, 1.0)));
    assert!(!queue.push(PluginParameterEvent::value(98, 1.0)));

    assert_eq!(queue.take_dropped(), 2);
    assert_eq!(
        drained(&queue),
        (0..4u32)
            .map(|step| PluginParameterEvent::value(step, f64::from(step)))
            .collect::<Vec<_>>(),
        "the events already accepted survive an overflow untouched"
    );
}

#[test]
fn taking_the_drop_count_clears_it() {
    let queue = PluginParameterEventQueue::with_capacity(1);
    queue.push(PluginParameterEvent::value(0, 0.0));
    queue.push(PluginParameterEvent::value(1, 1.0));

    assert_eq!(queue.take_dropped(), 1);
    assert_eq!(queue.take_dropped(), 0);
}

/// A drain frees the slots it took, or one busy block would retire the queue
/// for the rest of the session.
#[test]
fn draining_makes_room_for_the_next_block() {
    let queue = PluginParameterEventQueue::with_capacity(2);
    queue.push(PluginParameterEvent::value(0, 0.0));
    queue.push(PluginParameterEvent::value(1, 1.0));
    assert!(!queue.push(PluginParameterEvent::value(2, 2.0)));

    drained(&queue);

    assert!(queue.push(PluginParameterEvent::value(2, 2.0)));
    assert_eq!(drained(&queue), vec![PluginParameterEvent::value(2, 2.0)]);
}

#[test]
fn a_refused_push_still_reports_pending_work_from_the_events_it_could_not_take() {
    let queue = PluginParameterEventQueue::with_capacity(1);
    queue.push(PluginParameterEvent::value(0, 0.0));
    take_pending_parameter_events_signal();

    assert!(!queue.push(PluginParameterEvent::value(1, 0.0)));

    assert_eq!(
        queue.take_dropped(),
        1,
        "the drop is recorded even though no signal was raised for it"
    );
}

#[test]
fn capacity_one_mpsc_and_processor_rings_wrap_across_drains() {
    let (queue, mut processor_producer) = PluginParameterEventQueue::with_processor_producer(1);

    for step in 0..5u32 {
        assert!(queue.push(PluginParameterEvent::value(step, f64::from(step))));
        assert!(!queue.push(PluginParameterEvent::value(99, 99.0)));
        assert!(processor_producer.push(PluginParameterEvent::value(
            100 + step,
            f64::from(step) + 0.5,
        )));
        assert!(!processor_producer.push(PluginParameterEvent::value(199, 199.0)));
        assert_eq!(queue.take_dropped(), 2);

        let mut out = Vec::new();
        queue.drain(&mut out);
        assert_eq!(
            out,
            vec![
                PluginParameterEvent::value(step, f64::from(step)),
                PluginParameterEvent::value(100 + step, f64::from(step) + 0.5),
            ]
        );
        assert!(!queue.has_pending());
    }
}

#[test]
fn processor_report_producer_pushes_drain_after_edits_in_order() {
    let (queue, mut processor_producer) =
        PluginParameterEventQueue::default_with_processor_producer();
    queue.push(PluginParameterEvent::gesture_begin(1));
    queue.push(PluginParameterEvent::value(1, 0.5));
    processor_producer.push(PluginParameterEvent::value(1, 0.8));
    queue.push(PluginParameterEvent::gesture_end(1));

    let mut out = Vec::new();
    queue.drain(&mut out);

    assert_eq!(
        out,
        vec![
            PluginParameterEvent::gesture_begin(1),
            PluginParameterEvent::value(1, 0.5),
            PluginParameterEvent::gesture_end(1),
            PluginParameterEvent::value(1, 0.8),
        ]
    );
}
