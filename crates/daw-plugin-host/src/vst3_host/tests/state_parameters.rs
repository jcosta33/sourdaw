use crate::parameter_events::PluginParameterEvent;
use crate::traits::HostParameterUpdate;
use crate::vst3_host::tests::support::{drained, observed_events};
use crate::vst3_host::{Vst3HostState, MAX_PARAMETER_GESTURES};

#[test]
fn a_non_finite_processor_value_reaches_neither_the_controller_nor_the_observers() {
    let (state, mut processor_reports) = Vst3HostState::with_processor_producer();

    for poison in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        state.record_processor_output(4, poison, true, &mut processor_reports);
    }

    let mut updates = [HostParameterUpdate::default(); MAX_PARAMETER_GESTURES];
    assert_eq!(state.drain_controller_updates(&mut updates), 0);
    assert!(observed_events(&state).is_empty());
}

/// The editor's thread and the audio thread report at the same time, each
/// into its own lane: every event arrives, none overwritten.
#[test]
fn the_edit_handler_and_the_processor_report_concurrently_without_losing_an_event() {
    const EACH: u32 = 400;
    let (state, mut processor_reports) = Vst3HostState::with_processor_producer();
    let state = std::sync::Arc::new(state);
    let editor = std::sync::Arc::clone(&state);
    let state_for_proc = std::sync::Arc::clone(&state);

    std::thread::scope(|scope| {
        scope.spawn(move || {
            for index in 0..EACH {
                editor.record_parameter_edit(1, f64::from(index));
            }
        });
        scope.spawn(move || {
            for index in 0..EACH {
                state_for_proc.record_processor_output(
                    2,
                    f64::from(index) / f64::from(EACH),
                    true,
                    &mut processor_reports,
                );
            }
        });
    });

    assert_eq!(
        state.parameter_event_queue().take_dropped(),
        0,
        "both lanes hold a full run"
    );
    let events = observed_events(&state);
    let lane = |param_id: u32| -> Vec<f64> {
        events
            .iter()
            .filter(|event| event.param_id == param_id)
            .map(|event| event.value)
            .collect()
    };
    let expected: Vec<f64> = (0..EACH).map(f64::from).collect();
    assert_eq!(lane(1), expected, "every edit, in order");
    let reported: Vec<f64> = expected
        .iter()
        .map(|index| index / f64::from(EACH))
        .collect();
    assert_eq!(lane(2), reported, "every processor report, in order");
}

/// AC-003 for VST3: `beginEdit`/`endEdit` used to return `kResultOk` without
/// opening or closing anything, so a host observer could not tell one
/// continuous ride from a run of unrelated nudges.
#[test]
fn an_editor_ride_reaches_the_host_bracketed_by_its_own_gesture() {
    let state = Vst3HostState::default();

    state.record_gesture_begin(4);
    state.record_parameter_edit(4, 0.1);
    state.record_parameter_edit(4, 0.8);
    state.record_gesture_end(4);

    assert_eq!(
        observed_events(&state),
        vec![
            PluginParameterEvent::gesture_begin(4).from_editor(),
            PluginParameterEvent::value(4, 0.1).from_editor(),
            PluginParameterEvent::value(4, 0.8).from_editor(),
            PluginParameterEvent::gesture_end(4).from_editor(),
        ]
    );
}

/// The processor's queue coalesces by parameter, which is right for the DSP
/// and wrong for an observer: a ride reported as its last value alone is a
/// ride no recorder can reconstruct. The two queues must not be the same one.
#[test]
fn the_observers_stream_keeps_every_value_the_processors_queue_coalesces() {
    let state = Vst3HostState::default();

    state.record_parameter_edit(2, 0.1);
    state.record_parameter_edit(2, 0.2);
    state.record_parameter_edit(2, 0.3);

    assert_eq!(
        drained(&state),
        vec![HostParameterUpdate {
            param_id: 2,
            value: 0.3,
            sample_offset: 0,
        }],
        "the processor is owed the value the user landed on"
    );
    assert_eq!(
        observed_events(&state),
        vec![
            PluginParameterEvent::value(2, 0.1).from_editor(),
            PluginParameterEvent::value(2, 0.2).from_editor(),
            PluginParameterEvent::value(2, 0.3).from_editor(),
        ]
    );
}

/// A host write is not a plugin edit. Echoing one back would mark the project
/// dirty and re-publish a value the host itself set — an automation ride
/// would report every point it wrote as a user's own edit.
#[test]
fn a_host_write_reaches_the_processor_without_being_reported_as_a_plugin_edit() {
    let state = Vst3HostState::default();

    state.queue_host_parameter_write(6, 0.42);

    assert_eq!(
        drained(&state),
        vec![HostParameterUpdate {
            param_id: 6,
            value: 0.42,
            sample_offset: 0,
        }]
    );
    assert!(observed_events(&state).is_empty());
}

/// The processor never hears from the controller. A gesture that does not
/// reach the block's `inputParameterChanges` is a knob the user moved and
/// the DSP never saw.
#[test]
fn an_editor_gesture_reaches_the_next_block_as_a_parameter_update() {
    let state = Vst3HostState::default();

    state.record_parameter_edit(7, 0.25);

    assert_eq!(
        drained(&state),
        vec![HostParameterUpdate {
            param_id: 7,
            value: 0.25,
            sample_offset: 0,
        }]
    );
    assert!(
        drained(&state).is_empty(),
        "a drained gesture is not delivered twice"
    );
}

/// A plugin reads `IParameterChanges` by index and expects one queue per
/// parameter. Emitting ids in whatever order the slots freed up makes the
/// automation a plugin sees depend on allocation order.
#[test]
fn drained_gestures_are_ordered_by_parameter_id() {
    let state = Vst3HostState::default();

    state.record_parameter_edit(9, 0.9);
    state.record_parameter_edit(1, 0.1);
    state.record_parameter_edit(5, 0.5);

    assert_eq!(
        drained(&state)
            .iter()
            .map(|update| update.param_id)
            .collect::<Vec<_>>(),
        vec![1, 5, 9]
    );
}

/// A drag produces far more gestures than there are blocks. The processor
/// is owed the value the knob landed on, and one slot per parameter is what
/// keeps a drag from evicting every other parameter in the queue.
#[test]
fn repeated_edits_of_one_parameter_collapse_to_the_latest_value() {
    let state = Vst3HostState::default();

    for step in 0..500 {
        state.record_parameter_edit(3, f64::from(step) / 1000.0);
    }
    state.record_parameter_edit(4, 1.0);

    assert_eq!(
        drained(&state),
        vec![
            HostParameterUpdate {
                param_id: 3,
                value: 0.499,
                sample_offset: 0,
            },
            HostParameterUpdate {
                param_id: 4,
                value: 1.0,
                sample_offset: 0,
            },
        ]
    );
}
