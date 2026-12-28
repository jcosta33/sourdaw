//! Control change, pitch bend and channel pressure reach a VST3 plugin as the
//! parameter changes its `IMidiMapping` names, at the messages' own sample
//! offsets.

use super::*;
#[cfg(test)]
use vst3::Steinberg::Vst::ControllerNumbers_;
use vst3::Steinberg::Vst::{CtrlNumber, IMidiMappingTrait};

#[cfg(test)]
const MOD_WHEEL_PARAM: ParamID = 100;
#[cfg(test)]
const SUSTAIN_PARAM: ParamID = 101;
#[cfg(test)]
const BEND_PARAM: ParamID = 102;
#[cfg(test)]
const PRESSURE_PARAM: ParamID = 103;

impl IMidiMappingTrait for FakeCombined {
    unsafe fn getMidiControllerAssignment(
        &self,
        bus_index: int32,
        channel: int16,
        number: CtrlNumber,
        id: *mut ParamID,
    ) -> tresult {
        if bus_index != 0 || id.is_null() {
            return kResultFalse;
        }
        let assignments = self.state.midi_assignments.lock().expect("assignments");
        let Some((_, _, param)) = assignments
            .iter()
            .find(|(on, controller, _)| *on == channel && *controller == number)
        else {
            return kResultFalse;
        };
        // SAFETY: non-null (checked above); the host's own out-parameter.
        unsafe { *id = *param };
        kResultTrue
    }
}

/// Log every point of one queue the host handed the plugin.
///
/// # Safety
/// `queue` is live for the `process` call recording it.
pub(super) unsafe fn record_parameter_points(
    state: &FakeState,
    queue: ComRef<'_, IParamValueQueue>,
) {
    let mut points = state
        .parameter_points
        .lock()
        .expect("parameter point mutex");
    // SAFETY: `queue` is live for the call, by this fn's contract.
    let param = unsafe { queue.getParameterId() };
    // SAFETY: as above.
    for index in 0..unsafe { queue.getPointCount() } {
        let mut offset = 0;
        let mut value = 0.0;
        // SAFETY: as above, with `index` below the point count and local
        // out-parameters.
        if unsafe { queue.getPoint(index, &mut offset, &mut value) } == kResultOk {
            points.push((param, offset, value));
        }
    }
}

/// An instrument with an event input that maps the mod wheel and sustain on
/// channel 2, the pitch wheel and channel pressure on channel 0.
#[cfg(test)]
fn mapped_instrument() -> Arc<FakeState> {
    let state = FakeState::with_event_input();
    *state.midi_assignments.lock().expect("assignments") = vec![
        (2, 1, MOD_WHEEL_PARAM),
        (2, 64, SUSTAIN_PARAM),
        (0, ControllerNumbers_::kPitchBend as int16, BEND_PARAM),
        (0, ControllerNumbers_::kAfterTouch as int16, PRESSURE_PARAM),
    ];
    state
}

#[cfg(test)]
fn message(channel: i16, message: HostMidiMessage, frame_offset: u32) -> HostMidiEvent {
    HostMidiEvent {
        channel,
        frame_offset,
        message,
        ..HostMidiEvent::default()
    }
}

#[cfg(test)]
fn control(controller: u8, value: u8) -> HostMidiMessage {
    HostMidiMessage::ControlChange { controller, value }
}

#[cfg(test)]
fn process(wrapper: &mut Vst3Wrapper, events: &[HostMidiEvent], updates: &[HostParameterUpdate]) {
    wrapper.process_with_midi_and_parameters(
        &[&[0.0; 128], &[0.0; 128]],
        &mut [&mut [0.0; 128], &mut [0.0; 128]],
        128,
        events,
        updates,
    );
}

#[cfg(test)]
fn points(state: &FakeState) -> Vec<(ParamID, int32, f64)> {
    state
        .parameter_points
        .lock()
        .expect("parameter point mutex")
        .iter()
        .copied()
        .filter(|(param, ..)| *param != GAIN_PARAM)
        .collect()
}

#[test]
fn mapped_channel_messages_reach_the_plugin_as_parameter_points_at_their_offsets() {
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.parameter_points.lock().expect("points").clear();

    process(
        &mut wrapper,
        &[
            message(2, control(64, 127), 3),
            host_note(60, 100, 2, true, 3),
            message(2, control(1, 0), 10),
            message(2, control(1, 127), 50),
            message(0, HostMidiMessage::PitchBend { value: 8192 }, 20),
            message(0, HostMidiMessage::PitchBend { value: 16383 }, 90),
            message(0, HostMidiMessage::ChannelPressure { value: 127 }, 70),
            message(2, control(64, 0), 120),
        ],
        &[],
    );

    let mut received = points(&state);
    received.sort_by_key(|(param, offset, _)| (*param, *offset));
    assert_eq!(
        received,
        vec![
            (MOD_WHEEL_PARAM, 10, 0.0),
            (MOD_WHEEL_PARAM, 50, 1.0),
            (SUSTAIN_PARAM, 3, 1.0),
            (SUSTAIN_PARAM, 120, 0.0),
            (BEND_PARAM, 20, 0.5),
            (BEND_PARAM, 90, 1.0),
            (PRESSURE_PARAM, 70, 1.0),
        ]
    );
    assert_eq!(
        *state.notes.lock().expect("notes mutex"),
        vec![(2, 60, true, 3)],
        "the key still arrives as an event, and no channel message does"
    );
}

#[test]
fn a_message_the_plugin_maps_to_nothing_reaches_no_parameter() {
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.parameter_points.lock().expect("points").clear();

    process(
        &mut wrapper,
        &[
            // The mod wheel is mapped on channel 2 only, and CC7 nowhere.
            message(0, control(1, 90), 4),
            message(2, control(7, 90), 5),
            message(2, HostMidiMessage::PitchBend { value: 0 }, 6),
        ],
        &[],
    );

    assert!(points(&state).is_empty());
    assert!(state.notes.lock().expect("notes mutex").is_empty());
}

/// A host write lands at offset zero and a mapped controller on the same
/// parameter after it, at its own sample: the controller moves the parameter
/// from the value the host set, in one queue.
#[test]
fn a_mapped_controller_follows_a_host_write_to_the_same_parameter_in_one_queue() {
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.parameter_points.lock().expect("points").clear();

    process(
        &mut wrapper,
        &[message(2, control(1, 127), 64)],
        &[HostParameterUpdate {
            param_id: MOD_WHEEL_PARAM,
            value: 0.25,
            sample_offset: 0,
        }],
    );

    assert_eq!(
        points(&state),
        vec![(MOD_WHEEL_PARAM, 0, 0.25), (MOD_WHEEL_PARAM, 64, 1.0)]
    );
}

#[test]
fn staging_a_full_block_of_mapped_messages_allocates_nothing() {
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.parameter_points.lock().expect("points").clear();
    let block: Vec<HostMidiEvent> = (0..MAX_MIDI_EVENTS_PER_BLOCK as u32)
        .map(|offset| message(2, control(1, (offset % 128) as u8), offset))
        .collect();
    let inputs: [&[f32]; 2] = [&[0.0; 128], &[0.0; 128]];
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];

    let before = allocation_count();
    wrapper.process_with_midi_and_parameters(&inputs, &mut outputs, 128, &block, &[]);
    let after = allocation_count();

    assert_eq!(points(&state).len(), MAX_MIDI_EVENTS_PER_BLOCK);
    assert_eq!(after - before, 0);
}

/// A block's mapped messages are that block's alone: the next block, carrying
/// none, stages none of them again.
#[test]
fn a_block_after_mapped_messages_stages_none_of_them_again() {
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    process(
        &mut wrapper,
        &[
            message(2, control(1, 127), 10),
            message(0, HostMidiMessage::PitchBend { value: 0 }, 40),
        ],
        &[],
    );
    assert_eq!(points(&state).len(), 2, "block A stages its own points");
    state.parameter_points.lock().expect("points").clear();

    process(&mut wrapper, &[], &[]);

    assert!(points(&state).is_empty());
}

/// A plugin with no event input bus has no bus its MIDI mapping could name,
/// so a mapped message reaches no parameter on any block.
#[test]
fn a_plugin_without_an_event_input_stages_no_mapped_message_on_any_block() {
    let state = FakeState::new();
    *state.midi_assignments.lock().expect("assignments") = vec![(2, 1, MOD_WHEEL_PARAM)];
    let mut wrapper = load(&state, INSTRUMENT_CID);
    assert!(!wrapper.accepts_midi());
    render(&mut wrapper, 0.0, 128);
    state.parameter_points.lock().expect("points").clear();

    process(&mut wrapper, &[message(2, control(1, 127), 10)], &[]);
    process(&mut wrapper, &[], &[]);

    assert!(points(&state).is_empty());
}

/// Host writes to 64 other parameters take every queue, so the controller's
/// move waits for the next block instead of being lost.
#[test]
fn a_mapped_controller_that_finds_the_table_full_lands_on_the_next_block() {
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    let writes: Vec<HostParameterUpdate> = (0..MAX_PARAMETER_QUEUES as ParamID)
        .map(|index| HostParameterUpdate {
            param_id: 1_000 + index,
            value: 0.5,
            sample_offset: 0,
        })
        .collect();

    process(&mut wrapper, &[message(2, control(1, 127), 40)], &writes);
    state.parameter_points.lock().expect("points").clear();
    process(&mut wrapper, &[], &[]);

    assert_eq!(points(&state), vec![(MOD_WHEEL_PARAM, 0, 1.0)]);
}

/// One block with every queue taken by other parameters, then a host write of
/// 0.9 to `written` at `host_offset` and the mod wheel at full on
/// `wheel_offset`; answers what the next block hands the plugin for the mod
/// wheel's parameter.
#[cfg(test)]
fn held_from_a_host_write_and_a_mod_wheel(
    written: ParamID,
    host_offset: u32,
    wheel_offset: u32,
) -> Vec<(ParamID, int32, f64)> {
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    let mut writes: Vec<HostParameterUpdate> = (0..MAX_PARAMETER_QUEUES as ParamID)
        .map(|index| HostParameterUpdate {
            param_id: 1_000 + index,
            value: 0.5,
            sample_offset: 0,
        })
        .collect();
    writes.push(HostParameterUpdate {
        param_id: written,
        value: 0.9,
        sample_offset: host_offset,
    });

    process(
        &mut wrapper,
        &[message(2, control(1, 127), wheel_offset)],
        &writes,
    );
    state.parameter_points.lock().expect("points").clear();
    process(&mut wrapper, &[], &[]);

    let mut held = points(&state);
    held.retain(|(param, ..)| *param == MOD_WHEEL_PARAM);
    held
}

#[test]
fn a_held_host_write_is_not_replaced_by_an_earlier_mapped_controller() {
    assert_eq!(
        held_from_a_host_write_and_a_mod_wheel(MOD_WHEEL_PARAM, 100, 40),
        vec![(MOD_WHEEL_PARAM, 0, 0.9)]
    );
}

#[test]
fn a_mapped_controller_replaces_an_earlier_held_host_write() {
    assert_eq!(
        held_from_a_host_write_and_a_mod_wheel(MOD_WHEEL_PARAM, 20, 40),
        vec![(MOD_WHEEL_PARAM, 0, 1.0)]
    );
}

#[test]
fn a_mapped_controller_replaces_a_held_host_write_at_its_own_offset() {
    assert_eq!(
        held_from_a_host_write_and_a_mod_wheel(MOD_WHEEL_PARAM, 40, 40),
        vec![(MOD_WHEEL_PARAM, 0, 1.0)]
    );
}

#[test]
fn a_later_write_to_another_parameter_does_not_hold_back_a_mapped_controller() {
    assert_eq!(
        held_from_a_host_write_and_a_mod_wheel(2_000, 100, 40),
        vec![(MOD_WHEEL_PARAM, 0, 1.0)]
    );
}

/// What one block carries: its channel messages and its host writes.
#[cfg(test)]
type Block<'a> = (&'a [HostMidiEvent], &'a [HostParameterUpdate]);

/// Offer each block while the plugin refuses to start, then answer what the
/// first block it is handed carries.
#[cfg(test)]
fn served_after_refused_blocks(refused: &[Block]) -> Vec<(ParamID, int32, f64)> {
    let _service = service_change_hint_test_guard();
    let state = mapped_instrument();
    state
        .refuses_processing_start
        .store(true, Ordering::Release);
    let mut wrapper = load(&state, INSTRUMENT_CID);
    for &(events, updates) in refused {
        process(&mut wrapper, events, updates);
    }
    assert_eq!(state.process_calls.load(Ordering::Acquire), 0);
    state
        .refuses_processing_start
        .store(false, Ordering::Release);

    process(&mut wrapper, &[], &[]);

    points(&state)
}

#[cfg(test)]
fn mod_wheel_write(value: f64, sample_offset: u32) -> HostParameterUpdate {
    HostParameterUpdate {
        param_id: MOD_WHEEL_PARAM,
        value,
        sample_offset,
    }
}

#[test]
fn a_mapped_controller_on_a_refused_block_lands_at_the_head_of_the_first_served_block() {
    assert_eq!(
        served_after_refused_blocks(&[(&[message(2, control(1, 127), 40)], &[])]),
        vec![(MOD_WHEEL_PARAM, 0, 1.0)]
    );
}

#[test]
fn a_later_host_write_wins_over_a_mapped_controller_on_a_refused_block() {
    assert_eq!(
        served_after_refused_blocks(&[(
            &[message(2, control(1, 127), 40)],
            &[mod_wheel_write(0.9, 100)]
        )]),
        vec![(MOD_WHEEL_PARAM, 0, 0.9)]
    );
}

#[test]
fn the_last_mapped_value_wins_over_an_earlier_host_write_on_a_refused_block() {
    assert_eq!(
        served_after_refused_blocks(&[(
            &[
                message(2, control(1, 0), 30),
                message(2, control(1, 127), 40)
            ],
            &[mod_wheel_write(0.25, 20)]
        )]),
        vec![(MOD_WHEEL_PARAM, 0, 1.0)]
    );
}

#[test]
fn a_mapped_value_on_a_later_refused_block_wins() {
    assert_eq!(
        served_after_refused_blocks(&[
            (&[message(2, control(1, 127), 40)], &[]),
            (&[message(2, control(1, 0), 5)], &[]),
        ]),
        vec![(MOD_WHEEL_PARAM, 0, 0.0)]
    );
}

/// The last value of each parameter across the first successful block and the
/// one after it, which carries the writes of a block whose `process` call failed.
#[cfg(test)]
fn delivered_after_a_failed_process_call(
    gesture_before: Option<(ParamID, f64)>,
    gesture_during: Option<(ParamID, f64)>,
    failed: Block,
    next: &[HostParameterUpdate],
) -> Vec<(ParamID, f64)> {
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    if let Some((param_id, value)) = gesture_before {
        state.perform_edit_on(param_id, value);
    }
    state
        .edits_during_refused_process
        .lock()
        .expect("edits")
        .extend(gesture_during);

    state.refuses_process.store(true, Ordering::Release);
    process(&mut wrapper, failed.0, failed.1);
    state.refuses_process.store(false, Ordering::Release);
    state.parameter_points.lock().expect("points").clear();
    process(&mut wrapper, &[], next);
    process(&mut wrapper, &[], &[]);

    // In delivery order, so an older value delivered later is the one kept.
    let last: std::collections::BTreeMap<ParamID, f64> = points(&state)
        .into_iter()
        .map(|(param, _, value)| (param, value))
        .collect();
    last.into_iter().collect()
}

#[test]
fn a_mapped_value_replaces_a_failed_blocks_waiting_write() {
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.refuses_process.store(true, Ordering::Release);
    process(&mut wrapper, &[], &[host_write(MOD_WHEEL_PARAM, 0.2, 0)]);
    state.refuses_process.store(false, Ordering::Release);
    state.parameter_points.lock().expect("points").clear();

    process(&mut wrapper, &[message(2, control(1, 0), 5)], &[]);
    process(&mut wrapper, &[], &[]);

    assert_eq!(points(&state), [(MOD_WHEEL_PARAM, 5, 0.0)]);
}

#[test]
fn a_resend_that_fails_beside_a_newer_mapped_value_is_counted_and_the_mapped_one_waits() {
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.refuses_process.store(true, Ordering::Release);
    process(&mut wrapper, &[], &[host_write(MOD_WHEEL_PARAM, 0.2, 0)]);
    state.refuses_process.store(false, Ordering::Release);
    process(&mut wrapper, &[], &[]);

    // This block carries the resend at its head and the controller after it.
    state.refuses_process.store(true, Ordering::Release);
    process(&mut wrapper, &[message(2, control(1, 0), 5)], &[]);
    state.refuses_process.store(false, Ordering::Release);
    process(&mut wrapper, &[], &[]);
    state.parameter_points.lock().expect("points").clear();
    process(&mut wrapper, &[], &[]);

    assert_eq!(points(&state), [(MOD_WHEEL_PARAM, 0, 0.0)]);
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 1);
}

/// The controller's value is newer than the failed write even when the queue
/// has no room for it, so the failed one must not land in its place.
#[test]
fn a_mapped_value_from_a_block_never_handed_retires_a_waiting_one_even_when_it_is_lost() {
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.refuses_process.store(true, Ordering::Release);
    process(&mut wrapper, &[], &[host_write(MOD_WHEEL_PARAM, 0.2, 0)]);
    state.refuses_process.store(false, Ordering::Release);

    let others: Vec<HostParameterUpdate> = (0..MAX_PARAMETER_QUEUES as ParamID)
        .map(|index| host_write(1_000 + index, 0.5, 0))
        .collect();
    wrapper.processing.request_stop();
    process(&mut wrapper, &[], &others);
    process(&mut wrapper, &[message(2, control(1, 0), 5)], &[]);
    wrapper.processing.request_start();
    state.parameter_points.lock().expect("points").clear();
    for _ in 0..4 {
        process(&mut wrapper, &[], &[]);
    }

    let mod_wheel: Vec<_> = points(&state)
        .into_iter()
        .filter(|(param, ..)| *param == MOD_WHEEL_PARAM)
        .collect();
    assert_eq!(mod_wheel, []);
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 1);
}

#[test]
fn a_write_made_while_a_reactivation_is_refused_replaces_the_failed_one() {
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    state.refuses_process.store(true, Ordering::Release);
    process(&mut wrapper, &[], &[host_write(1_000, 0.2, 0)]);
    state.refuses_process.store(false, Ordering::Release);

    switch_off(&mut wrapper, &state);
    process(
        &mut wrapper,
        &[message(2, control(1, 127), 5)],
        &[host_write(1_000, 0.9, 0)],
    );
    state.parameter_points.lock().expect("points").clear();
    switch_on(&mut wrapper);
    for _ in 0..3 {
        process(&mut wrapper, &[], &[]);
    }

    let mut received = points(&state);
    received.sort_by_key(|(param, ..)| *param);
    assert_eq!(received, [(MOD_WHEEL_PARAM, 0, 1.0), (1_000, 0, 0.9)]);
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 0);
}

#[cfg(test)]
fn host_write(param_id: ParamID, value: f64, sample_offset: u32) -> HostParameterUpdate {
    HostParameterUpdate {
        param_id,
        value,
        sample_offset,
    }
}

#[test]
fn a_failed_process_call_loses_no_parameter_write() {
    assert_eq!(
        delivered_after_a_failed_process_call(
            Some((2_000, 0.3)),
            None,
            (
                &[message(2, control(1, 127), 40)],
                &[host_write(1_000, 0.1, 0), host_write(1_000, 0.4, 90)]
            ),
            &[]
        ),
        vec![(MOD_WHEEL_PARAM, 1.0), (1_000, 0.4), (2_000, 0.3)]
    );
}

#[test]
fn a_write_in_the_next_block_wins_over_a_failed_blocks_write() {
    assert_eq!(
        delivered_after_a_failed_process_call(
            None,
            None,
            (&[], &[host_write(1_000, 0.2, 0), host_write(1_001, 0.5, 0)]),
            &[host_write(1_000, 0.8, 30)]
        ),
        vec![(1_000, 0.8), (1_001, 0.5)]
    );
}

#[test]
fn an_editor_edit_during_a_failed_process_call_wins_over_that_blocks_write() {
    assert_eq!(
        delivered_after_a_failed_process_call(
            None,
            Some((1_000, 0.9)),
            (&[], &[host_write(1_000, 0.2, 0), host_write(1_001, 0.5, 0)]),
            &[]
        ),
        vec![(1_000, 0.9), (1_001, 0.5)]
    );
}

#[test]
fn a_mapped_controller_on_a_block_refused_for_its_layout_lands_once_the_layout_routes() {
    let _service = service_change_hint_test_guard();
    let _guard = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let state = mapped_instrument();
    let mut wrapper = load(&state, INSTRUMENT_CID);
    render(&mut wrapper, 0.0, 128);
    let routable = state.buses.lock().expect("bus mutex").inputs.clone();
    state.buses.lock().expect("bus mutex").inputs = vec![FakeBus::main(SIX_CHANNELS)];
    state.refuses_arrangements.store(true, Ordering::Release);
    state.request_restart(RestartFlags_::kIoChanged);
    assert!(wrapper.apply_component_restart().is_err());
    state.parameter_points.lock().expect("points").clear();

    process(&mut wrapper, &[message(2, control(1, 127), 40)], &[]);
    state.buses.lock().expect("bus mutex").inputs = routable;
    state.refuses_arrangements.store(false, Ordering::Release);
    state.request_restart(RestartFlags_::kIoChanged);
    assert!(wrapper.apply_component_restart().is_ok());
    process(&mut wrapper, &[], &[]);

    assert_eq!(points(&state), vec![(MOD_WHEEL_PARAM, 0, 1.0)]);
}
