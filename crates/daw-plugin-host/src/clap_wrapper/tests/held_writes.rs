//! Host writes across failed, refused and inactive blocks.

use super::support::*;
use super::*;

// ── Host writes of a failed `process` call ──────────────────────────

#[test]
fn a_failed_blocks_host_writes_reach_the_block_after_the_first_success() {
    assert_eq!(
        delivered_after_a_failed_block(
            &[write(5, 0, 0.2), write(5, 6, 0.7), write(6, 4, 0.3)],
            &[],
            &[]
        ),
        vec![vec![(5, 0.7), (6, 0.3)]; 2]
    );
}

#[test]
fn a_newer_write_wins_over_a_failed_blocks_write() {
    assert_eq!(
        delivered_after_a_failed_block(
            &[write(5, 0, 0.2), write(6, 4, 0.3)],
            &[],
            &[write(5, 0, 0.9)]
        ),
        vec![vec![(5, 0.9), (6, 0.3)]; 2]
    );
}

#[test]
fn a_value_the_plugin_reported_during_a_failed_block_is_not_overwritten() {
    assert_eq!(
        delivered_after_a_failed_block(
            &[write(5, 0, 0.2), write(6, 4, 0.3)],
            &[PluginParameterEvent::value(5, 0.6)],
            &[]
        ),
        vec![vec![(6, 0.3)]; 2]
    );
}

#[test]
fn a_failed_blocks_write_the_plugin_only_repeated_back_is_still_delivered() {
    assert_eq!(
        delivered_after_a_failed_block(
            &[write(5, 0, 0.2), write(6, 4, 0.3)],
            &[PluginParameterEvent::value(5, 0.2)],
            &[]
        ),
        vec![vec![(5, 0.2), (6, 0.3)]; 2]
    );
}

#[test]
fn a_plugin_that_keeps_failing_is_handed_one_value_per_parameter_when_it_recovers() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();

    for _ in 0..3 {
        failed_block(&mut wrapper, &[write(5, 0, 0.2), write(5, 6, 0.4)]);
    }
    process_one_block_with_updates(&mut wrapper, &[]);
    assert_eq!(received_parameter_values(), Vec::new());
    process_one_block_with_updates(&mut wrapper, &[]);

    assert_eq!(received_parameter_values(), vec![(0, 5, 0.4)]);
}

#[test]
fn a_state_load_discards_a_write_held_from_a_failed_block() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();
    failed_block(&mut wrapper, &[write(5, 0, 0.2)]);

    AudioPlugin::set_state(&mut wrapper, &[]).expect("a stub with no state extension loads");
    // A failed call's write is released only in the block after a success.
    process_one_block_with_updates(&mut wrapper, &[]);
    process_one_block_with_updates(&mut wrapper, &[]);

    assert_eq!(received_parameter_values(), Vec::new());
}

#[test]
fn a_refused_state_load_preserves_a_write_held_from_a_failed_block() {
    unsafe extern "C" fn refuse_state(
        _plugin: *const clap_plugin,
        stream: *const clap_istream,
    ) -> bool {
        let mut bytes = [0u8; 2];
        // SAFETY: The host passes a live stream for the duration of this call.
        let Some(read_stream) = (unsafe { (*stream).read }) else {
            return true;
        };
        // SAFETY: The destination is writable for the requested number of bytes.
        let read = unsafe { read_stream(stream, bytes.as_mut_ptr().cast(), bytes.len() as u64) };

        read != 2 || bytes != [0x42, 0x17]
    }

    let state = clap_sys::ext::state::clap_plugin_state {
        save: None,
        load: Some(refuse_state),
    };
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();

    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        wrapper.state_ext = &raw const state;
        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);

        let error = AudioPlugin::set_state(&mut wrapper, &[0x42, 0x17])
            .expect_err("the plugin refuses the supplied state");
        assert!(matches!(
            error,
            crate::traits::PluginError::Clap(ClapError::StateLoadFailed { .. })
        ));

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 5, 0.2)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
    }
}

#[test]
fn a_control_write_replaces_a_value_held_from_a_failed_block() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    failed_block(&mut wrapper, &[write(5, 0, 0.2), write(6, 4, 0.3)]);

    AudioPlugin::set_parameter(&mut wrapper, 5, 0.9);
    process_one_block_with_updates(&mut wrapper, &[]);
    process_one_block_with_updates(&mut wrapper, &[]);

    assert_eq!(received_parameter_values(), vec![(0, 6, 0.3)]);
}

#[test]
fn values_past_what_can_be_held_are_counted_and_reported_once() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();
    let first: Vec<HostParameterUpdate> = (0..64).map(|id| write(id, 0, 0.25)).collect();
    let second: Vec<HostParameterUpdate> = (100..110).map(|id| write(id, 0, 0.5)).collect();

    failed_block(&mut wrapper, &first);
    assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
    failed_block(&mut wrapper, &second);

    let reports = wrapper.take_dropped_value_reports();
    assert_eq!(reports.len(), 1, "{reports:?}");
    assert!(reports[0].contains("10 parameter writes"), "{reports:?}");
    failed_block(&mut wrapper, &second);
    assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
}

// ── What a held value must yield to ─────────────────────────────────

#[test]
fn a_value_reported_through_flush_while_stopped_replaces_the_held_one() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    failed_block(&mut wrapper, &[write(5, 0, 0.2), write(6, 4, 0.3)]);
    wrapper.processing.request_stop();
    process_one_block_with_updates(&mut wrapper, &[]);

    stage_emitted_events(vec![PluginParameterEvent::value(5, 0.9)]);
    wrapper.host_state.request_parameters_flush();
    assert!(wrapper.flush_parameters_off_audio_thread());
    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(5, 0.9)]
    );
    wrapper.processing.request_start();
    process_one_block_with_updates(&mut wrapper, &[]);
    process_one_block_with_updates(&mut wrapper, &[]);

    assert_eq!(received_parameter_values(), vec![(0, 6, 0.3)]);
}

#[test]
fn a_value_of_the_plugins_own_reported_by_a_failed_call_reaches_the_project() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();
    stage_emitted_events(vec![PluginParameterEvent::value(5, 0.9)]);

    failed_block(&mut wrapper, &[write(5, 0, 0.2), write(6, 4, 0.3)]);
    process_one_block_with_updates(&mut wrapper, &[]);
    process_one_block_with_updates(&mut wrapper, &[]);

    assert_eq!(received_parameter_values(), vec![(0, 6, 0.3)]);
    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(5, 0.9)]
    );
}

#[test]
fn an_echo_of_an_earlier_point_from_a_failed_call_is_not_the_plugins_own_value() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();
    stage_emitted_events(vec![PluginParameterEvent::value(5, 0.1)]);

    FAILS_PROCESS.store(true, Ordering::Relaxed);
    long_block(&mut wrapper, &[write(5, 0, 0.1), write(5, 100, 0.5)]);
    FAILS_PROCESS.store(false, Ordering::Relaxed);
    long_block(&mut wrapper, &[]);
    long_block(&mut wrapper, &[]);

    assert_eq!(received_parameter_values(), vec![(0, 5, 0.5)]);
    assert_eq!(captured_events(&wrapper), Vec::new());
}

#[test]
fn a_value_reported_by_set_parameters_flush_replaces_the_held_one() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut wrapper = failing_recording_wrapper();
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    failed_block(&mut wrapper, &[write(6, 0, 0.3), write(7, 4, 0.4)]);

    stage_emitted_events(vec![PluginParameterEvent::value(6, 0.9)]);
    AudioPlugin::set_parameter(&mut wrapper, 5, 0.5);
    process_one_block_with_updates(&mut wrapper, &[]);
    process_one_block_with_updates(&mut wrapper, &[]);

    assert_eq!(received_parameter_values(), vec![(0, 7, 0.4)]);
}

#[test]
fn the_last_value_of_the_plugins_own_from_a_failed_call_is_what_the_project_hears() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for layout in [stereo_layout(), AudioBusLayout::portless()] {
        let mut plugin = failing_recording_wrapper_over(layout);
        stage_emitted_events(vec![
            PluginParameterEvent::value(5, 0.9),
            PluginParameterEvent::value(5, 0.8),
            PluginParameterEvent::value(5, 0.2),
        ]);

        failed_block(&mut plugin, &[write(5, 0, 0.2), write(5, 6, 0.7)]);
        process_one_block_with_updates(&mut plugin, &[]);
        process_one_block_with_updates(&mut plugin, &[]);

        assert_eq!(received_parameter_values(), Vec::new());
        assert_eq!(
            captured_events(&plugin),
            vec![PluginParameterEvent::value(5, 0.8)]
        );
    }
}

#[test]
fn a_failed_call_reporting_a_held_write_that_did_not_fit_discards_it() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let first: Vec<HostParameterUpdate> = (0..64).map(|id| write(id, 0, 0.25)).collect();
    let second: Vec<HostParameterUpdate> = (100..110).map(|id| write(id, 0, 0.5)).collect();
    for layout in [stereo_layout(), AudioBusLayout::portless()] {
        let mut wrapper = failing_recording_wrapper_over(layout);
        failed_block(&mut wrapper, &first);
        process_one_block_with_updates(&mut wrapper, &[]);
        // Ten of the first block's writes do not fit beside the second's.
        stage_emitted_events(vec![PluginParameterEvent::value(60, 0.9)]);
        failed_block(&mut wrapper, &second);
        process_one_block_with_updates(&mut wrapper, &[]);
        process_one_block_with_updates(&mut wrapper, &[]);

        assert_the_nine_others_and_not_60_were_delivered();
        assert_eq!(
            captured_events(&wrapper),
            vec![PluginParameterEvent::value(60, 0.9)]
        );
    }
}

#[test]
fn a_successful_call_reporting_a_held_write_that_did_not_fit_discards_it() {
    let _guard = held_write_test_guard();
    let first: Vec<HostParameterUpdate> = (0..64).map(|id| write(id, 0, 0.25)).collect();
    let second: Vec<HostParameterUpdate> = (100..110).map(|id| write(id, 0, 0.5)).collect();
    for layout in [stereo_layout(), AudioBusLayout::portless()] {
        stage_emitted_events(Vec::new());
        let mut wrapper = start_refusing_recording_wrapper_over(layout);
        process_one_block_with_updates(&mut wrapper, &first);
        HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);

        stage_emitted_events(vec![PluginParameterEvent::value(60, 0.9)]);
        process_one_block_with_updates(&mut wrapper, &second);
        stage_emitted_events(Vec::new());
        process_one_block_with_updates(&mut wrapper, &[]);
        process_one_block_with_updates(&mut wrapper, &[]);

        assert_the_nine_others_and_not_60_were_delivered();
        assert_eq!(
            captured_events(&wrapper),
            vec![PluginParameterEvent::value(60, 0.9)]
        );
    }
}

#[test]
fn a_report_of_the_last_written_value_takes_back_an_earlier_value_of_the_plugins_own() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    for layout in [stereo_layout(), AudioBusLayout::portless()] {
        let (delivered, captured) = after_a_failed_block_reporting(
            layout,
            &[write(5, 0, 0.2), write(5, 6, 0.5)],
            &[0.9, 0.5],
        );

        assert_eq!(delivered, vec![(0, 5, 0.5)]);
        assert_eq!(captured, Vec::new());
    }
}

#[test]
fn a_report_rounded_to_single_precision_is_an_echo() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    let (delivered, captured) = after_a_failed_block_reporting(
        stub_audio_layout(),
        &[write(5, 0, 0.1)],
        &[f64::from(0.1f32)],
    );

    assert_eq!(delivered, vec![(0, 5, 0.1)]);
    assert_eq!(captured, Vec::new());
}

// ── A failed block's writes wait for a success ──────────────────────

#[test]
fn a_value_that_fails_the_plugin_is_resent_once_and_then_dropped() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        POISONED_CALLS.store(0, Ordering::Relaxed);

        assert_eq!(handed(&mut wrapper, &[write(5, 0, POISON)]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(POISONED_CALLS.load(Ordering::Relaxed), 1);
        take_pending_process_refusal_signal();

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(POISONED_CALLS.load(Ordering::Relaxed), 2);
        assert!(take_pending_process_refusal_signal());

        for _ in 0..3 {
            assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        }
        assert_eq!(POISONED_CALLS.load(Ordering::Relaxed), 2);
        assert_one_loss_reported(&mut wrapper, "1 parameter writes");
    }
}

#[test]
fn a_failed_blocks_write_arrives_once_in_the_block_after_the_first_success() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 5, 0.2)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
    }
}

#[test]
fn a_newer_block_write_replaces_a_waiting_one() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        // Written while the value still waits, at the head and later.
        for offset in [0, 4] {
            failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
            assert_eq!(
                handed(&mut wrapper, &[write(5, offset, 0.9)]),
                vec![(offset, 5, 0.9)]
            );
            assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        }

        // Written in the block that carries it, later than the head.
        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(
            handed(&mut wrapper, &[write(5, 4, 0.9)]),
            vec![(0, 5, 0.2), (4, 5, 0.9)]
        );
    }
}

#[test]
fn a_value_reported_by_a_successful_call_replaces_a_waiting_one() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = stub_wrapper_over(layout, echoing_plugin_ptr());
        received_parameter_values();
        stage_emitted_events(Vec::new());
        // SAFETY: the stub is a leaked box only this wrapper names.
        let plugin = unsafe { &mut *(wrapper.plugin as *mut clap_plugin) };
        plugin.process = Some(stub_process_failing_or_recording);

        failed_block(&mut wrapper, &[write(5, 0, 0.2), write(6, 0, 0.3)]);
        FAILS_PROCESS.store(false, Ordering::Relaxed);
        // The recording path clears the staged reports, so report through
        // the echoing stub for the successful call.
        plugin.process = Some(stub_process_echoing_inputs);
        stage_emitted_events(vec![PluginParameterEvent::value(5, 0.9)]);
        process_one_block(&mut wrapper);
        plugin.process = Some(stub_process_failing_or_recording);

        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 6, 0.3)]);
    }
}

#[test]
fn a_newer_value_that_fails_gets_its_own_attempts() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        failed_block(&mut wrapper, &[write(5, 0, 0.3)]);

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 5, 0.3)]);
        assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
    }
}

/// Neither a stop and start nor a `flush` in between is a success, carries
/// the write or spends its resend.
#[test]
fn a_stop_start_and_an_idle_flush_leave_a_waiting_write_waiting() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        wrapper.params_ext = &raw const EMITTING_PARAMS;

        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        wrapper.processing.request_stop();
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        wrapper.host_state.request_parameters_flush();
        assert!(wrapper.flush_parameters_off_audio_thread());
        wrapper.processing.request_start();

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 5, 0.2)]);
    }
}

/// A resend a stopped block took from the store is still a resend.
#[test]
fn a_resend_held_back_by_a_stop_is_still_dropped_when_it_fails() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        wrapper.processing.request_stop();
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        wrapper.processing.request_start();
        failed_block(&mut wrapper, &[]);

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_one_loss_reported(&mut wrapper, "1 parameter writes");
    }
}

#[test]
fn a_write_from_a_block_never_handed_does_not_wait_for_a_success() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        wrapper.processing.request_stop();
        assert_eq!(handed(&mut wrapper, &[write(6, 4, 0.3)]), Vec::new());
        wrapper.processing.request_start();

        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 6, 0.3)]);
    }
}

#[test]
fn a_failing_block_drops_its_resends_and_keeps_its_own_writes() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        failed_block(&mut wrapper, &[write(6, 4, 0.3)]);

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 6, 0.3)]);
        assert_one_loss_reported(&mut wrapper, "1 parameter writes");
    }
}

/// Ten new writes leave room for 54 of 64 waiting ones, so the resends and
/// the block's own writes share one failing list.
#[test]
fn a_failing_block_of_resends_and_new_writes_drops_exactly_the_resends() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    let first: Vec<HostParameterUpdate> = (0..64).map(|id| write(id, 0, 0.25)).collect();
    let second: Vec<HostParameterUpdate> = (100..110).map(|id| write(id, 0, 0.5)).collect();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        failed_block(&mut wrapper, &first);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        failed_block(&mut wrapper, &second);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());

        let delivered: Vec<u32> = handed(&mut wrapper, &[])
            .into_iter()
            .map(|(_, param_id, _)| param_id)
            .collect();
        let expected: Vec<u32> = (54..64).chain(100..110).collect();
        assert_eq!(delivered, expected);
        assert_one_loss_reported(&mut wrapper, "54 parameter writes");
    }
}

/// With the store full, a parameter a lost block wrote twice is one loss.
#[test]
fn a_stopped_block_counts_a_parameter_it_has_no_room_for_once() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    let full: Vec<HostParameterUpdate> = (0..64).map(|id| write(id, 0, 0.25)).collect();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        wrapper.processing.request_stop();
        process_one_block_with_updates(&mut wrapper, &full);
        // Sixty-two held writes ride along, leaving two slots for these.
        process_one_block_with_updates(&mut wrapper, &[write(100, 0, 0.2), write(100, 4, 0.3)]);

        assert_eq!(wrapper.held_host_writes.dropped, 1);
    }
}

#[test]
fn a_failed_block_counts_a_parameter_it_has_no_room_for_once() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    let full: Vec<HostParameterUpdate> = (0..64).map(|id| write(id, 0, 0.25)).collect();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        failed_block(&mut wrapper, &full);
        failed_block(&mut wrapper, &[write(100, 0, 0.2), write(100, 4, 0.3)]);

        assert_eq!(wrapper.held_host_writes.dropped, 1);
    }
}

#[test]
fn a_failing_resend_allocates_nothing() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        // The stub's own locks allocate on their first use.
        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        FAILS_PROCESS.store(true, Ordering::Relaxed);

        let before = crate::allocation_counter::allocation_count();
        process_one_block_with_updates(&mut wrapper, &[]);
        let after = crate::allocation_counter::allocation_count();

        FAILS_PROCESS.store(false, Ordering::Relaxed);
        assert_eq!(after - before, 0);
        assert_one_loss_reported(&mut wrapper, "1 parameter writes");
    }
}

#[test]
fn a_resend_that_fails_beside_a_newer_write_is_counted_and_the_newer_one_waits() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        // This block carries the resend at its head and the newer write.
        failed_block(&mut wrapper, &[write(5, 4, 0.9)]);

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 5, 0.9)]);
        assert_one_loss_reported(&mut wrapper, "1 parameter writes");
    }
}

#[test]
fn a_write_made_while_a_reactivation_is_refused_replaces_the_failed_one() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);

        switch_off(&mut wrapper);
        assert_eq!(handed(&mut wrapper, &[write(5, 0, 0.9)]), Vec::new());
        switch_on(&mut wrapper);

        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 5, 0.9)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
    }
}

#[test]
fn a_write_made_while_inactive_arrives_after_reactivation() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);

        switch_off(&mut wrapper);
        assert_eq!(handed(&mut wrapper, &[write(5, 4, 0.9)]), Vec::new());
        switch_on(&mut wrapper);

        assert_eq!(handed(&mut wrapper, &[]), vec![(0, 5, 0.9)]);
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
    }
}

#[test]
fn an_inactive_block_holds_its_write_without_calling_the_plugin_or_allocating() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        switch_off(&mut wrapper);
        // SAFETY: the stub is a leaked box only this wrapper names.
        let plugin = unsafe { &mut *(wrapper.plugin as *mut clap_plugin) };
        plugin.start_processing = Some(counted_start_processing);
        plugin.stop_processing = Some(counted_stop_processing);
        plugin.process = Some(counted_process);
        INACTIVE_PLUGIN_CALLS.store(0, Ordering::Relaxed);
        // A recovery asks even an inactive instance to start again.
        wrapper.processing.request_start();

        let before = crate::allocation_counter::allocation_count();
        process_one_block_with_updates(&mut wrapper, &[write(5, 0, 0.9)]);
        let after = crate::allocation_counter::allocation_count();

        assert_eq!(after - before, 0);
        assert_eq!(INACTIVE_PLUGIN_CALLS.load(Ordering::Relaxed), 0);
        assert_eq!(wrapper.held_host_writes.len(), 1);
    }
}

#[test]
fn an_inactive_instance_counts_no_channel_message_as_withheld() {
    let _guard = held_write_test_guard();
    let _dialects = dialect_guard();
    let _hint = refusal_hint_guard();
    let mut wrapper = load_with_note_ports(&[clap_sys::ext::note_ports::CLAP_NOTE_DIALECT_CLAP]);
    switch_off(&mut wrapper);

    process_events(&mut wrapper, &keys_around_channel_messages(), &[]);

    assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
}

#[test]
fn restoring_state_while_inactive_clears_a_write_made_while_inactive() {
    let _guard = held_write_test_guard();
    let _hint = refusal_hint_guard();
    for layout in both_layouts() {
        let mut wrapper = failing_recording_wrapper_over(layout);
        switch_off(&mut wrapper);
        assert_eq!(handed(&mut wrapper, &[write(5, 0, 0.2)]), Vec::new());

        AudioPlugin::set_state(&mut wrapper, &[]).expect("a stub with no state extension loads");
        switch_on(&mut wrapper);

        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert_eq!(handed(&mut wrapper, &[]), Vec::new());
        assert!(wrapper.held_host_writes.is_empty());
        assert_eq!(wrapper.take_dropped_value_reports(), Vec::<String>::new());
    }
}

/// An offline render has no later block, and an inactive instance has no
/// later call, so what still waits is lost. A live active instance's
/// project keeps its own values.
#[test]
fn an_offline_or_inactive_instance_counts_waiting_writes_as_lost_when_it_drops() {
    const CHILD: &str = "SOURDAW_CLAP_OFFLINE_DROP_CHILD";
    let name = "clap_wrapper::tests::held_writes::an_offline_or_inactive_instance_counts_waiting_writes_as_lost_when_it_drops";
    if let Ok(case) = std::env::var(CHILD) {
        let mode = if case == "offline" {
            ProcessMode::Offline
        } else {
            ProcessMode::Realtime
        };
        let mut wrapper = load_render_fake(RENDER_ACCEPTING_PLUGIN_ID, mode)
            .expect("the render fake loads in either mode");
        // SAFETY: the fake is a leaked box only this wrapper names.
        let plugin = unsafe { &mut *(wrapper.plugin as *mut clap_plugin) };
        plugin.process = Some(stub_process_failing_or_recording);
        failed_block(&mut wrapper, &[write(5, 0, 0.2), write(6, 4, 0.3)]);
        if case == "inactive" {
            switch_off(&mut wrapper);
        }
        drop(wrapper);
        return;
    }

    for (mode, times) in [("offline", 1), ("live", 0), ("inactive", 1)] {
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([name, "--exact", "--nocapture"])
            .env(CHILD, mode)
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&output.stderr);
        assert!(output.status.success(), "{said}");
        assert_eq!(
            said.matches("parameter writes so far").count(),
            times,
            "{mode}: {said}"
        );
        assert_eq!(
            said.matches("2 parameter writes").count(),
            times,
            "{mode}: {said}"
        );
    }
}

#[test]
fn a_drop_reports_the_total_again_when_it_counts_more_after_an_earlier_line() {
    const CHILD: &str = "SOURDAW_CLAP_LATE_LOSS_CHILD";
    let name = "clap_wrapper::tests::held_writes::a_drop_reports_the_total_again_when_it_counts_more_after_an_earlier_line";
    if let Ok(case) = std::env::var(CHILD) {
        let mut wrapper = failing_recording_wrapper();
        failed_block(&mut wrapper, &[write(5, 0, 0.2)]);
        handed(&mut wrapper, &[]);
        failed_block(&mut wrapper, &[]);
        assert_one_loss_reported(&mut wrapper, "1 parameter writes");
        switch_off(&mut wrapper);
        if case == "waiting" {
            handed(&mut wrapper, &[write(5, 0, 0.3), write(6, 0, 0.4)]);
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
            said.matches("parameter writes so far").count(),
            lines,
            "{case}: {said}"
        );
        assert_eq!(
            said.matches("3 parameter writes").count(),
            lines,
            "{case}: {said}"
        );
    }
}

#[test]
fn an_echo_from_a_successful_call_is_still_not_reported() {
    let _guard = held_write_test_guard();
    for layout in [stereo_layout(), AudioBusLayout::portless()] {
        stage_emitted_events(vec![
            PluginParameterEvent::value(5, 0.1),
            PluginParameterEvent::value(9, 0.7),
        ]);
        let mut wrapper = stub_wrapper_over(layout, echoing_plugin_ptr());
        let writes = [write(5, 0, 0.1), write(5, 100, 0.5)];

        long_block(&mut wrapper, &writes);
        assert_eq!(
            captured_events(&wrapper),
            vec![PluginParameterEvent::value(9, 0.7)]
        );

        stage_emitted_events(vec![PluginParameterEvent::value(5, 0.9)]);
        long_block(&mut wrapper, &writes);
        assert_eq!(captured_events(&wrapper), Vec::new());
    }
}
