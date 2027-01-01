//! Drain tests: published edits, hint gating, gesture spans and lossy drains.

use super::support::*;
use super::*;

/// The whole point of the thread: an edit the plugin made on its own reaches
/// the renderer without anyone asking for it.
#[test]
fn a_tick_publishes_the_edit_the_plugin_pushed() {
    let _guard = hint_guard();
    let (engine_plugins, queue, _runtime) = instance_map(fixture_wrapper());
    let sink = RecordingEventSink::default();

    assert!(queue.push(PluginParameterEvent::value(3, 0.25)));
    tick(&engine_plugins, &sink);

    assert_eq!(
        sink.events(),
        vec![(
            PLUGIN_PARAMETER_EVENTS_EVENT.to_string(),
            serde_json::json!({
                "instance_id": "inst-1",
                "generation": queue.generation(),
                "events": [{ "param_id": 3, "kind": "value", "value": 0.25 }],
            }),
        )]
    );
}

/// The hint is what keeps an idle session free: without the gate every tick
/// would take the instance map sixty times a second for nothing.
#[test]
fn a_tick_with_no_hint_raised_takes_nothing_and_publishes_nothing() {
    let _guard = hint_guard();
    let (engine_plugins, queue, _runtime) = instance_map(fixture_wrapper());
    let sink = RecordingEventSink::default();

    assert!(queue.push(PluginParameterEvent::value(3, 0.25)));
    take_pending_parameter_events_signal();
    tick(&engine_plugins, &sink);

    assert_eq!(
        sink.events(),
        Vec::new(),
        "a tick that found no hint must not have drained the queue behind it"
    );
}

/// A gesture opens in one block and closes in a later one. Without the
/// carried-over set the second drain would see a close with no open and drop
/// it, leaving the renderer's lane held in write mode for good.
#[test]
fn a_gesture_that_spans_two_drains_closes_on_the_second() {
    let _guard = hint_guard();
    let queue = PluginParameterEventQueue::default();
    let mut open = HashSet::new();

    queue.push(PluginParameterEvent::gesture_begin(9));
    let first = drain_instance(&queue, &mut open);
    queue.push(PluginParameterEvent::gesture_end(9));
    let second = drain_instance(&queue, &mut open);

    assert_eq!(first.events, vec![PluginParameterEvent::gesture_begin(9)]);
    assert_eq!(
        second.events,
        vec![PluginParameterEvent::gesture_end(9)],
        "the close must survive the drain boundary its open fell on the other side of"
    );
    assert!(open.is_empty());
}

/// Loss is exactly the case where the host can no longer vouch for a
/// gesture, and an unreleased touch holds an automation lane in write mode
/// forever. The drain closes what it cannot account for.
#[test]
fn a_lossy_drain_closes_the_gesture_it_can_no_longer_vouch_for() {
    let _guard = hint_guard();
    let queue = PluginParameterEventQueue::with_capacity(1);
    let mut open = HashSet::new();

    assert!(queue.push(PluginParameterEvent::gesture_begin(9)));
    assert!(!queue.push(PluginParameterEvent::value(9, 0.5)));

    let batch = drain_instance(&queue, &mut open);

    assert_eq!(batch.dropped, 1);
    assert_eq!(
        batch.events,
        vec![
            PluginParameterEvent::gesture_begin(9),
            PluginParameterEvent::gesture_cancel(9),
        ]
    );
    assert!(open.is_empty());
}
