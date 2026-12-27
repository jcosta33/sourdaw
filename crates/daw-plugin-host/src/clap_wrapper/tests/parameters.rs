//! Parameter names, text, event capture and flush.

use super::support::*;
use super::*;

// ── Parameter names are read within their own bounds ──────────────────

#[test]
fn bounded_parameter_name_reads_a_terminated_name_and_refuses_an_unterminated_one() {
    let mut terminated = [0 as std::os::raw::c_char; 64];
    let name: Vec<std::os::raw::c_char> = b"Gain\0"
        .iter()
        .map(|byte| *byte as std::os::raw::c_char)
        .collect();
    terminated[..name.len()].copy_from_slice(&name);
    assert_eq!(bounded_clap_name(&terminated).as_deref(), Some("Gain"));

    let unterminated = [b'x' as std::os::raw::c_char; 64];
    assert_eq!(
        bounded_clap_name(&unterminated),
        None,
        "a name with no terminator inside its own array cannot be read as a C string"
    );
}

#[test]
fn a_parameter_whose_name_fills_its_array_is_skipped_not_read_past_it() {
    use clap_sys::string_sizes::{CLAP_NAME_SIZE, CLAP_PATH_SIZE};

    unsafe extern "C" fn unterminated_parameter_count(_plugin: *const clap_plugin) -> u32 {
        1
    }

    unsafe extern "C" fn unterminated_parameter_info(
        _plugin: *const clap_plugin,
        index: u32,
        info: *mut clap_param_info,
    ) -> bool {
        if index != 0 || info.is_null() {
            return false;
        }
        // SAFETY: `clap_param_info` is integers, floats, char arrays and a raw
        // pointer, for all of which all-zero bytes are valid.
        let mut parameter: clap_param_info = unsafe { mem::zeroed() };
        // Every name byte set, no terminator: the exact array that made
        // `CStr::from_ptr` read past `name` and into `module`.
        parameter.name = [b'n' as std::os::raw::c_char; CLAP_NAME_SIZE];
        parameter.module = [0; CLAP_PATH_SIZE];
        parameter.id = 11;
        parameter.min_value = 0.0;
        parameter.max_value = 1.0;
        parameter.default_value = 0.5;
        // SAFETY: non-null (checked above); the host passes a live, writable out-param.
        unsafe { *info = parameter };
        true
    }

    static UNTERMINATED_PARAMETERS: clap_plugin_params = clap_plugin_params {
        count: Some(unterminated_parameter_count),
        get_info: Some(unterminated_parameter_info),
        get_value: None,
        value_to_text: None,
        text_to_value: None,
        flush: None,
    };

    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    wrapper.params_ext = &raw const UNTERMINATED_PARAMETERS;

    assert!(
            AudioPlugin::get_parameters(&wrapper).is_empty(),
            "a parameter whose name cannot be read within its own bounds is skipped, like one whose get_info refused"
        );
}

#[test]
fn the_parameter_list_carries_step_count_and_flags_but_asks_for_no_text() {
    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    wrapper.params_ext = &raw const COUNTED_TEXT_PARAMETERS;
    TEXT_PARAMETER_TEXT_CALLS.store(0, std::sync::atomic::Ordering::SeqCst);

    let parameters = AudioPlugin::get_parameters(&wrapper);

    assert_eq!(
        TEXT_PARAMETER_TEXT_CALLS.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "enumeration runs under the control gate, so it makes no text callback"
    );
    assert!(parameters
        .iter()
        .all(|parameter| parameter.display_text.is_none()));

    let shape = &parameters[0];
    assert_eq!(shape.step_count, 4);
    assert!(shape.is_list);
    assert!(shape.is_read_only);
    assert!(
        !shape.is_automatable,
        "a read-only parameter is never automatable"
    );

    let level = &parameters[1];
    assert_eq!(level.step_count, 0);
    assert!(!level.is_list);
    assert!(!level.is_read_only);
    assert!(level.is_automatable);
}

#[test]
fn a_stepped_parameter_counts_the_span_of_a_finite_range() {
    assert_eq!(clap_step_count(&stepped_info(-2.0, 2.0)), 4);
    assert_eq!(clap_step_count(&stepped_info(0.0, 1.0)), 1);
    assert_eq!(clap_step_count(&stepped_info(0.0, 12.0)), 12);
    assert_eq!(clap_step_count(&stepped_info(0.0, 0.0)), 1);
}

#[test]
fn a_stepped_parameter_with_a_non_finite_range_is_continuous() {
    for (min_value, max_value) in [
        (f64::NAN, 1.0),
        (0.0, f64::NAN),
        (f64::NEG_INFINITY, 1.0),
        (0.0, f64::INFINITY),
        (f64::NEG_INFINITY, f64::INFINITY),
        (f64::INFINITY, f64::INFINITY),
        (-f64::MAX, f64::MAX),
    ] {
        assert_eq!(
            clap_step_count(&stepped_info(min_value, max_value)),
            0,
            "range {min_value}..{max_value} has no span to count"
        );
    }
}

#[test]
fn the_text_of_a_value_comes_from_the_plugin() {
    let mut wrapper = stub_wrapper(stub_plugin_ptr());
    wrapper.params_ext = &raw const TEXT_PARAMETERS;

    assert_eq!(
        AudioPlugin::parameter_value_text(&wrapper, 21, 3.0).as_deref(),
        Some("Saw 3")
    );
    assert_eq!(AudioPlugin::parameter_value_text(&wrapper, 22, 0.5), None);
}

// ── Plugin → host parameter events (#2984) ──────────────────────────
//
// Before this, the output list accepted every event and discarded it, so a
// user turning a knob in a plugin's own editor changed the plugin and told
// the host nothing. These pin what now reaches the host and what does not.

/// AC-001. Reverting `out_events` to a list that answers `true` and discards
/// — which is what it was — leaves this queue empty.
#[test]
fn a_value_the_plugin_emits_during_process_reaches_the_host() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![PluginParameterEvent::value(12, 0.75)]);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());

    process_one_block(&mut wrapper);

    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(12, 0.75)]
    );
}

/// AC-003. The bracket has to survive the crossing in order, or a recorder
/// cannot tell one held ride from a run of separate nudges.
#[test]
fn a_bracketed_ride_reaches_the_host_with_its_gesture_boundaries_in_order() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![
        PluginParameterEvent::gesture_begin(4),
        PluginParameterEvent::value(4, 0.2),
        PluginParameterEvent::value(4, 0.6),
        PluginParameterEvent::gesture_end(4),
    ]);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());

    process_one_block(&mut wrapper);

    assert_eq!(
        captured_events(&wrapper),
        vec![
            PluginParameterEvent::gesture_begin(4),
            PluginParameterEvent::value(4, 0.2),
            PluginParameterEvent::value(4, 0.6),
            PluginParameterEvent::gesture_end(4),
        ]
    );
    assert_eq!(emit_answers(), vec![true; 4]);
}

/// A plugin with no audio ports still gets `process()` and still owes the
/// host its output events — a note effect's editor is not a second-class one.
#[test]
fn a_portless_plugins_events_reach_the_host_too() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![PluginParameterEvent::value(1, 0.3)]);
    let mut wrapper = stub_wrapper_over(AudioBusLayout::portless(), emitting_plugin_ptr());

    process_one_block(&mut wrapper);

    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(1, 0.3)]
    );
}

/// The event types this host has no path for are absorbed as they always
/// were: answering `false` would have a plugin retry a note-end forever.
#[test]
fn an_event_the_host_does_not_model_is_absorbed_rather_than_captured() {
    let queue = PluginParameterEventQueue::default();
    let list = capture_output_events(&queue);
    let note = clap_event_note {
        header: clap_event_header {
            size: mem::size_of::<clap_event_note>() as u32,
            time: 0,
            space_id: CLAP_CORE_EVENT_SPACE_ID,
            type_: CLAP_EVENT_NOTE_ON,
            flags: 0,
        },
        note_id: -1,
        port_index: 0,
        channel: 0,
        key: 60,
        velocity: 1.0,
    };

    // SAFETY: `list` borrows the live `queue`, and the header heads a correctly
    // sized stack note event.
    let accepted = unsafe { output_events_try_push(&list, &note.header) };

    assert!(accepted);
    assert!(!queue.has_pending());
}

/// Event spaces other than the core one carry other vendors' event layouts.
/// Reading one as a `clap_event_param_value` reads a struct that is not
/// there and publishes whatever the bytes happened to be.
#[test]
fn an_event_from_a_foreign_event_space_is_not_read_as_a_parameter() {
    let queue = PluginParameterEventQueue::default();
    let list = capture_output_events(&queue);
    let mut event = param_value_event(3, 0.9);
    event.header.space_id = CLAP_CORE_EVENT_SPACE_ID + 1;

    // SAFETY: `list` borrows the live `queue`, and the header heads a correctly
    // sized stack event.
    let accepted = unsafe { output_events_try_push(&list, &event.header) };

    assert!(accepted, "a foreign space is absorbed, not refused");
    assert!(!queue.has_pending());
}

/// A plugin that under-declares its event's size is describing a shorter
/// allocation than the cast reads. The same refusal the scanner already
/// makes for a parameter name that never terminates.
#[test]
fn an_undersized_parameter_event_is_refused_rather_than_read_past() {
    let queue = PluginParameterEventQueue::default();
    let list = capture_output_events(&queue);
    let mut value = param_value_event(3, 0.9);
    value.header.size = mem::size_of::<clap_event_header>() as u32;
    let mut gesture = gesture_event(3, true);
    gesture.header.size = 1;

    // SAFETY: `list` borrows the live `queue`; the header heads a full stack event
    // whose declared size is deliberately short, which the callee checks first.
    assert!(unsafe { output_events_try_push(&list, &value.header) });
    // SAFETY: as above.
    assert!(unsafe { output_events_try_push(&list, &gesture.header) });

    assert!(!queue.has_pending());
}

/// Non-finite parameter values cannot be represented over JSON IPC, and the
/// renderer's batch validator rejects an entire `plugin-parameter-events`
/// batch if any element carries one — dropping valid edits and `gesture_end`
/// boundaries with it.
#[test]
fn read_output_event_rejects_non_finite_parameter_values() {
    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let event = param_value_event(4, value);
        // SAFETY: `event.header` heads a correctly sized stack `clap_event_param_value`.
        let parsed = unsafe { read_output_event(&event.header) };
        assert!(
            parsed.is_none(),
            "non-finite value {value:?} must not be admitted as a parameter event"
        );
    }

    for value in [0.0, 0.25, -1.0] {
        let event = param_value_event(4, value);
        // SAFETY: `event.header` heads a correctly sized stack `clap_event_param_value`.
        let parsed = unsafe { read_output_event(&event.header) };
        assert_eq!(
            parsed,
            Some(PluginParameterEvent::value(4, value)),
            "finite value {value} must still be admitted"
        );
    }
}

/// A plugin emitting a non-finite parameter value inside a gesture during
/// `process` must have only the bad readings absorbed so valid edits and the
/// closing `gesture_end` survive intact, without counting a queue overflow or
/// signalling `false` (which would cause the plugin to stop pushing or retry).
#[test]
fn a_mixed_process_batch_drops_non_finite_values_and_keeps_valid_edits_and_gestures() {
    let _guard = EMIT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    stage_emitted_events(vec![
        PluginParameterEvent::gesture_begin(4),
        PluginParameterEvent::value(4, 0.2),
        PluginParameterEvent::value(4, f64::NAN),
        PluginParameterEvent::value(4, f64::INFINITY),
        PluginParameterEvent::value(4, f64::NEG_INFINITY),
        PluginParameterEvent::value(4, 0.6),
        PluginParameterEvent::gesture_end(4),
    ]);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());

    process_one_block(&mut wrapper);

    assert_eq!(
        captured_events(&wrapper),
        vec![
            PluginParameterEvent::gesture_begin(4),
            PluginParameterEvent::value(4, 0.2),
            PluginParameterEvent::value(4, 0.6),
            PluginParameterEvent::gesture_end(4),
        ]
    );
    assert_eq!(
        emit_answers(),
        vec![true; 7],
        "non-finite events are absorbed so the plugin finishes pushing the rest of the block"
    );
    assert_eq!(
        wrapper.parameter_event_queue().take_dropped(),
        0,
        "absorbing non-finite events must not count as a queue overflow drop"
    );
}

/// The off-audio-thread flush path uses `capture_output_events` rather than
/// `capture_host_write_events` and must enforce the same non-finite refusal.
#[test]
fn an_off_audio_thread_flush_drops_non_finite_values_and_keeps_valid_edits_and_gestures() {
    let _guard = EMIT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    stage_emitted_events(vec![
        PluginParameterEvent::gesture_begin(8),
        PluginParameterEvent::value(8, 0.25),
        PluginParameterEvent::value(8, f64::NAN),
        PluginParameterEvent::value(8, f64::INFINITY),
        PluginParameterEvent::value(8, f64::NEG_INFINITY),
        PluginParameterEvent::value(8, 0.75),
        PluginParameterEvent::gesture_end(8),
    ]);
    FLUSH_CALLS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    wrapper.processing.request_stop();
    wrapper.host_state.request_parameters_flush();

    assert!(wrapper.flush_parameters_off_audio_thread());

    assert_eq!(FLUSH_CALLS.load(Ordering::Relaxed), 1);
    assert_eq!(
        captured_events(&wrapper),
        vec![
            PluginParameterEvent::gesture_begin(8),
            PluginParameterEvent::value(8, 0.25),
            PluginParameterEvent::value(8, 0.75),
            PluginParameterEvent::gesture_end(8),
        ]
    );
    assert_eq!(emit_answers(), vec![true; 7]);
    assert_eq!(wrapper.parameter_event_queue().take_dropped(), 0);
}

/// Mirroring `Vst3Wrapper::set_parameter`: a non-finite host write must
/// never be flushed into a CLAP plugin.
#[test]
fn set_parameter_refuses_non_finite_values_without_flushing_the_plugin() {
    let _guard = EMIT_TEST_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    stage_emitted_events(Vec::new());
    FLUSH_CALLS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;

    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        AudioPlugin::set_parameter(&mut wrapper, 8, value);
    }
    assert_eq!(
        FLUSH_CALLS.load(Ordering::Relaxed),
        0,
        "non-finite host writes must not invoke params.flush"
    );

    AudioPlugin::set_parameter(&mut wrapper, 8, 0.5);
    assert_eq!(
        FLUSH_CALLS.load(Ordering::Relaxed),
        1,
        "finite host writes must still invoke params.flush"
    );
}

/// CLAP defines `false` from `try_push`, and it is the truthful answer to a
/// queue with no room: the plugin may send the event again on its next
/// block, where an acceptance would have lost it for good.
#[test]
fn a_full_queue_refuses_the_plugins_push_rather_than_pretending_to_take_it() {
    let queue = PluginParameterEventQueue::with_capacity(1);
    let list = capture_output_events(&queue);
    let first = param_value_event(1, 0.1);
    let second = param_value_event(2, 0.2);

    // SAFETY: `list` borrows the live `queue`, and the header heads a correctly
    // sized stack event.
    assert!(unsafe { output_events_try_push(&list, &first.header) });
    // SAFETY: as above.
    assert!(!unsafe { output_events_try_push(&list, &second.header) });

    assert_eq!(queue.take_dropped(), 1);
}

#[test]
fn a_null_event_or_list_is_refused_rather_than_dereferenced() {
    let queue = PluginParameterEventQueue::default();
    let list = capture_output_events(&queue);
    let value = param_value_event(1, 0.1);

    // SAFETY: the callee checks both pointers for null before any dereference;
    // `list` borrows the live `queue`.
    assert!(!unsafe { output_events_try_push(&list, ptr::null()) });
    // SAFETY: as above; the header heads a correctly sized stack event.
    assert!(!unsafe { output_events_try_push(ptr::null(), &value.header) });
}

/// The suppressing list is handed to third-party code on the same terms as
/// the ordinary one, so it owes the same refusal. A plugin that pushes a null
/// header must be told no, not dereferenced.
#[test]
fn the_host_write_list_refuses_a_null_event_or_list_rather_than_dereferencing_it() {
    let queue = PluginParameterEventQueue::default();
    let written = [param_value_event(1, 0.0)];
    let mut capture = HostWriteCapture {
        queue: &queue,
        written: &written,
        moved: Cell::new(0),
        own: [const { Cell::new(None) }; MAX_PARAMETER_EVENTS],
    };
    let list = capture_host_write_events(&mut capture);
    let value = param_value_event(2, 0.1);

    // SAFETY: the callee checks both pointers for null before any dereference;
    // `list` borrows the live stack `capture`.
    assert!(!unsafe { host_write_try_push(&list, ptr::null()) });
    // SAFETY: as above; the header heads a correctly sized stack event.
    assert!(!unsafe { host_write_try_push(ptr::null(), &value.header) });

    let mut taken = Vec::new();
    queue.drain(&mut taken);
    assert!(taken.is_empty());
}

/// A list with no capture behind it can only come from the host building one
/// wrong. Absorbed rather than refused, exactly as the ordinary list does with
/// a null queue: a refusal would have the plugin re-send an event no capture
/// exists to take.
#[test]
fn the_host_write_list_absorbs_an_event_when_it_carries_no_capture() {
    let value = param_value_event(2, 0.1);
    let list = clap_output_events {
        ctx: ptr::null_mut(),
        try_push: Some(host_write_try_push),
    };

    // SAFETY: `list` is a live stack list whose null `ctx` the callee checks
    // before use; the header heads a correctly sized stack event.
    unsafe {
        assert!(host_write_try_push(&list, &value.header));
    }
}

/// AC-002. `request_flush` exists precisely for the plugin that is not being
/// handed blocks — transport stopped, editor open — and until this the
/// callback was a comment.
#[test]
fn a_flush_the_plugin_requested_runs_off_the_audio_thread_and_captures() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![PluginParameterEvent::value(8, 0.44)]);
    FLUSH_CALLS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    wrapper.processing.request_stop();
    wrapper.host_state.request_parameters_flush();

    assert!(wrapper.flush_parameters_off_audio_thread());

    assert_eq!(FLUSH_CALLS.load(Ordering::Relaxed), 1);
    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(8, 0.44)]
    );
}

/// `flush` is `[audio-thread]` while the plugin is processing, and its output
/// comes back through `process()` there anyway. Calling it from here would
/// break the format's own threading rule for no gain.
#[test]
fn a_flush_request_that_arrives_while_processing_is_left_to_the_next_block() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![PluginParameterEvent::value(8, 0.44)]);
    FLUSH_CALLS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    wrapper.host_state.request_parameters_flush();
    // The gate's audio-thread truth, reached the only way a block does.
    process_one_block(&mut wrapper);
    captured_events(&wrapper);
    assert!(wrapper.processing.is_processing());

    assert!(!wrapper.flush_parameters_off_audio_thread());

    assert_eq!(FLUSH_CALLS.load(Ordering::Relaxed), 0);
}

/// The flag is taken whatever happens next, or a request answered by the
/// audio path would flush again the moment the plugin stopped.
#[test]
fn a_flush_request_is_spent_by_the_visit_that_read_it() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(Vec::new());
    FLUSH_CALLS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    wrapper.processing.request_stop();
    wrapper.host_state.request_parameters_flush();

    assert!(wrapper.flush_parameters_off_audio_thread());
    assert!(
        !wrapper.flush_parameters_off_audio_thread(),
        "a second visit with nothing pending must not call the plugin again"
    );

    assert_eq!(FLUSH_CALLS.load(Ordering::Relaxed), 1);
}

#[test]
fn a_visit_with_no_flush_request_pending_does_not_call_the_plugin() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(Vec::new());
    FLUSH_CALLS.store(0, Ordering::Relaxed);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;
    wrapper.processing.request_stop();

    assert!(!wrapper.flush_parameters_off_audio_thread());
    assert_eq!(FLUSH_CALLS.load(Ordering::Relaxed), 0);
}

/// A host write is not a plugin edit. Wrapper-generated plugins echo the
/// applied value straight back as an output event, and captured it would
/// reach the renderer as an edit the user made — marking the project dirty
/// on every automation point played back. Capturing that echo here is
/// exactly the bug `queue_host_parameter_write` avoids on the VST3 half.
#[test]
fn the_value_a_host_write_echoes_back_is_not_reported_as_a_plugin_edit() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![
        // The plugin repeating what it was just told.
        PluginParameterEvent::value(8, 0.44),
        // A different control the write moved with it: a real change, and
        // the whole reason this flush captures at all.
        PluginParameterEvent::value(9, 0.10),
    ]);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;

    AudioPlugin::set_parameter(&mut wrapper, 8, 0.44);

    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(9, 0.10)],
        "the written parameter's echo is dropped and every dependent change still passes"
    );
}

/// Only a value can be an echo. A plugin that opens a gesture while
/// answering a host write is reporting that a user took hold of the control,
/// and swallowing that would leave the boundary unpaired.
#[test]
fn a_gesture_on_the_written_parameter_still_reaches_the_host() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![
        PluginParameterEvent::gesture_begin(8),
        PluginParameterEvent::value(8, 0.44),
    ]);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;

    AudioPlugin::set_parameter(&mut wrapper, 8, 0.44);

    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::gesture_begin(8)]
    );
}

/// The suppression is scoped to the one call that carries the write. A
/// plugin's own later edit of that same parameter is an ordinary edit.
#[test]
fn the_written_parameter_is_only_suppressed_for_the_call_that_wrote_it() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    stage_emitted_events(vec![PluginParameterEvent::value(8, 0.44)]);
    let mut wrapper = stub_wrapper(emitting_plugin_ptr());
    wrapper.params_ext = &raw const EMITTING_PARAMS;

    AudioPlugin::set_parameter(&mut wrapper, 8, 0.44);
    assert!(captured_events(&wrapper).is_empty());

    stage_emitted_events(vec![PluginParameterEvent::value(8, 0.90)]);
    process_one_block(&mut wrapper);

    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(8, 0.90)]
    );
}

/// Automation reaches a CLAP plugin as input events on `process`, and the
/// plugin's echo of it is no more a user edit than the one `set_parameter`
/// drops. Captured, every automated block marks the project dirty. Both
/// `process` branches build their own output list, so both are driven.
#[test]
fn the_value_a_plugin_echoes_back_from_automation_on_process_is_not_reported_as_an_edit() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    for layout in [AudioBusLayout::portless(), stereo_layout()] {
        stage_emitted_events(vec![PluginParameterEvent::value(9, 0.10)]);
        let mut wrapper = stub_wrapper_over(layout, echoing_plugin_ptr());

        process_one_block_with_updates(
            &mut wrapper,
            &[HostParameterUpdate {
                param_id: 8,
                value: 0.44,
                sample_offset: 0,
            }],
        );

        assert_eq!(
            captured_events(&wrapper),
            vec![PluginParameterEvent::value(9, 0.10)],
            "the automated parameter's echo is dropped and an unrelated edit still passes"
        );
    }
}

/// A block that carries no automation suppresses nothing: the same value
/// for the same id is then the user's own edit in the plugin's editor.
#[test]
fn a_value_emitted_on_a_block_without_host_writes_still_reaches_the_host() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    for layout in [AudioBusLayout::portless(), stereo_layout()] {
        stage_emitted_events(vec![PluginParameterEvent::value(8, 0.44)]);
        let mut wrapper = stub_wrapper_over(layout, echoing_plugin_ptr());

        process_one_block(&mut wrapper);

        assert_eq!(
            captured_events(&wrapper),
            vec![PluginParameterEvent::value(8, 0.44)]
        );
    }
}

/// The engine drains a block's writes from its pending queue before it
/// hands them over, so a block the plugin refuses to process is the only
/// place they exist. They land on the first block the plugin processes, at
/// its head, each parameter on the last value it was written — as they do
/// for VST3.
#[test]
fn a_write_in_a_block_a_clap_plugin_refused_to_start_lands_on_its_first_processed_block() {
    let _guard = held_write_test_guard();
    stage_emitted_events(Vec::new());
    let mut wrapper = start_refusing_recording_wrapper();

    // Three refused blocks: the writes, one carrying nothing new, and a
    // newer value for one of them.
    process_one_block_with_updates(&mut wrapper, &[write(5, 2, 0.2), write(6, 4, 0.3)]);
    process_one_block(&mut wrapper);
    process_one_block_with_updates(&mut wrapper, &[write(5, 6, 0.7)]);
    assert_eq!(
        received_parameter_values(),
        Vec::new(),
        "a refused block is never handed to the plugin"
    );

    HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block(&mut wrapper);
    // At one time, the order between two parameters carries no meaning.
    let mut received = received_parameter_values();
    received.sort_by_key(|(_, param_id, _)| *param_id);
    assert_eq!(
        received,
        vec![(0, 5, 0.7), (0, 6, 0.3)],
        "the first processed block carries every held write at its head"
    );

    process_one_block(&mut wrapper);
    assert_eq!(
        received_parameter_values(),
        Vec::new(),
        "a held write is delivered once"
    );
}

/// A held write is the parameter's value from the head of the first
/// processed block until that block writes the parameter itself. A block
/// write at the head replaces it outright; a later one leaves the held
/// value in force for the samples before it.
#[test]
fn a_held_write_stands_until_the_first_processed_block_writes_its_parameter() {
    let _guard = held_write_test_guard();
    stage_emitted_events(Vec::new());
    for (block_offset, expected) in [(0, vec![(0, 5, 0.9)]), (4, vec![(0, 5, 0.2), (4, 5, 0.9)])] {
        let mut wrapper = start_refusing_recording_wrapper();

        process_one_block_with_updates(&mut wrapper, &[write(5, 0, 0.2)]);
        HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);
        process_one_block_with_updates(&mut wrapper, &[write(5, block_offset, 0.9)]);
        process_one_block(&mut wrapper);

        assert_eq!(
            received_parameter_values(),
            expected,
            "a block write at sample {block_offset}"
        );
    }
}

/// A processed block's own writes keep every slot they had before any
/// write was held. Held writes take the room left at the head, and the ones
/// that do not fit wait for the next processed block rather than being lost.
#[test]
fn a_processed_blocks_own_writes_are_never_crowded_out_by_held_ones() {
    let _guard = held_write_test_guard();
    stage_emitted_events(Vec::new());
    let mut wrapper = start_refusing_recording_wrapper();
    let held: Vec<HostParameterUpdate> = (100..110).map(|id| write(id, 0, 0.25)).collect();
    let block: Vec<HostParameterUpdate> = (0..60).map(|id| write(id, id, 0.75)).collect();

    process_one_block_with_updates(&mut wrapper, &held);
    HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block_with_updates(&mut wrapper, &block);

    let mut expected: Vec<(u32, u32, f64)> = (100..104).map(|id| (0, id, 0.25)).collect();
    expected.extend((0..60).map(|id| (id, id, 0.75)));
    assert_eq!(
        received_parameter_values(),
        expected,
        "all 60 block writes, and the 4 held writes that fit at the head"
    );

    process_one_block(&mut wrapper);
    assert_eq!(
        received_parameter_values(),
        (104..110).map(|id| (0, id, 0.25)).collect::<Vec<_>>(),
        "the held writes that did not fit lead the next processed block"
    );
}

/// A held write that did not fit in the processed block is older than that
/// block's own write of its parameter, wherever in the block it falls, so
/// it must not reach the next block and revert the parameter.
#[test]
fn a_deferred_held_write_never_overrides_a_newer_write_of_its_parameter() {
    let _guard = held_write_test_guard();
    stage_emitted_events(Vec::new());
    let mut wrapper = start_refusing_recording_wrapper();
    let held: Vec<HostParameterUpdate> = (100..110).map(|id| write(id, 0, 0.25)).collect();
    let mut block: Vec<HostParameterUpdate> = (0..59).map(|id| write(id, id, 0.75)).collect();
    block.push(write(109, 59, 0.75));

    process_one_block_with_updates(&mut wrapper, &held);
    HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block_with_updates(&mut wrapper, &block);
    received_parameter_values();

    process_one_block(&mut wrapper);
    assert_eq!(
        received_parameter_values(),
        (104..109).map(|id| (0, id, 0.25)).collect::<Vec<_>>(),
        "only the deferred writes no block write overrides lead the next block"
    );
}

/// Refused blocks that write more distinct parameters than one block
/// carries still leave every parameter that is held on its newest value.
#[test]
fn refused_blocks_past_one_blocks_capacity_keep_the_newest_value_of_each_held_parameter() {
    let _guard = held_write_test_guard();
    let _hint = PROCESS_REFUSAL_HINT_TEST_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    stage_emitted_events(Vec::new());
    let mut wrapper = start_refusing_recording_wrapper();
    let first: Vec<HostParameterUpdate> = (0..40).map(|id| write(id, 0, 0.1)).collect();
    let mut second: Vec<HostParameterUpdate> = (0..10).map(|id| write(id, 0, 0.9)).collect();
    second.extend((100..130).map(|id| write(id, 0, 0.5)));
    let newest = |id: u32| match id {
        0..10 => 0.9,
        100..130 => 0.5,
        _ => 0.1,
    };

    process_one_block_with_updates(&mut wrapper, &first);
    process_one_block_with_updates(&mut wrapper, &second);
    HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block(&mut wrapper);
    process_one_block(&mut wrapper);

    let received = received_parameter_values();
    assert_eq!(
        received.len(),
        MAX_PARAMETER_EVENTS,
        "a full store is delivered"
    );
    for (time, id, value) in &received {
        assert_eq!((*time, *value), (0, newest(*id)), "parameter {id}");
    }
    let mut ids: Vec<u32> = received.iter().map(|(_, id, _)| *id).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(
        ids.len(),
        received.len(),
        "each parameter is delivered once"
    );
    assert!(
        (0..10).all(|id| ids.contains(&id)),
        "every parameter the newest refused block rewrote is held"
    );
}

/// A held write is still a host write when it is finally delivered: the
/// plugin's echo of it is not an edit the user made.
#[test]
fn the_echo_of_a_held_write_is_not_reported_as_a_plugin_edit() {
    let _guard = held_write_test_guard();
    stage_emitted_events(vec![PluginParameterEvent::value(9, 0.10)]);
    let mut wrapper = start_refusing_recording_wrapper();

    process_one_block_with_updates(&mut wrapper, &[write(8, 0, 0.44)]);
    HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block(&mut wrapper);

    assert_eq!(received_parameter_values(), vec![(0, 8, 0.44)]);
    assert_eq!(
        captured_events(&wrapper),
        vec![PluginParameterEvent::value(9, 0.10)],
        "the held parameter's echo is dropped and an unrelated edit still passes"
    );
}

/// A state load replaces every parameter value, so a write held from
/// before it would put a stale value back over the loaded one.
#[test]
fn a_state_load_discards_the_writes_held_before_it() {
    let _guard = held_write_test_guard();
    stage_emitted_events(Vec::new());
    let mut wrapper = start_refusing_recording_wrapper();

    process_one_block_with_updates(&mut wrapper, &[write(5, 0, 0.2)]);
    AudioPlugin::set_state(&mut wrapper, &[]).expect("a stub with no state extension loads");
    HELD_WRITE_START_ACCEPTS.store(true, Ordering::Relaxed);
    process_one_block(&mut wrapper);

    assert_eq!(received_parameter_values(), Vec::new());
}

/// Only a value can be an echo on `process` too. A gesture on an automated
/// parameter is a user taking hold of it — the start of an automation
/// override — and swallowing it would leave the boundary unpaired.
#[test]
fn a_gesture_on_an_automated_parameter_during_process_still_reaches_the_host() {
    let _guard = EMIT_TEST_LOCK.lock().unwrap();
    for layout in [AudioBusLayout::portless(), stereo_layout()] {
        stage_emitted_events(vec![
            PluginParameterEvent::gesture_begin(8),
            PluginParameterEvent::gesture_end(8),
        ]);
        let mut wrapper = stub_wrapper_over(layout, echoing_plugin_ptr());

        process_one_block_with_updates(
            &mut wrapper,
            &[HostParameterUpdate {
                param_id: 8,
                value: 0.44,
                sample_offset: 0,
            }],
        );

        assert_eq!(
            captured_events(&wrapper),
            vec![
                PluginParameterEvent::gesture_begin(8),
                PluginParameterEvent::gesture_end(8),
            ]
        );
    }
}

/// The rescan ask has to survive from the plugin's callback to the control
/// path through the seam the runtime owner actually calls.
#[test]
fn a_rescan_the_plugin_raised_is_read_back_through_the_seam() {
    let mut wrapper = stub_wrapper(stub_plugin_ptr());

    assert!(!AudioPlugin::take_parameters_rescan(&mut wrapper));
    wrapper.host_state.mark_parameters_rescan();

    assert!(AudioPlugin::take_parameters_rescan(&mut wrapper));
    assert!(!AudioPlugin::take_parameters_rescan(&mut wrapper));
}
