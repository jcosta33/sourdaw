use super::*;

#[test]
fn a_rescan_that_read_the_plugin_publishes_the_list_it_read() {
    assert_eq!(
        published_ids(rescanned_parameters(
            "inst-1",
            Ok(Some(vec![fixture_parameter(3)]))
        )),
        Some(vec![3])
    );
}

/// The wake and the flag are separate by construction, so a duplicate wake —
/// or one whose flag another control-path visit already consumed — arrives
/// with nothing behind it.
#[test]
fn a_rescan_wake_with_no_recorded_flag_publishes_nothing() {
    assert_eq!(
        published_ids(rescanned_parameters("inst-1", Ok(None))),
        None
    );
}

/// Caching a list the host could not read would have the automation menu
/// offer names and ranges no plugin ever reported.
#[test]
fn a_failed_rescan_leaves_the_cached_contract_standing() {
    assert_eq!(
        published_ids(rescanned_parameters("inst-1", Err(timed_out()))),
        None,
        "a failed re-enumeration must not replace a contract it could not read"
    );
}

#[test]
fn a_rescan_wake_calls_the_vendor_on_the_registered_ui_thread() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let calls = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&calls);
    let mut parameter = fixture_parameter(3);
    parameter.display_text = Some("2.50 kHz".to_string());
    let (plugins, _) = rescan_fixture_observing(
        vec![parameter],
        true,
        Some(Box::new(move || {
            observed
                .lock()
                .expect("vendor calls")
                .push(std::thread::current().id());
        })),
    );
    let events = Arc::new(RecordingEventSink::default());
    let worker_plugins = Arc::clone(&plugins);
    let worker_events = Arc::clone(&events);
    let worker = std::thread::spawn(move || {
        serve_channel_wake(
            ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
            &worker_plugins,
            worker_events.as_ref(),
        );
        std::thread::current().id()
    });
    let worker_id = worker.join().expect("watcher completes");
    assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
    let guard = plugins.lock().expect("plugins");
    assert_eq!(
        guard["inst-1"].parameters[0].display_text.as_deref(),
        Some("2.50 kHz")
    );
    drop(guard);
    assert_eq!(events.events().len(), 1);
    let calls = calls.lock().expect("vendor calls");
    assert_eq!(calls.len(), 2);
    assert_ne!(worker_id, ui.thread_id);
    assert_eq!(
        calls.as_slice(),
        &[ui.thread_id, ui.thread_id],
        "enumeration and text must run on the UI thread"
    );
}

#[test]
fn a_pending_rescan_resumes_when_the_ui_returns() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    let _registered = registered_ui_thread_guard(None);
    let (plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
    let events = RecordingEventSink::default();
    let (id, owner) = serve_channel_wake(
        ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
        &plugins,
        &events,
    )
    .expect("the unavailable UI leaves a retry");
    let mut pending = HashMap::from([(id, PendingRescan::new(owner))]);
    let due = pending["inst-1"].next_attempt;
    service_pending_rescans(&mut pending, &plugins, &events, due);
    assert!(pending["inst-1"].next_attempt > due);
    assert!(events.events().is_empty());

    let ui = Arc::new(DedicatedUiWindowHost::start());
    use_ui_thread(ui as Arc<dyn UiThread>);
    let due = pending["inst-1"].next_attempt;
    service_pending_rescans(&mut pending, &plugins, &events, due);
    assert!(pending.is_empty());
    assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
    assert_eq!(events.events().len(), 1);
    assert!(runtime
        .with_control(CONTROL_TIMEOUT, |plugin| {
            Ok::<_, std::convert::Infallible>(!plugin.take_parameters_rescan())
        })
        .expect("control is available"));
}

#[test]
fn an_unpumped_rescan_withdraws_before_other_watcher_work_and_resumes() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    let (posted, received) = std::sync::mpsc::channel();
    let ui = Arc::new(UnpumpedUiThread {
        queue: crate::host::ui_thread::PostedUiThread::new(CONTROL_TIMEOUT),
        posted: Mutex::new(posted),
    });
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observed = Arc::clone(&calls);
    let (plugins, _) = rescan_fixture_observing(
        vec![fixture_parameter(3)],
        true,
        Some(Box::new(move || {
            observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        })),
    );
    let events = RecordingEventSink::default();
    let (id, runtime) = serve_channel_wake(
        ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
        &plugins,
        &events,
    )
    .expect("un*pumped UI withdraws the request");
    assert_eq!(
        received.try_recv().expect("the UI accepted the task"),
        EDITOR_DRAIN_HOP_DEADLINE
    );
    let mut pending = HashMap::from([(id, PendingRescan::new(runtime))]);
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Dirty Fixture", vec![], false);
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_state_dirty();
    let (other, _) = rescan_fixture(vec![], false);
    let mut record = other
        .lock()
        .expect("other")
        .remove("inst-1")
        .expect("record");
    record.runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
    plugins
        .lock()
        .expect("plugins")
        .insert("inst-2".to_string(), record);
    serve_channel_wake(
        ("inst-2".to_string(), PluginHostRequest::StateDirty, 0),
        &plugins,
        &events,
    );
    let dirty = vec![(
        PLUGIN_STATE_DIRTY_EVENT.to_string(),
        serde_json::json!({"instance_id": "inst-2"}),
    )];
    assert_eq!(events.events(), dirty);
    ui.queue.drain();
    let stale_start = Instant::now() - Duration::from_secs(1);
    pending.get_mut("inst-1").expect("pending").next_attempt = stale_start;
    let before_retry = Instant::now();
    service_pending_rescans(&mut pending, &plugins, &events, stale_start);
    let request = &pending["inst-1"];
    assert!(request.next_attempt >= before_retry + request.delay);
    ui.queue.drain();
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
    assert_eq!(cached_ids(&plugins, "inst-1"), vec![1]);
    assert_eq!(events.events(), dirty);

    use_ui_thread(Arc::new(DedicatedUiWindowHost::start()));
    let due = pending["inst-1"].next_attempt;
    service_pending_rescans(&mut pending, &plugins, &events, due);
    assert!(pending.is_empty());
    assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
    assert_eq!(
        events.events(),
        vec![
            dirty[0].clone(),
            (
                PLUGIN_PARAMETERS_RESCANNED_EVENT.to_string(),
                serde_json::json!({"instance_id": "inst-1"})
            ),
        ]
    );
}

#[test]
fn a_withdrawn_rescan_resumes_on_the_next_ui_visit() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    let _registered = registered_ui_thread_guard(Some(Arc::new(WithdrawingUiThread)));
    let (plugins, _) = rescan_fixture(vec![fixture_parameter(3)], true);
    let events = RecordingEventSink::default();
    let (id, owner) = serve_channel_wake(
        ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
        &plugins,
        &events,
    )
    .expect("withdrawn UI leaves a retry");
    let mut pending = HashMap::from([(id, PendingRescan::new(owner))]);
    assert!(events.events().is_empty());
    use_ui_thread(Arc::new(DedicatedUiWindowHost::start()));
    let due = pending["inst-1"].next_attempt;
    service_pending_rescans(&mut pending, &plugins, &events, due);
    assert!(pending.is_empty());
    assert_eq!(cached_ids(&plugins, "inst-1"), vec![3]);
    assert_eq!(events.events().len(), 1);
}

#[test]
fn a_pending_rescan_does_not_visit_a_replacement_runtime() {
    let (plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
    let (replacement, replacement_runtime) = rescan_fixture(vec![fixture_parameter(4)], true);
    let replacement = replacement
        .lock()
        .expect("replacement")
        .remove("inst-1")
        .expect("record");
    plugins
        .lock()
        .expect("plugins")
        .insert("inst-1".to_string(), replacement);
    runtime.retire();
    let mut pending = HashMap::from([("inst-1".to_string(), PendingRescan::new(runtime))]);
    let events = RecordingEventSink::default();
    let due = pending["inst-1"].next_attempt;
    service_pending_rescans(&mut pending, &plugins, &events, due);
    assert!(pending.is_empty());
    assert!(events.events().is_empty());
    assert!(replacement_runtime
        .with_control(CONTROL_TIMEOUT, |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.take_parameters_rescan())
        })
        .expect("replacement remains live"));
}

#[test]
fn a_rescan_without_a_ui_thread_leaves_the_request_pending() {
    let _registered = registered_ui_thread_guard(None);
    let (plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
    let events = RecordingEventSink::default();

    assert!(carry_request(
        &runtime,
        "inst-1",
        PluginHostRequest::ParametersRescan,
        &plugins,
        &events
    )
    .is_err());
    assert!(runtime
        .with_control(CONTROL_TIMEOUT, |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.take_parameters_rescan())
        })
        .expect("control is available"));
    assert_eq!(cached_ids(&plugins, "inst-1"), vec![1]);
    assert!(events.events().is_empty());
}

#[test]
fn a_rescan_wake_without_a_request_does_not_call_the_vendor() {
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(ui as Arc<dyn UiThread>));
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let observed = Arc::clone(&calls);
    let (plugins, _) = rescan_fixture_observing(
        vec![fixture_parameter(3)],
        false,
        Some(Box::new(move || {
            observed.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        })),
    );
    let events = RecordingEventSink::default();
    serve_channel_wake(
        ("inst-1".to_string(), PluginHostRequest::ParametersRescan, 0),
        &plugins,
        &events,
    );
    assert_eq!(cached_ids(&plugins, "inst-1"), vec![1]);
    assert!(events.events().is_empty());
    assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 0);
}

/// The cached list is what the automation menu and lane range resolution
/// read, so a rescan that published its event without replacing the cache
/// would leave every caller on the contract the plugin just abandoned.
#[test]
fn a_rescan_replaces_the_cached_contract_and_tells_the_frontend_to_re_read_it() {
    let (engine_plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], true);
    let sink = RecordingEventSink::default();

    assert!(rescan_parameters(
        &runtime,
        "inst-1",
        &engine_plugins,
        &sink,
        &CountingUiThread::default()
    )
    .is_ok());

    assert_eq!(cached_ids(&engine_plugins, "inst-1"), vec![3]);
    assert_eq!(
        sink.events(),
        vec![(
            PLUGIN_PARAMETERS_RESCANNED_EVENT.to_string(),
            serde_json::json!({ "instance_id": "inst-1" }),
        )]
    );
}

/// The cached list is what the frontend re-reads after the rescan event, and
/// an enumeration never carries text, so the rescan has to ask the plugin
/// for it before caching.
#[test]
fn a_rescan_caches_the_contract_with_the_plugins_text() {
    let mut shaped = fixture_parameter(3);
    shaped.display_text = Some("2.50 kHz".to_string());
    let (engine_plugins, runtime) = rescan_fixture(vec![shaped], true);
    let sink = RecordingEventSink::default();

    assert!(rescan_parameters(
        &runtime,
        "inst-1",
        &engine_plugins,
        &sink,
        &CountingUiThread::default()
    )
    .is_ok());

    let cached_text: Vec<Option<String>> = engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .get("inst-1")
        .expect("the instance is in the map")
        .parameters
        .iter()
        .map(|parameter| parameter.display_text.clone())
        .collect();
    assert_eq!(cached_text, vec![Some("2.50 kHz".to_string())]);
}

/// A wake whose flag another visit already consumed must leave both alone: a
/// re-read nobody asked for would replace the cache on every duplicate wake
/// and have the frontend re-fetch for no change.
#[test]
fn a_rescan_wake_with_no_flag_behind_it_leaves_the_cache_and_the_frontend_alone() {
    let (engine_plugins, runtime) = rescan_fixture(vec![fixture_parameter(3)], false);
    let sink = RecordingEventSink::default();

    assert!(rescan_parameters(
        &runtime,
        "inst-1",
        &engine_plugins,
        &sink,
        &CountingUiThread::default()
    )
    .is_ok());

    assert_eq!(cached_ids(&engine_plugins, "inst-1"), vec![1]);
    assert_eq!(sink.events(), Vec::new());
}

#[test]
fn the_rescan_payload_serialises_with_the_snake_case_wire_name_the_frontend_reads() {
    let json = serde_json::to_string(&PluginParametersRescanned {
        instance_id: "inst-7".to_string(),
    })
    .expect("payload serialises");

    assert_eq!(json, r#"{"instance_id":"inst-7"}"#);
}
