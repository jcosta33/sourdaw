//! Gesture pairing and empty-batch behavior for drained events.

use crate::parameter_events::{
    is_empty_batch, pair_gestures, PairedParameterEvents, PluginParameterEvent,
};

use std::collections::HashSet;

#[test]
fn pairing_keeps_a_well_formed_gesture_whole() {
    let mut open = HashSet::new();
    let batch = pair_gestures(
        &mut open,
        vec![
            PluginParameterEvent::gesture_begin(2),
            PluginParameterEvent::value(2, 0.4),
            PluginParameterEvent::gesture_end(2),
        ],
        0,
    );

    assert_eq!(
        batch.events,
        vec![
            PluginParameterEvent::gesture_begin(2),
            PluginParameterEvent::value(2, 0.4),
            PluginParameterEvent::gesture_end(2),
        ]
    );
    assert!(open.is_empty(), "a closed gesture leaves nothing open");
}

/// Defense in depth at the pairing boundary: even if a backend ever queued a
/// non-finite value event, pairing drops it so the IPC batch cannot be
/// discarded whole by the renderer along with its gesture boundaries.
#[test]
fn pairing_drops_non_finite_values_while_keeping_valid_values_and_gestures() {
    let mut open = HashSet::new();
    let batch = pair_gestures(
        &mut open,
        vec![
            PluginParameterEvent::gesture_begin(4),
            PluginParameterEvent::value(4, 0.2),
            PluginParameterEvent::value(4, f64::NAN),
            PluginParameterEvent::value(4, f64::INFINITY),
            PluginParameterEvent::value(4, f64::NEG_INFINITY),
            PluginParameterEvent::value(4, 0.6),
            PluginParameterEvent::gesture_end(4),
        ],
        0,
    );

    assert_eq!(
        batch.events,
        vec![
            PluginParameterEvent::gesture_begin(4),
            PluginParameterEvent::value(4, 0.2),
            PluginParameterEvent::value(4, 0.6),
            PluginParameterEvent::gesture_end(4),
        ]
    );
    assert_eq!(batch.dropped, 0);
    assert!(open.is_empty());

    let only_non_finite = pair_gestures(
        &mut open,
        vec![
            PluginParameterEvent::value(4, f64::NAN),
            PluginParameterEvent::value(4, f64::INFINITY),
        ],
        0,
    );
    assert!(is_empty_batch(&only_non_finite));
}

/// A gesture that spans two drains is still one gesture: the open set is
/// what carries it across, and a second begin must not re-open it.
#[test]
fn a_repeated_begin_for_an_open_gesture_is_dropped() {
    let mut open = HashSet::new();
    pair_gestures(&mut open, vec![PluginParameterEvent::gesture_begin(5)], 0);

    let batch = pair_gestures(
        &mut open,
        vec![
            PluginParameterEvent::gesture_begin(5),
            PluginParameterEvent::value(5, 0.2),
        ],
        0,
    );

    assert_eq!(batch.events, vec![PluginParameterEvent::value(5, 0.2)]);
    assert!(
        open.contains(&5),
        "the original gesture is still the open one"
    );
}

/// An end with no begin releases a touch nobody took — in latch mode that is
/// what ends a recording pass, so forwarding it would stop a pass the user
/// never stopped.
#[test]
fn an_end_with_no_open_gesture_is_dropped() {
    let mut open = HashSet::new();

    let batch = pair_gestures(&mut open, vec![PluginParameterEvent::gesture_end(9)], 0);

    assert!(batch.events.is_empty());
}

/// A dropped event can be a gesture end, and an unreleased touch holds its
/// lane in write mode for the rest of the instance's life. Closing early
/// costs the tail of one ride; not closing costs the lane.
#[test]
fn a_lossy_drain_closes_every_gesture_it_can_no_longer_vouch_for() {
    let mut open = HashSet::new();
    pair_gestures(
        &mut open,
        vec![
            PluginParameterEvent::gesture_begin(4),
            PluginParameterEvent::gesture_begin(1),
        ],
        0,
    );

    let batch = pair_gestures(&mut open, vec![PluginParameterEvent::value(4, 0.7)], 3);

    assert_eq!(
        batch.events,
        vec![
            PluginParameterEvent::value(4, 0.7),
            PluginParameterEvent::gesture_cancel(1),
            PluginParameterEvent::gesture_cancel(4),
        ],
        "the surviving values still publish, then every open gesture is closed in id order"
    );
    assert_eq!(batch.dropped, 3);
    assert!(open.is_empty());
}

#[test]
fn a_batch_with_neither_events_nor_drops_is_not_worth_publishing() {
    assert!(is_empty_batch(&PairedParameterEvents::default()));
    assert!(!is_empty_batch(&PairedParameterEvents {
        events: Vec::new(),
        dropped: 1,
    }));
}
