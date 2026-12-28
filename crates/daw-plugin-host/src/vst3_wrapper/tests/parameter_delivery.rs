//! Parameter writes and reports that do not fit one block, and the caches the
//! wrapper keeps from the controller.

use super::*;
use crate::vst3_host::Vst3HostState;
use crate::PluginParameterEvent;

/// Ids clear of the fake's declared parameters.
const FIRST_ID: ParamID = 1_000;
const FRAMES: usize = 128;
const TABLE: usize = MAX_PARAMETER_QUEUES;

fn write(index: usize, value: f64, sample_offset: u32) -> HostParameterUpdate {
    HostParameterUpdate {
        param_id: FIRST_ID + index as ParamID,
        value,
        sample_offset,
    }
}

/// One write at the block head for each of `count` parameters.
fn writes(count: usize) -> Vec<HostParameterUpdate> {
    (0..count)
        .map(|index| write(index, index as f64 / 200.0, 0))
        .collect()
}

/// Process one block and answer the points the plugin was handed in it.
fn block(
    wrapper: &mut Vst3Wrapper,
    state: &FakeState,
    updates: &[HostParameterUpdate],
) -> Vec<(ParamID, int32, f64)> {
    state.parameter_points.lock().expect("points").clear();
    wrapper.process_with_midi_and_parameters(
        &[&[0.0; FRAMES], &[0.0; FRAMES]],
        &mut [&mut [0.0; FRAMES], &mut [0.0; FRAMES]],
        FRAMES,
        &[],
        updates,
    );
    let mut points = state.parameter_points.lock().expect("points").clone();
    points.sort_by_key(|(id, offset, _)| (*id, *offset));
    points
}

fn points_of(points: &[(ParamID, int32, f64)], index: usize) -> Vec<(int32, f64)> {
    points
        .iter()
        .filter(|(id, ..)| *id == FIRST_ID + index as ParamID)
        .map(|&(_, offset, value)| (offset, value))
        .collect()
}

fn waiting(state: &Vst3HostState) -> usize {
    let mut waiting = [HostParameterUpdate::default(); TABLE];
    state.peek_parameter_edits(&mut waiting)
}

fn observed(wrapper: &Vst3Wrapper) -> Vec<PluginParameterEvent> {
    let mut events = Vec::new();
    wrapper.parameter_event_queue().drain(&mut events);
    events
}

fn running(state: &Arc<FakeState>) -> Vst3Wrapper {
    let mut wrapper = load(state, COMBINED_CID);
    render(&mut wrapper, 0.0, FRAMES);
    wrapper
}

/// Tests that lose a write raise a process-wide hint others read.
fn refusal_hint_guard() -> std::sync::MutexGuard<'static, ()> {
    PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// ── Writes past the queue table ─────────────────────────────────────────

#[test]
fn writes_past_the_queue_table_reach_the_plugin_at_the_head_of_the_next_block() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let updates: Vec<HostParameterUpdate> = (0..100)
        .flat_map(|index| [write(index, 0.1, 0), write(index, index as f64 / 200.0, 90)])
        .collect();

    let first = block(&mut wrapper, &state, &updates);
    let second = block(&mut wrapper, &state, &[]);

    assert_eq!(first.len(), TABLE * 2);
    let held: Vec<(ParamID, int32, f64)> = (TABLE..100)
        .map(|index| (FIRST_ID + index as ParamID, 0, index as f64 / 200.0))
        .collect();
    assert_eq!(
        second, held,
        "each held write lands at offset 0 with its last value"
    );
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 0);
}

#[test]
fn a_block_that_holds_writes_for_the_next_allocates_nothing() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let updates = writes(100);
    state.parameter_points.lock().expect("points").clear();
    let inputs: [&[f32]; 2] = [&[0.0; FRAMES], &[0.0; FRAMES]];
    let mut left = [0.0; FRAMES];
    let mut right = [0.0; FRAMES];
    let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];

    let before = allocation_count();
    wrapper.process_with_midi_and_parameters(&inputs, &mut outputs, FRAMES, &[], &updates);
    let after = allocation_count();

    assert_eq!(block(&mut wrapper, &state, &[]).len(), 100 - TABLE);
    assert_eq!(after - before, 0);
}

#[test]
fn parameters_written_every_block_each_reach_the_plugin_within_two_blocks() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let updates = writes(100);

    let blocks: Vec<Vec<(ParamID, int32, f64)>> = (0..6)
        .map(|_| block(&mut wrapper, &state, &updates))
        .collect();

    for (first, pair) in blocks.windows(2).enumerate() {
        for index in 0..100 {
            assert!(
                pair.iter()
                    .any(|points| !points_of(points, index).is_empty()),
                "parameter {index} missed blocks {first} and {}",
                first + 1
            );
        }
    }
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 0);
}

#[test]
fn a_newer_write_in_the_next_block_follows_the_held_one_at_its_own_offset() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let mut updates = writes(TABLE);
    updates.push(write(TABLE, 0.25, 0));
    block(&mut wrapper, &state, &updates);

    let next = block(&mut wrapper, &state, &[write(TABLE, 0.75, 30)]);

    assert_eq!(points_of(&next, TABLE), [(0, 0.25), (30, 0.75)]);
}

#[test]
fn a_control_write_replaces_a_held_one() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let mut updates = writes(TABLE);
    updates.push(write(TABLE, 0.25, 0));
    block(&mut wrapper, &state, &updates);
    assert_eq!(waiting(&wrapper.host_state()), 1, "one write is held");

    wrapper.set_parameter(FIRST_ID + TABLE as ParamID, 0.75);

    let next = block(&mut wrapper, &state, &[]);
    assert_eq!(points_of(&next, TABLE), [(0, 0.75)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
}

#[test]
fn restoring_state_clears_a_held_write() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let saved = wrapper.get_state().expect("the fake reports its state");
    block(&mut wrapper, &state, &writes(TABLE + 1));
    assert_eq!(waiting(&wrapper.host_state()), 1, "one write is held");

    wrapper.set_state(&saved).expect("the fake takes its state");

    assert_eq!(block(&mut wrapper, &state, &[]), []);
}

#[test]
fn writes_past_the_table_and_the_store_are_counted_exactly() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    take_pending_process_refusal_signal();

    block(&mut wrapper, &state, &writes(TABLE * 2 + 7));

    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 7);
    assert!(
        take_pending_process_refusal_signal(),
        "the loss asks the control path to report it"
    );
}

#[test]
fn an_offline_instance_counts_the_writes_still_held_when_it_drops() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = load_in_mode(&state, COMBINED_CID, ProcessMode::Offline);
    render(&mut wrapper, 0.0, FRAMES);
    block(&mut wrapper, &state, &writes(TABLE + 6));
    let host = wrapper.host_state();
    assert_eq!(waiting(&host), 6, "six writes are held");
    assert_eq!(host.dropped_parameter_edits(), 0);

    drop(wrapper);

    assert_eq!(host.dropped_parameter_edits(), 6);
}

#[test]
fn each_kind_of_loss_is_reported_once_with_its_count() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    block(&mut wrapper, &state, &writes(TABLE * 2 + 7));

    let edits = wrapper.take_dropped_value_reports();

    assert_eq!(edits.len(), 1, "{edits:?}");
    assert!(edits[0].contains("7 parameter edits"), "{edits:?}");

    *state.output_reports.lock().expect("reports") = (0..TABLE as ParamID + 6)
        .map(|index| (FIRST_ID + index, 0.5))
        .collect();
    take_pending_process_refusal_signal();
    block(&mut wrapper, &state, &[]);

    assert!(
        take_pending_process_refusal_signal(),
        "a lost report asks the control path to report it"
    );
    let reports = wrapper.take_dropped_value_reports();
    assert_eq!(reports.len(), 1, "{reports:?}");
    assert!(reports[0].contains("6 processor reports"), "{reports:?}");

    block(&mut wrapper, &state, &writes(TABLE * 2 + 1));
    assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
}

#[test]
fn a_report_echoing_a_write_past_the_range_is_not_observed() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    *state.output_reports.lock().expect("reports") = vec![(FIRST_ID, 1.5)];

    block(&mut wrapper, &state, &[write(0, 1.5, 0)]);

    assert_eq!(observed(&wrapper), []);

    // The same report with no write to echo is the plugin's own.
    block(&mut wrapper, &state, &[]);

    assert_eq!(
        observed(&wrapper),
        [PluginParameterEvent::value(FIRST_ID, 1.0)]
    );
}

#[test]
fn a_live_instance_discards_its_held_writes_uncounted_when_it_drops() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    block(&mut wrapper, &state, &writes(TABLE + 6));
    let host = wrapper.host_state();
    assert_eq!(waiting(&host), 6, "six writes are held");

    drop(wrapper);

    assert_eq!(host.dropped_parameter_edits(), 0);
}

// ── Controller caches ───────────────────────────────────────────────────

#[test]
fn a_title_change_re_reads_the_read_only_set_with_no_reactivation() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    *state.output_reports.lock().expect("reports") = vec![(METER_PARAM, 0.5)];
    block(&mut wrapper, &state, &[]);
    assert_eq!(observed(&wrapper), [], "a read-only meter is not observed");

    state.meter_writable.store(true, Ordering::Release);
    state.request_restart(RestartFlags_::kParamTitlesChanged);
    assert_eq!(wrapper.apply_component_restart().ok(), Some(false));
    block(&mut wrapper, &state, &[]);

    assert_eq!(
        observed(&wrapper),
        [PluginParameterEvent::value(METER_PARAM, 0.5)]
    );
    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 1);
}

#[test]
fn a_controller_map_change_is_re_read_with_no_reactivation() {
    let state = FakeState::with_event_input();
    *state.midi_assignments.lock().expect("assignments") = vec![(0, 1, FIRST_ID)];
    let mut wrapper = running(&state);

    *state.midi_assignments.lock().expect("assignments") = vec![(0, 1, FIRST_ID + 1)];
    state.request_restart(RestartFlags_::kMidiCCAssignmentChanged);
    assert_eq!(wrapper.apply_component_restart().ok(), Some(false));
    state.parameter_points.lock().expect("points").clear();
    wrapper.process_with_midi_and_parameters(
        &[&[0.0; FRAMES], &[0.0; FRAMES]],
        &mut [&mut [0.0; FRAMES], &mut [0.0; FRAMES]],
        FRAMES,
        &[HostMidiEvent {
            message: HostMidiMessage::ControlChange {
                controller: 1,
                value: 127,
            },
            ..HostMidiEvent::default()
        }],
        &[],
    );

    assert_eq!(
        *state.parameter_points.lock().expect("points"),
        [(FIRST_ID + 1, 0, 1.0)]
    );
    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 1);
}

#[test]
fn a_change_raised_during_a_read_is_read_again() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let reads = state.controller_reads.load(Ordering::Acquire);

    state.retitles_during_read.store(1, Ordering::Release);
    state.request_restart(RestartFlags_::kParamTitlesChanged);
    assert_eq!(wrapper.apply_component_restart().ok(), Some(false));

    assert_eq!(state.controller_reads.load(Ordering::Acquire) - reads, 2);
    assert!(!wrapper.read_only_parameters.contains(&METER_PARAM));
}

#[test]
fn a_plugin_that_retitles_on_every_read_is_read_a_bounded_number_of_times() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let reads = state.controller_reads.load(Ordering::Acquire);

    state
        .retitles_during_read
        .store(i32::MAX, Ordering::Release);
    state.request_restart(RestartFlags_::kParamTitlesChanged);
    assert_eq!(wrapper.apply_component_restart().ok(), Some(false));

    assert_eq!(
        state.controller_reads.load(Ordering::Acquire) - reads,
        MAX_COMPONENT_RESTART_PASSES as i32
    );
    assert!(!wrapper.host_state().take_pending_re_read());
    assert!(!wrapper.read_only_parameters.contains(&METER_PARAM));
}

#[test]
fn a_re_read_alone_leaves_a_bus_change_waiting() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    state.meter_writable.store(true, Ordering::Release);
    state.request_restart(RestartFlags_::kIoChanged | RestartFlags_::kParamTitlesChanged);

    wrapper.re_read_controller();

    assert!(!wrapper.read_only_parameters.contains(&METER_PARAM));
    assert!(wrapper.host_state().component_restart_pending());
    assert_eq!(state.set_active_calls.load(Ordering::Acquire), 1);
}

#[test]
fn a_pending_re_read_runs_when_the_reactivation_beside_it_fails() {
    let _service = service_change_hint_test_guard();
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    assert!(wrapper.read_only_parameters.contains(&METER_PARAM));

    state.meter_writable.store(true, Ordering::Release);
    state.buses.lock().expect("bus mutex").inputs = vec![FakeBus::main(SIX_CHANNELS)];
    state.refuses_arrangements.store(true, Ordering::Release);
    state.request_restart(RestartFlags_::kIoChanged | RestartFlags_::kParamTitlesChanged);

    assert!(wrapper.apply_component_restart().is_err());
    assert!(wrapper.read_only_parameters.is_empty());
}

#[test]
fn a_title_change_raised_during_activation_is_re_read_before_the_first_block() {
    let state = FakeState::new();
    state
        .retitle_during_activation
        .store(true, Ordering::Release);
    *state.output_reports.lock().expect("reports") = vec![(METER_PARAM, 0.5)];
    let mut wrapper = load(&state, COMBINED_CID);

    block(&mut wrapper, &state, &[]);

    assert_eq!(
        observed(&wrapper),
        [PluginParameterEvent::value(METER_PARAM, 0.5)]
    );
}

// ── A component with no controller ──────────────────────────────────────

#[test]
fn a_component_with_no_controller_forwards_no_reports() {
    let state = FakeState::new();
    let mut wrapper = load(&state, PROCESSOR_ONLY_CID);
    assert!(wrapper.instance.controller().is_none());
    render(&mut wrapper, 0.0, FRAMES);
    *state.output_reports.lock().expect("reports") = (0..TABLE as ParamID + 6)
        .map(|index| (FIRST_ID + index, 0.5))
        .collect();
    let calls = state.process_calls.load(Ordering::Acquire);

    block(&mut wrapper, &state, &[]);

    assert_eq!(state.process_calls.load(Ordering::Acquire), calls + 1);
    assert_eq!(observed(&wrapper), []);
    let host = wrapper.host_state();
    let mut updates = [HostParameterUpdate::default(); TABLE];
    assert_eq!(host.drain_controller_updates(&mut updates), 0);
    assert_eq!(host.dropped_controller_updates(), 0);
}

/// Offer one block while the processor fails its `process` call.
fn failed_block(wrapper: &mut Vst3Wrapper, state: &FakeState, updates: &[HostParameterUpdate]) {
    state.refuses_process.store(true, Ordering::Release);
    block(wrapper, state, updates);
    state.refuses_process.store(false, Ordering::Release);
}

#[test]
fn a_report_from_a_failed_block_is_neither_forwarded_nor_allowed_to_drop_a_write() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    *state.output_reports.lock().expect("reports") = vec![(FIRST_ID, 0.6)];

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0), write(1, 0.3, 0)]);
    state.output_reports.lock().expect("reports").clear();

    assert_eq!(observed(&wrapper), []);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    let resent = block(&mut wrapper, &state, &[]);
    assert_eq!(points_of(&resent, 0), [(0, 0.2)]);
    assert_eq!(points_of(&resent, 1), [(0, 0.3)]);
}

#[test]
fn a_failed_blocks_write_arrives_once_in_the_block_after_the_first_success() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(points_of(&block(&mut wrapper, &state, &[]), 0), [(0, 0.2)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
}

fn poisoned_calls(state: &FakeState) -> i32 {
    state.poisoned_calls.load(Ordering::Acquire)
}

#[test]
fn a_value_that_fails_the_processor_is_resent_once_and_then_dropped() {
    const POISON: f64 = 0.666;
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    *state.fails_on_value.lock().expect("poison") = Some(POISON);

    assert_eq!(block(&mut wrapper, &state, &[write(0, POISON, 0)]), []);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(poisoned_calls(&state), 1);
    take_pending_process_refusal_signal();

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(poisoned_calls(&state), 2);
    assert!(take_pending_process_refusal_signal());

    for _ in 0..3 {
        assert_eq!(block(&mut wrapper, &state, &[]), []);
    }
    assert_eq!(poisoned_calls(&state), 2);
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 1);
    let reports = wrapper.take_dropped_value_reports();
    assert_eq!(reports.len(), 1, "{reports:?}");
    assert!(reports[0].contains("1 parameter edits"), "{reports:?}");
    assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
}

#[test]
fn a_newer_block_write_replaces_a_waiting_one() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    // Written while the value still waits, at the head and later.
    for offset in [0, 30] {
        failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
        let next = block(&mut wrapper, &state, &[write(0, 0.9, offset)]);
        assert_eq!(points_of(&next, 0), [(offset as int32, 0.9)]);
        assert_eq!(block(&mut wrapper, &state, &[]), []);
    }

    // Written in the block that carries it, later than the head.
    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    let carrying = block(&mut wrapper, &state, &[write(0, 0.9, 30)]);
    assert_eq!(points_of(&carrying, 0), [(0, 0.2), (30, 0.9)]);
}

#[test]
fn an_editor_edit_and_a_control_write_replace_a_waiting_one() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    state.perform_edit_on(FIRST_ID, 0.9);
    assert_eq!(points_of(&block(&mut wrapper, &state, &[]), 0), [(0, 0.9)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);

    // Made after the success, ahead of the block that would carry the write.
    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    wrapper.set_parameter(FIRST_ID, 0.75);
    assert_eq!(points_of(&block(&mut wrapper, &state, &[]), 0), [(0, 0.75)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
}

#[test]
fn a_report_from_a_successful_block_replaces_a_waiting_write() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0), write(1, 0.3, 0)]);
    *state.output_reports.lock().expect("reports") = vec![(FIRST_ID, 0.6)];
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    state.output_reports.lock().expect("reports").clear();

    let next = block(&mut wrapper, &state, &[]);
    assert_eq!(points_of(&next, 0), []);
    assert_eq!(points_of(&next, 1), [(0, 0.3)]);
}

#[test]
fn a_newer_value_that_fails_gets_its_own_attempts() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    failed_block(&mut wrapper, &state, &[write(0, 0.3, 0)]);

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(points_of(&block(&mut wrapper, &state, &[]), 0), [(0, 0.3)]);
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 0);
}

/// Neither a stop and start nor an idle flush in between is a success, carries
/// the write or spends its resend.
#[test]
fn a_stop_start_and_an_idle_flush_leave_a_waiting_write_waiting() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    wrapper.processing.request_stop();
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    state.parameter_points.lock().expect("points").clear();
    wrapper.set_parameter(FIRST_ID + 1, 0.4);
    assert_eq!(
        state.parameter_points.lock().expect("points").clone(),
        [(FIRST_ID + 1, 0, 0.4)],
        "the flush carries its own write alone"
    );
    wrapper.processing.request_start();

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(points_of(&block(&mut wrapper, &state, &[]), 0), [(0, 0.2)]);
}

#[test]
fn a_write_from_a_block_never_handed_does_not_wait_for_a_success() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    wrapper.processing.request_stop();
    assert_eq!(block(&mut wrapper, &state, &[write(1, 0.3, 4)]), []);
    wrapper.processing.request_start();

    let next = block(&mut wrapper, &state, &[]);
    assert_eq!(points_of(&next, 0), []);
    assert_eq!(points_of(&next, 1), [(0, 0.3)]);
}

/// The newer write is lost for want of room, so the older failed one must not
/// land in its place.
#[test]
fn a_write_from_a_block_never_handed_retires_a_waiting_one_even_when_it_is_lost() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    wrapper.processing.request_stop();
    block(&mut wrapper, &state, &writes(TABLE + 1)[1..]);
    block(&mut wrapper, &state, &[write(0, 0.9, 0)]);
    wrapper.processing.request_start();

    for _ in 0..4 {
        assert_eq!(points_of(&block(&mut wrapper, &state, &[]), 0), []);
    }
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 1);
}

#[test]
fn a_failing_block_drops_its_resends_and_keeps_its_own_writes() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    failed_block(&mut wrapper, &state, &[write(1, 0.3, 4)]);

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    let next = block(&mut wrapper, &state, &[]);
    assert_eq!(points_of(&next, 0), []);
    assert_eq!(points_of(&next, 1), [(0, 0.3)]);
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 1);
}

#[test]
fn a_resend_that_fails_beside_a_newer_write_is_counted_and_the_newer_one_waits() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    // This block carries the resend at its head and the newer write.
    failed_block(&mut wrapper, &state, &[write(0, 0.9, 30)]);

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    let next = block(&mut wrapper, &state, &[]);
    assert_eq!(points_of(&next, 0), [(0, 0.9)]);
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 1);
}

/// An offline render has no later block, and an inactive instance has no later
/// call, so what still waits is lost, once per parameter. A live active
/// instance's project keeps its own values.
#[test]
fn an_offline_or_inactive_instance_counts_waiting_writes_as_lost_when_it_drops() {
    let _hint = refusal_hint_guard();
    for (mode, inactive, lost) in [
        (ProcessMode::Offline, false, 2),
        (ProcessMode::Realtime, false, 0),
        (ProcessMode::Realtime, true, 2),
    ] {
        let state = FakeState::new();
        let mut wrapper = load_in_mode(&state, COMBINED_CID, mode);
        render(&mut wrapper, 0.0, FRAMES);
        failed_block(&mut wrapper, &state, &[write(0, 0.2, 0), write(1, 0.3, 0)]);
        // An edit waiting beside the failed write of its parameter is one loss.
        state.perform_edit_on(FIRST_ID, 0.9);
        if inactive {
            switch_off(&mut wrapper, &state);
        }
        let host = wrapper.host_state();
        assert_eq!(host.dropped_parameter_edits(), 0);

        drop(wrapper);

        assert_eq!(host.dropped_parameter_edits(), lost);
    }
}

#[test]
fn a_drop_reports_the_total_again_when_it_counts_more_after_an_earlier_line() {
    const CHILD: &str = "SOURDAW_VST3_LATE_LOSS_CHILD";
    let name = "vst3_wrapper::tests::parameter_delivery::a_drop_reports_the_total_again_when_it_counts_more_after_an_earlier_line";
    if let Ok(case) = std::env::var(CHILD) {
        let state = FakeState::new();
        let mut wrapper = running(&state);
        failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);
        block(&mut wrapper, &state, &[]);
        failed_block(&mut wrapper, &state, &[]);
        let earlier = wrapper.take_dropped_value_reports();
        assert_eq!(earlier.len(), 1, "{earlier:?}");
        assert!(earlier[0].contains("1 parameter edits"), "{earlier:?}");
        switch_off(&mut wrapper, &state);
        if case == "waiting" {
            block(&mut wrapper, &state, &[write(1, 0.3, 0), write(2, 0.4, 0)]);
        }
        drop(wrapper);
        return;
    }

    for (case, lines) in [("waiting", 1), ("empty", 0)] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([name, "--exact", "--nocapture"])
            .env(CHILD, case)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{said}");
        assert_eq!(
            said.matches("parameter edits so far").count(),
            lines,
            "{case}: {said}"
        );
        assert_eq!(
            said.matches("3 parameter edits").count(),
            lines,
            "{case}: {said}"
        );
    }
}

/// Run a component restart the plugin's refusal to deactivate cannot finish,
/// which leaves the instance active and out of service.
fn refuse_restart(wrapper: &mut Vst3Wrapper, state: &FakeState) {
    state.refuses_deactivation.store(true, Ordering::Release);
    state.request_restart(RestartFlags_::kIoChanged);
    assert!(wrapper.apply_component_restart().is_err());
    state.refuses_deactivation.store(false, Ordering::Release);
    assert!(wrapper.is_activated());
}

#[test]
fn an_instance_a_refused_restart_left_out_of_service_counts_its_waiting_writes_when_it_drops() {
    let _service = service_change_hint_test_guard();
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    refuse_restart(&mut wrapper, &state);
    assert_eq!(
        block(&mut wrapper, &state, &[write(0, 0.2, 0), write(1, 0.3, 0)]),
        []
    );
    let host = wrapper.host_state();

    drop(wrapper);

    assert_eq!(host.dropped_parameter_edits(), 2);
}

#[test]
fn a_refused_restart_a_later_one_clears_delivers_its_writes_and_counts_nothing() {
    let _service = service_change_hint_test_guard();
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    refuse_restart(&mut wrapper, &state);
    block(&mut wrapper, &state, &[write(0, 0.2, 0), write(1, 0.3, 0)]);

    state.request_restart(RestartFlags_::kIoChanged);
    wrapper
        .apply_component_restart()
        .expect("the fake deactivates again");

    let next = block(&mut wrapper, &state, &[]);
    assert_eq!(points_of(&next, 0), [(0, 0.2)]);
    assert_eq!(points_of(&next, 1), [(0, 0.3)]);
    let host = wrapper.host_state();
    drop(wrapper);
    assert_eq!(host.dropped_parameter_edits(), 0);
}

#[test]
fn a_processor_that_keeps_failing_is_handed_one_value_per_parameter_when_it_recovers() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    for _ in 0..3 {
        failed_block(&mut wrapper, &state, &[write(0, 0.2, 0), write(0, 0.4, 9)]);
    }

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(points_of(&block(&mut wrapper, &state, &[]), 0), [(0, 0.4)]);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
}

#[test]
fn restoring_state_clears_a_write_held_from_a_failed_block() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let saved = wrapper.get_state().expect("the fake reports its state");
    failed_block(&mut wrapper, &state, &[write(0, 0.2, 0)]);

    wrapper.set_state(&saved).expect("the fake takes its state");

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
}

#[test]
fn restoring_state_while_inactive_clears_a_write_made_while_inactive() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let saved = wrapper.get_state().expect("the fake reports its state");
    switch_off(&mut wrapper, &state);
    assert_eq!(block(&mut wrapper, &state, &[write(0, 0.2, 0)]), []);

    wrapper.set_state(&saved).expect("the fake takes its state");
    switch_on(&mut wrapper);

    assert_eq!(block(&mut wrapper, &state, &[]), []);
    assert_eq!(block(&mut wrapper, &state, &[]), []);
    let host = wrapper.host_state();
    drop(wrapper);
    assert_eq!(host.dropped_parameter_edits(), 0);
}

#[test]
fn a_failed_blocks_write_the_store_has_no_room_for_is_counted() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);

    failed_block(&mut wrapper, &state, &writes(TABLE));
    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 0);
    failed_block(&mut wrapper, &state, &[write(TABLE, 0.2, 0)]);

    assert_eq!(wrapper.host_state().dropped_parameter_edits(), 1);
}

#[test]
fn a_failed_block_allocates_nothing() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let updates = writes(TABLE);
    // The fake's own locks allocate on their first use.
    failed_block(&mut wrapper, &state, &updates);
    block(&mut wrapper, &state, &[]);
    state.refuses_process.store(true, Ordering::Release);
    let inputs: [&[f32]; 2] = [&[0.0; FRAMES], &[0.0; FRAMES]];
    let mut left = [0.0; FRAMES];
    let mut right = [0.0; FRAMES];
    let mut outputs: [&mut [f32]; 2] = [&mut left, &mut right];

    // A failing block of resends, then a failing block of new writes.
    let before = allocation_count();
    wrapper.process_with_midi_and_parameters(&inputs, &mut outputs, FRAMES, &[], &[]);
    wrapper.process_with_midi_and_parameters(&inputs, &mut outputs, FRAMES, &[], &updates);
    let after = allocation_count();

    assert_eq!(wrapper.host_state().dropped_parameter_edits(), TABLE as u32);
    assert_eq!(after - before, 0);
}

#[test]
fn vst3_forwarded_cohort_matches_real_writable_and_meter_targets() {
    let state = FakeState::new();
    state.accept_meter_setter.store(true, Ordering::Release);
    let mut wrapper = running(&state);
    let host = wrapper.host_state();
    host.record_gesture_begin(GAIN_PARAM);
    *state.output_reports.lock().unwrap() = vec![(GAIN_PARAM, 0.4), (METER_PARAM, 0.25)];
    block(&mut wrapper, &state, &[]);
    host.record_gesture_end(GAIN_PARAM);
    let source = wrapper.parameter_event_queue().drain_vst3().unwrap();
    let correction = source
        .events
        .iter()
        .find(|event| {
            event.event.param_id == GAIN_PARAM
                && event.origin == Some(crate::parameter_events::Vst3EventOrigin::Processor)
        })
        .unwrap();
    assert!(wrapper.flush_parameters_off_audio_thread());
    let cohort = wrapper.take_controller_report_cohort().unwrap();
    assert!(cohort.complete);
    assert!(
        cohort.source_cut.is_some()
            && cohort.report_cut.is_some()
            && cohort.roster_revision.is_some()
    );
    let targets = &cohort.targets[..cohort.target_count];
    assert_eq!(targets.len(), 2);
    let gain = targets
        .iter()
        .find(|target| target.param_id == GAIN_PARAM)
        .unwrap();
    let meter = targets
        .iter()
        .find(|target| target.param_id == METER_PARAM)
        .unwrap();
    assert!(gain.accepted && !gain.known_read_only);
    assert_eq!(gain.report_ordinal, correction.report_ordinal);
    assert!(meter.accepted && meter.known_read_only && meter.report_ordinal.is_some());
    assert_eq!(state.controller_gain(), 0.4);
}

#[test]
fn vst3_forwarded_cohort_withholds_refusal_and_reentrant_changes() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    *state.output_reports.lock().unwrap() = vec![(METER_PARAM, 0.25)];
    block(&mut wrapper, &state, &[]);
    assert!(wrapper.flush_parameters_off_audio_thread());
    let refused = wrapper.take_controller_report_cohort().unwrap();
    assert!(!refused.complete);
    assert!(!refused.targets[0].accepted);

    state
        .reenter_editor_on_setter
        .store(true, Ordering::Release);
    *state.output_reports.lock().unwrap() = vec![(GAIN_PARAM, 0.4)];
    block(&mut wrapper, &state, &[]);
    assert!(wrapper.flush_parameters_off_audio_thread());
    let reentrant = wrapper.take_controller_report_cohort().unwrap();
    assert!(!reentrant.complete);
    assert!(reentrant.targets[0].accepted);
    assert_eq!(state.controller_gain(), 0.4);

    state.retitle_on_setter.store(true, Ordering::Release);
    *state.output_reports.lock().unwrap() = vec![(GAIN_PARAM, 0.5)];
    block(&mut wrapper, &state, &[]);
    assert!(wrapper.flush_parameters_off_audio_thread());
    let changed_roster = wrapper.take_controller_report_cohort().unwrap();
    assert!(!changed_roster.complete);
    assert!(changed_roster.targets[0].accepted);
    assert_eq!(state.controller_gain(), 0.5);
}

#[test]
fn vst3_forwarded_cohort_does_not_infer_a_missing_read_only_row() {
    let state = FakeState::new();
    state.refuse_meter_info.store(true, Ordering::Release);
    state.accept_meter_setter.store(true, Ordering::Release);
    let mut wrapper = running(&state);
    assert!(!wrapper.read_only_parameters.contains(&METER_PARAM));
    assert!(!wrapper
        .get_parameters()
        .iter()
        .any(|parameter| parameter.id == METER_PARAM));
    *state.output_reports.lock().unwrap() = vec![(METER_PARAM, 0.25)];
    block(&mut wrapper, &state, &[]);
    assert!(wrapper.flush_parameters_off_audio_thread());
    let cohort = wrapper.take_controller_report_cohort().unwrap();
    assert_eq!(cohort.target_count, 1);
    assert_eq!(cohort.targets[0].param_id, METER_PARAM);
    assert!(!cohort.targets[0].known_read_only);
}

fn replay_fixture(wrapper: &mut Vst3Wrapper) -> Arc<Vst3ReplayEndpoint> {
    static UI: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let endpoint = Arc::new(Vst3ReplayEndpoint::new(
        Arc::new(Vst3WriteFence::default()),
        wrapper.parameter_event_queue(),
        Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        &UI,
    ));
    assert!(wrapper.install_replay_endpoint(Some(Arc::clone(&endpoint))));
    endpoint
}

fn replay_request(wrapper: &Vst3Wrapper, value: f64) -> Vst3ReplayRequest {
    Vst3ReplayRequest {
        parameter: GAIN_PARAM,
        value,
        cuts: wrapper.sample_replay().unwrap(),
    }
}

#[test]
fn vst3_replay_no_echo_acknowledges_real_process_and_changes_pcm() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let ticket = endpoint.submit(replay_request(&wrapper, 0.75)).unwrap();
    let output = render(&mut wrapper, 1.0, FRAMES);
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Accepted));
    assert!(output.iter().all(|sample| (*sample - 0.75).abs() < 1e-6));
    assert!(endpoint.release(ticket));
}

#[test]
fn vst3_replay_refuses_ordinary_target_conflict_and_full_table() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let ticket = endpoint.submit(replay_request(&wrapper, 0.75)).unwrap();
    let update = HostParameterUpdate {
        param_id: GAIN_PARAM,
        value: 0.3,
        sample_offset: 0,
    };
    let points = block(&mut wrapper, &state, &[update]);
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Withheld));
    assert!(points.iter().any(|point| *point == (GAIN_PARAM, 0, 0.3)));
    assert!(endpoint.release(ticket));
    let ticket = endpoint.submit(replay_request(&wrapper, 0.75)).unwrap();
    let points = block(&mut wrapper, &state, &writes(TABLE));
    assert_eq!(points.len(), TABLE);
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Withheld));
}

#[test]
fn vst3_replay_vendor_failure_is_indeterminate_and_never_held_for_retry() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let ticket = endpoint.submit(replay_request(&wrapper, 0.75)).unwrap();
    state.refuses_process.store(true, Ordering::Release);
    let _ = block(&mut wrapper, &state, &[write(0, 0.4, 0)]);
    state.refuses_process.store(false, Ordering::Release);
    assert_eq!(
        endpoint.outcome(ticket),
        Some(Vst3ReplayOutcome::Indeterminate)
    );
    let recovery = block(&mut wrapper, &state, &[]);
    assert!(recovery.is_empty());
    let resent = block(&mut wrapper, &state, &[]);
    assert!(!resent.iter().any(|point| point.0 == GAIN_PARAM));
    assert!(resent
        .iter()
        .any(|point| point.0 == FIRST_ID && point.2 == 0.4));
    assert!(block(&mut wrapper, &state, &[]).is_empty());
}

#[test]
fn vst3_replay_accepts_f32_echo_and_readonly_meter_but_rejects_a_distinct_correction() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    *state.output_reports.lock().unwrap() =
        vec![(GAIN_PARAM, f64::from(0.35_f32)), (METER_PARAM, 0.2)];
    let ticket = endpoint.submit(replay_request(&wrapper, 0.35)).unwrap();
    let output = render(&mut wrapper, 1.0, FRAMES);
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Accepted));
    assert!(output.iter().all(|sample| (*sample - 0.35).abs() < 1e-6));
    assert!(endpoint.release(ticket));

    *state.output_reports.lock().unwrap() = vec![(GAIN_PARAM, 0.8)];
    let ticket = endpoint.submit(replay_request(&wrapper, 0.65)).unwrap();
    render(&mut wrapper, 1.0, FRAMES);
    assert_eq!(
        endpoint.outcome(ticket),
        Some(Vst3ReplayOutcome::Indeterminate)
    );
}

#[test]
fn vst3_replay_cancel_and_claim_keep_generations_distinct() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let first = endpoint.submit(replay_request(&wrapper, 0.3)).unwrap();
    let old_pending = endpoint.pending().unwrap();
    assert!(endpoint.cancel(first));
    assert!(endpoint.release(first));
    let second = endpoint.submit(replay_request(&wrapper, 0.6)).unwrap();
    assert!(second > first);
    assert!(endpoint.claim(old_pending).is_none());
    let pending = endpoint.pending().unwrap();
    assert!(endpoint.claim(pending).is_some());
    assert!(!endpoint.cancel(second));
    assert!(!endpoint.release(second));
    endpoint.finish(pending, Vst3ReplayOutcome::Indeterminate);
    assert_eq!(
        endpoint.outcome(second),
        Some(Vst3ReplayOutcome::Indeterminate)
    );
    assert!(endpoint.release(second));
    assert_eq!(endpoint.outcome(first), None);
}

#[test]
fn vst3_replay_preclaim_document_and_transfer_changes_withhold_the_real_claim() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let ticket = endpoint.submit(replay_request(&wrapper, 0.3)).unwrap();
    let (pending, before) = wrapper.prepare_replay().unwrap();
    endpoint.document_revision.fetch_add(2, Ordering::SeqCst);
    assert!(wrapper.claim_replay(pending, before).is_none());
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Withheld));
    assert!(endpoint.release(ticket));

    let ticket = endpoint.submit(replay_request(&wrapper, 0.6)).unwrap();
    let (pending, before) = wrapper.prepare_replay().unwrap();
    drop(endpoint.fence.transfer.enter().unwrap());
    assert!(wrapper.claim_replay(pending, before).is_none());
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Withheld));
}

#[test]
fn vst3_replay_held_older_writer_and_newer_settlement_cannot_claim() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let ticket = endpoint.submit(replay_request(&wrapper, 0.3)).unwrap();
    let older = endpoint.fence.enter().unwrap();
    drop(endpoint.fence.enter().unwrap());
    let (pending, before) = wrapper.prepare_replay().unwrap();
    assert!(before.is_none());
    assert!(wrapper.claim_replay(pending, before).is_none());
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Withheld));
    drop(older);
}

#[test]
fn vst3_replay_invalid_target_and_lost_output_are_indeterminate() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    *state.output_reports.lock().unwrap() = vec![(GAIN_PARAM, f64::NAN)];
    let ticket = endpoint.submit(replay_request(&wrapper, 0.3)).unwrap();
    render(&mut wrapper, 1.0, FRAMES);
    assert_eq!(
        endpoint.outcome(ticket),
        Some(Vst3ReplayOutcome::Indeterminate)
    );
    assert!(endpoint.release(ticket));

    *state.output_reports.lock().unwrap() = (0..(TABLE as u32 + 1))
        .map(|index| (FIRST_ID + index, 0.2))
        .collect();
    let host = wrapper.host_state();
    let before = host.dropped_controller_updates();
    let ticket = endpoint.submit(replay_request(&wrapper, 0.6)).unwrap();
    render(&mut wrapper, 1.0, FRAMES);
    assert!(host.dropped_controller_updates() > before);
    assert_eq!(
        endpoint.outcome(ticket),
        Some(Vst3ReplayOutcome::Indeterminate)
    );
}

#[test]
fn vst3_replay_withholds_against_an_ordinary_target_held_after_a_failed_call() {
    let _hint = refusal_hint_guard();
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    failed_block(
        &mut wrapper,
        &state,
        &[HostParameterUpdate {
            param_id: GAIN_PARAM,
            value: 0.4,
            sample_offset: 0,
        }],
    );
    let ticket = endpoint.submit(replay_request(&wrapper, 0.75)).unwrap();
    assert!(block(&mut wrapper, &state, &[]).is_empty());
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Withheld));
    let retried = block(&mut wrapper, &state, &[]);
    assert!(retried.iter().any(|point| *point == (GAIN_PARAM, 0, 0.4)));
    assert!(block(&mut wrapper, &state, &[]).is_empty());
}

#[test]
fn vst3_replay_armed_block_allocates_nothing() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let ticket = endpoint.submit(replay_request(&wrapper, 0.75)).unwrap();
    let left = [1.0_f32; FRAMES];
    let right = [1.0_f32; FRAMES];
    let mut out_left = [0.0_f32; FRAMES];
    let mut out_right = [0.0_f32; FRAMES];
    let before = allocation_count();
    wrapper.process(
        &[&left, &right],
        &mut [&mut out_left, &mut out_right],
        FRAMES,
    );
    let after = allocation_count();
    assert_eq!(after - before, 0);
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Accepted));
    assert!(out_left.iter().all(|sample| (*sample - 0.75).abs() < 1e-6));
}

#[test]
fn vst3_replay_preclaim_ui_revision_alone_withholds_the_claim() {
    static UI: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = Arc::new(Vst3ReplayEndpoint::new(
        Arc::new(Vst3WriteFence::default()),
        wrapper.parameter_event_queue(),
        Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        &UI,
    ));
    assert!(wrapper.install_replay_endpoint(Some(Arc::clone(&endpoint))));
    let ticket = endpoint.submit(replay_request(&wrapper, 0.3)).unwrap();
    let (pending, before) = wrapper.prepare_replay().unwrap();
    UI.fetch_add(2, Ordering::SeqCst);
    assert!(wrapper.claim_replay(pending, before).is_none());
    assert_eq!(endpoint.outcome(ticket), Some(Vst3ReplayOutcome::Withheld));
}

#[test]
fn vst3_replay_output_refusal_and_saturation_are_independently_withheld() {
    let changes = HostParameterChanges::new();
    assert!(changes.stage(METER_PARAM, 0, 0.2));
    assert!(changes.replay_output_compatible(GAIN_PARAM, 0.35, &[METER_PARAM]));
    changes.refused.set(1);
    assert!(!changes.replay_output_compatible(GAIN_PARAM, 0.35, &[METER_PARAM]));

    let saturated = HostParameterChanges::new();
    for offset in 0..MAX_QUEUE_POINTS {
        assert!(saturated.stage(GAIN_PARAM, offset as u32, 0.35));
    }
    assert!(!saturated.replay_output_compatible(GAIN_PARAM, 0.35, &[]));
}

#[test]
fn vst3_replay_mismatched_endpoint_clears_old_armed_slot() {
    static UI: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let old = replay_fixture(&mut wrapper);
    let ticket = old.submit(replay_request(&wrapper, 0.8)).unwrap();
    let foreign = Vst3HostState::default();
    let mismatched = Arc::new(Vst3ReplayEndpoint::new(
        Arc::new(Vst3WriteFence::default()),
        foreign.parameter_event_queue(),
        Arc::new(std::sync::atomic::AtomicUsize::new(0)),
        &UI,
    ));
    assert!(!wrapper.install_replay_endpoint(Some(mismatched)));
    let update = HostParameterUpdate {
        param_id: GAIN_PARAM,
        value: 0.4,
        sample_offset: 0,
    };
    let points = block(&mut wrapper, &state, &[update]);
    assert!(points.iter().any(|point| *point == (GAIN_PARAM, 0, 0.4)));
    assert_eq!(old.outcome(ticket), None);
    assert!(old.cancel(ticket));
    assert!(old.release(ticket));
}

#[test]
fn vst3_replay_overwritten_target_contradiction_and_invalid_point_stay_indeterminate() {
    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    for overwritten in [0.8, f64::NAN] {
        *state.output_reports.lock().unwrap() =
            vec![(GAIN_PARAM, overwritten), (GAIN_PARAM, f64::from(0.35_f32))];
        let ticket = endpoint.submit(replay_request(&wrapper, 0.35)).unwrap();
        let output = render(&mut wrapper, 1.0, FRAMES);
        assert!(output.iter().all(|sample| (*sample - 0.35).abs() < 1e-6));
        assert_eq!(
            endpoint.outcome(ticket),
            Some(Vst3ReplayOutcome::Indeterminate)
        );
        assert!(endpoint.release(ticket));
    }
}

#[test]
fn vst3_replay_after_claim_cannot_cancel_and_changed_document_is_indeterminate() {
    struct HeldProcess<'a> {
        reports: Option<std::sync::MutexGuard<'a, Vec<(ParamID, f64)>>>,
        worker: Option<std::thread::JoinHandle<(Vst3Wrapper, Vec<f32>)>>,
    }
    impl Drop for HeldProcess<'_> {
        fn drop(&mut self) {
            drop(self.reports.take());
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    let state = FakeState::new();
    let mut wrapper = running(&state);
    let endpoint = replay_fixture(&mut wrapper);
    let ticket = endpoint.submit(replay_request(&wrapper, 0.75)).unwrap();
    state.block_process_mode.store(-99, Ordering::Release);
    let reports = state.output_reports.lock().unwrap();
    let worker = std::thread::spawn(move || {
        let pcm = render(&mut wrapper, 1.0, FRAMES);
        (wrapper, pcm)
    });
    let mut held = HeldProcess {
        reports: Some(reports),
        worker: Some(worker),
    };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while state.block_process_mode.load(Ordering::Acquire) == -99
        && std::time::Instant::now() < deadline
    {
        std::thread::yield_now();
    }
    assert_ne!(state.block_process_mode.load(Ordering::Acquire), -99);
    assert!(!endpoint.cancel(ticket));
    assert!(!endpoint.release(ticket));
    endpoint.document_revision.fetch_add(2, Ordering::SeqCst);
    drop(held.reports.take());
    let (mut wrapper, pcm) = held.worker.take().unwrap().join().unwrap();
    drop(held);
    assert!(pcm.iter().all(|sample| (*sample - 0.75).abs() < 1e-6));
    assert_eq!(
        endpoint.outcome(ticket),
        Some(Vst3ReplayOutcome::Indeterminate)
    );
    assert!(endpoint.release(ticket));
    assert!(block(&mut wrapper, &state, &[])
        .iter()
        .all(|point| point.0 != GAIN_PARAM));
}
