use super::*;

#[test]
fn a_recorded_state_change_becomes_an_event_naming_the_instance() {
    assert_eq!(
        state_dirty_payload("inst-1", Ok(true)),
        Some(PluginStateDirty {
            instance_id: "inst-1".to_string(),
        })
    );
}

/// The wake and the flag are separate by construction, so a duplicate wake —
/// or one whose flag another control-path visit already consumed — arrives
/// with nothing behind it.
#[test]
fn a_wake_with_no_recorded_signal_emits_nothing() {
    assert_eq!(state_dirty_payload("inst-1", Ok(false)), None);
}

#[test]
fn a_failed_follow_up_emits_nothing_rather_than_a_dirty_mark_it_cannot_confirm() {
    assert_eq!(
        state_dirty_payload("inst-1", Err(timed_out())),
        None,
        "a failed follow-up must not ask the user to save work the plugin never reported"
    );
}

#[test]
fn the_payload_serialises_with_the_snake_case_wire_name_the_frontend_reads() {
    let json = serde_json::to_string(&PluginStateDirty {
        instance_id: "inst-7".to_string(),
    })
    .expect("payload serialises");

    assert_eq!(json, r#"{"instance_id":"inst-7"}"#);
}

/// The wake is spent by the attempt that failed, and only a wake drains the
/// flag — so without the replay the signal behind it is gone for good.
#[test]
fn a_follow_up_that_could_not_reach_a_live_plugin_is_carried_back_to_the_queue() {
    assert!(should_retry_follow_up(0, true));
}

/// The retries are for a control path held right now. A refusal is a
/// lifecycle state, identical on every attempt, so replaying against it only
/// spends the budget.
#[test]
fn a_follow_up_for_an_instance_that_refuses_control_is_not_retried() {
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Request Fixture", vec![], true);
    let runtime: SharedHostedPlugin = SharedHostedPlugin::new(wrapper.into());
    runtime.begin_unload();

    assert!(!should_retry_follow_up(
        0,
        runtime.ensure_public_control_allowed().is_ok()
    ));
}

/// Drive the watcher's own loop over a local queue, with a follow-up that
/// fails `failures` times before it succeeds. Returns how many times the
/// follow-up actually ran — one per pass, so it counts the replays too.
fn drive_queue_until_settled(failures: usize) -> usize {
    let mut queue = vec![("inst-1".to_string(), PluginHostRequest::StateDirty, 0u8)];
    let mut carried = 0usize;

    while let Some(queued) = queue.pop() {
        let again = serve_queued_request(
            queued,
            |_, _| {
                carried += 1;
                if carried <= failures {
                    return Err("Timed out waiting for plugin control access".to_string());
                }
                Ok(())
            },
            || true,
        );

        if let Some(queued) = again {
            queue.push(queued);
        }
    }

    carried
}

/// The signal behind a failed follow-up is still recorded, so the ask has to
/// run again — and actually reach the plugin when it does.
#[test]
fn a_replayed_ask_runs_again_and_settles_once_it_reaches_the_plugin() {
    assert_eq!(
        drive_queue_until_settled(1),
        2,
        "one failure must be followed by exactly one more run, which succeeds"
    );
}

/// The replays are bounded, or an instance whose control path never frees up
/// would spin the watcher for the life of the process and starve every other
/// instance's asks behind it.
#[test]
fn a_follow_up_that_keeps_failing_stops_at_the_attempt_budget() {
    assert_eq!(
        drive_queue_until_settled(usize::MAX),
        usize::from(MAX_FOLLOW_UP_ATTEMPTS),
        "a never-succeeding ask runs exactly the budget and then stops"
    );
}

/// A follow-up that reached the plugin is finished, whatever it found there:
/// re-queueing a success would replay it forever.
#[test]
fn a_follow_up_that_reached_the_plugin_is_not_queued_again() {
    assert_eq!(drive_queue_until_settled(0), 1);
}

#[test]
fn replaying_one_ask_stops_at_the_attempt_budget() {
    assert!(
        should_retry_follow_up(MAX_FOLLOW_UP_ATTEMPTS - 2, true),
        "the budget must allow more than the first attempt"
    );
    assert!(!should_retry_follow_up(MAX_FOLLOW_UP_ATTEMPTS - 1, true));
}

#[test]
fn notifying_before_the_watcher_starts_is_a_no_op() {
    // The sender is only installed by `start`, which no unit test runs; this
    // asserts a plugin loaded in a headless build cannot panic on its wake.
    notify_plugin_host_request("never-started", PluginHostRequest::StateDirty);
}

/// An ask recorded before an unload began, whose visit the unload
/// refused and the retry rule dropped, is carried once the unload is
/// cancelled: the cancel replays both channel asks, and serving them reaches
/// the plugin's recorded flag.
#[test]
fn a_state_change_asked_during_a_cancelled_unload_is_carried_afterwards() {
    let _guard = main_thread_callback_hint_guard();
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Dirty Fixture", vec![], false);
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_state_dirty();
    let runtime = SharedHostedPlugin::new(wrapper.into());
    let sink = RecordingEventSink::default();

    // The visit the plugin's wake bought, refused by the unload and dropped
    // by the retry rule: no event, no replay.
    runtime.begin_unload();
    let dropped = serve_queued_request(
        ("inst-1".to_string(), PluginHostRequest::StateDirty, 0),
        |instance_id, _| report_state_change(&runtime, instance_id, &sink),
        || runtime.ensure_public_control_allowed().is_ok(),
    );
    assert!(
        dropped.is_none(),
        "the retry rule gives up on an unloading instance"
    );
    assert!(sink.events.lock().expect("event log").is_empty());

    runtime.cancel_unload();
    let queued = std::cell::RefCell::new(Vec::new());
    carry_standing_asks_through("inst-1", |instance_id, request| {
        queued
            .borrow_mut()
            .push((instance_id.to_string(), request, 0u8));
    });

    for ask in queued.into_inner() {
        serve_queued_request(
            ask,
            |instance_id, request| match request {
                PluginHostRequest::StateDirty => report_state_change(&runtime, instance_id, &sink),
                PluginHostRequest::ParametersRescan | PluginHostRequest::ComponentRestart => Ok(()),
            },
            || true,
        );
    }

    assert_eq!(
        sink.events.lock().expect("event log").len(),
        1,
        "the standing state-change ask must reach the project after the cancel"
    );
}

/// The replay is every channel ask, and it is every hint: an instance may be
/// holding any of them, and a hint the cancel left down is an ask nothing
/// carries.
#[test]
fn carrying_standing_asks_replays_every_channel_ask_and_raises_every_hint() {
    let _guard = main_thread_callback_hint_guard();
    let replayed = std::cell::RefCell::new(Vec::new());

    carry_standing_asks_through("inst-1", |instance_id, request| {
        replayed
            .borrow_mut()
            .push((instance_id.to_string(), request));
    });

    assert_eq!(
        replayed.into_inner(),
        [
            ("inst-1".to_string(), PluginHostRequest::StateDirty),
            ("inst-1".to_string(), PluginHostRequest::ParametersRescan),
            ("inst-1".to_string(), PluginHostRequest::ComponentRestart),
        ]
    );
    assert!(take_pending_main_thread_callback_signal());
    assert!(daw_plugin_host::take_pending_parameter_flush_signal());
    assert!(daw_plugin_host::take_pending_editor_resize_signal());
    assert!(daw_plugin_host::take_pending_tail_change_signal());
    assert!(daw_plugin_host::take_pending_latency_requery_signal());
}
