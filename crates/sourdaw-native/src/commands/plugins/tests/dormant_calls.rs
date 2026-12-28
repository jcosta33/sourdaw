use super::super::*;
use super::support::calls::*;
use super::support::scan::*;
use crate::host::hosted_reload::state_digest;
use crate::host::hosted_reload::HostedReloadIdentity;
use crate::host::hosted_reload::HostedReloadReceipt;
use crate::host::plugin_window::NoWindowHost;
use crate::state::locked_or_poisoned;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

/// The shortened gate deadline the held fixtures run under, so a call
/// queued behind a held one gives up without waiting out the production
/// figure.
const SHORT_GATE_DEADLINE: Duration = Duration::from_millis(50);

/// Park a dormant instance whose vendor calls wait inside the plugin, plus
/// an ordinary dormant instance beside it.
fn dormant_state_with_a_held_instance() -> (Arc<AppState>, crate::state::HeldVendorCalls) {
    let state = Arc::new(AppState::default());
    let (held, calls) = PluginInstanceData::dormant_fixture_holding_vendor_calls(
        "Held Dormant",
        SHORT_GATE_DEADLINE,
    );
    let mut plugins = state.plugins.lock().expect("plugins lock");
    plugins.insert("held".to_string(), held);
    plugins.insert(
        "other".to_string(),
        PluginInstanceData::dormant_fixture(HostedRuntime::from(
            ClapWrapper::new_engine_owned_command_fixture("Other Dormant", vec![7], false),
        )),
    );
    drop(plugins);
    (state, calls)
}

/// Start `call` on the held instance and wait until it is inside the plugin.
fn hold_a_call_inside_the_plugin<Answer: Send + 'static>(
    state: &Arc<AppState>,
    calls: &crate::state::HeldVendorCalls,
    call: impl FnOnce(&AppState) -> Answer + Send + 'static,
) -> std::thread::JoinHandle<Answer> {
    let caller_state = Arc::clone(state);
    let held_call = std::thread::spawn(move || call(&caller_state));
    calls
        .entered
        .recv_timeout(HUNG_CALL_BOUND)
        .expect("the held call must reach the plugin");
    held_call
}

/// While one dormant instance's call is still inside the plugin, the map
/// is free and a command on another instance answers.
fn assert_a_held_dormant_call_holds_only_its_own_instance<Answer: Send + 'static>(
    call: impl FnOnce(&AppState) -> Answer + Send + 'static,
) -> Answer {
    let (state, calls) = dormant_state_with_a_held_instance();
    let held_call = hold_a_call_inside_the_plugin(&state, &calls, call);

    assert!(
        state.plugins.try_lock().is_ok(),
        "a vendor call on a dormant instance must not run under the plugin map lock"
    );
    let other_state = Arc::clone(&state);
    let other = answer_within(move || {
        (
            write_plugin_parameter(PluginInstanceId("other".to_string()), 1, 0.25, &other_state)
                .map_err(|error| error.to_string()),
            read_plugin_state_chunk("other", &other_state).map_err(|error| error.to_string()),
        )
    })
    .expect("a command on another dormant instance must not wait for the held call");
    assert_eq!(other, (Ok(()), Ok(vec![7])));

    drop(calls.release);
    held_call.join().expect("the held call must return")
}

#[test]
fn a_dormant_parameter_write_left_inside_the_plugin_holds_only_its_own_instance() {
    let written = assert_a_held_dormant_call_holds_only_its_own_instance(|state| {
        write_plugin_parameter(PluginInstanceId("held".to_string()), 3, 0.5, state)
            .map_err(|error| error.to_string())
    });
    assert_eq!(written, Ok(()));
}

#[test]
fn a_dormant_parameter_read_left_inside_the_plugin_holds_only_its_own_instance() {
    let read = assert_a_held_dormant_call_holds_only_its_own_instance(|state| {
        read_plugin_parameters(PluginInstanceId("held".to_string()), state)
            .map(|parameters| parameters.len())
            .map_err(|error| error.to_string())
    });
    assert_eq!(read, Ok(0));
}

#[test]
fn a_dormant_state_read_left_inside_the_plugin_holds_only_its_own_instance() {
    let read = assert_a_held_dormant_call_holds_only_its_own_instance(|state| {
        read_plugin_state_chunk("held", state).map_err(|error| error.to_string())
    });
    assert_eq!(read, Ok(Vec::new()));
}

#[test]
fn a_dormant_state_write_left_inside_the_plugin_holds_only_its_own_instance() {
    let written = assert_a_held_dormant_call_holds_only_its_own_instance(|state| {
        write_plugin_state_chunk("held", &[1, 2], state).map_err(|error| error.to_string())
    });
    assert_eq!(written, Ok(()));
}

/// A call queued behind one still inside a dormant plugin gives up at the
/// gate deadline with the unresponsive refusal, later calls refuse the same
/// way at once, and the instance answers again once the held call returns.
#[test]
fn a_call_behind_a_hung_dormant_call_refuses_as_unresponsive_until_it_returns() {
    let (state, calls) = dormant_state_with_a_held_instance();
    let held_call = hold_a_call_inside_the_plugin(&state, &calls, |state| {
        write_plugin_parameter(PluginInstanceId("held".to_string()), 3, 0.5, state)
            .map_err(|error| error.to_string())
    });

    let queued_state = Arc::clone(&state);
    let refusals = answer_within(move || {
        [
            write_plugin_parameter(PluginInstanceId("held".to_string()), 3, 0.75, &queued_state)
                .map_err(|error| error.to_string()),
            read_plugin_state_chunk("held", &queued_state)
                .map(|_| ())
                .map_err(|error| error.to_string()),
            read_plugin_parameters(PluginInstanceId("held".to_string()), &queued_state)
                .map(|_| ())
                .map_err(|error| error.to_string()),
        ]
    })
    .expect("a call behind a hung dormant call must give up at the gate deadline");
    for refusal in &refusals {
        let reason = refusal
            .as_ref()
            .expect_err("a call behind a hung dormant call must be refused");
        assert!(
            reason.starts_with("plugin-unresponsive:"),
            "the refusal must carry the unresponsive marker: {reason}"
        );
    }

    drop(calls.release);
    assert_eq!(held_call.join().expect("the held call must return"), Ok(()));
    assert_eq!(
        write_plugin_parameter(PluginInstanceId("held".to_string()), 3, 1.0, &state)
            .map_err(|error| error.to_string()),
        Ok(()),
        "the instance must answer again once the held call has returned"
    );
}

fn assert_scoped_restore_releases_teardown(keyed: bool) {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, calls) = dormant_state_with_a_held_instance();
    let document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "source".into(),
    };
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .unwrap();
    let held_call = hold_a_call_inside_the_plugin(&state, &calls, move |state| {
        crate::block_on_test(set_plugin_state_bytes(
            "held".into(),
            &[10, 23],
            document,
            state,
        ))
    });

    let unload_state = Arc::clone(&state);
    let unloaded = answer_within(move || {
        crate::block_on_test(unload_plugin(
            keyed.then(|| PluginInstanceId("held".into())),
            &NoWindowHost,
            &unload_state,
        ))
        .map(|reply| (reply.unloaded_instance_ids, reply.errors))
    });
    let removed_while_held = !locked_or_poisoned(&state.plugins).contains_key("held");
    let sibling_present_while_held = locked_or_poisoned(&state.plugins).contains_key("other");
    let teardown_while_held = !locked_or_poisoned(&calls.teardown_threads).is_empty();
    if keyed && removed_while_held {
        locked_or_poisoned(&state.plugins).insert(
            "held".into(),
            PluginInstanceData::dormant_fixture(
                ClapWrapper::new_engine_owned_command_fixture("Replacement", vec![38], false)
                    .into(),
            ),
        );
    }
    drop(calls.release);
    let late_restore = held_call
        .join()
        .expect("the released vendor call must return");

    let expected = if keyed {
        vec!["held"]
    } else {
        vec!["held", "other"]
    };
    assert_eq!(
        unloaded,
        Some(Ok((
            expected.into_iter().map(str::to_string).collect(),
            vec![]
        ))),
        "the teardown must answer while the vendor restore is held"
    );
    assert!(removed_while_held);
    assert_eq!(sibling_present_while_held, keyed);
    assert!(
        !teardown_while_held,
        "the pinned runtime must outlive its vendor call"
    );
    assert!(
        late_restore.is_err(),
        "a retired runtime must not publish a restore"
    );
    if keyed {
        assert_eq!(read_plugin_state_chunk("held", &state).unwrap(), [38]);
    }
}

#[test]
fn hosted_reload_scoped_restore_allows_keyed_teardown_before_vendor_returns() {
    assert_scoped_restore_releases_teardown(true);
}

#[test]
fn hosted_reload_scoped_restore_allows_global_teardown_before_vendor_returns() {
    assert_scoped_restore_releases_teardown(false);
}

#[test]
fn hosted_reload_metadata_read_allows_global_teardown_before_vendor_returns() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let fixture = LoadFixtureRoot::create("held-hosted-recovery");
    let (state, calls) = dormant_state_with_a_held_instance();
    let (engine, _commands, _retired) = daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    fixture.publish(
        &state,
        &[scanned("aaaa1111", "com.vendor.original", "clap")],
    );
    let original = crate::block_on_test(resolve_plugin_registry_entry(
        "aaaa1111",
        &state,
        fixture.scan_policy(),
        unexpected_rescan,
    ))
    .unwrap();
    let outgoing = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "source".into(),
    };
    let current = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "successor".into(),
    };
    let request = HostedReloadRequest {
        project_id: "aaaa4050-9999-4368-851f-c754297c6180".into(),
        device_id: "saved-device".into(),
        saved_state_sha256: Some(state_digest(&[7, 26])),
    };
    {
        let mut plugins = state.plugins.lock().unwrap();
        let held = plugins.get_mut("held").unwrap();
        held.load_resolution = original;
        Arc::get_mut(&mut held.plugin).unwrap().reload_receipt =
            Some(Arc::new(Mutex::new(HostedReloadReceipt {
                owner: outgoing,
                vst3_stream: None,
                is_vst3: false,
                adoption: Some(HostedReloadIdentity {
                    project_id: request.project_id().unwrap(),
                    device_id: request.device_id.clone(),
                    plugin_id: "aaaa1111".into(),
                    accepted_state_sha256: request.saved_state_sha256.clone(),
                }),
            })));
    }
    state
        .set_hosted_plugin_document(Some(current.clone()))
        .unwrap();
    let held_call = hold_a_call_inside_the_plugin(&state, &calls, move |state| {
        crate::block_on_test(activate_plugin_with_backend(
            PluginActivation {
                plugin_id: PluginId("aaaa1111".into()),
                instance_id: PluginInstanceId("held".into()),
                scope: Some((&current, Some(&request))),
            },
            &NoWindowHost,
            state,
            fixture.scan_policy(),
            unexpected_rescan,
            |_, _, _, _, _| panic!("recovery must use the retained instance"),
        ))
    });
    let unload_state = Arc::clone(&state);
    let unloaded = answer_within(move || {
        crate::block_on_test(unload_plugin(None, &NoWindowHost, &unload_state))
            .map(|reply| reply.unloaded_instance_ids)
    });
    let removed_while_held = locked_or_poisoned(&state.plugins).is_empty();
    let teardown_while_held = !locked_or_poisoned(&calls.teardown_threads).is_empty();
    drop(calls.release);
    let late_recovery = held_call
        .join()
        .expect("the released metadata call must return");

    assert_eq!(
        unloaded,
        Some(Ok(vec!["held".into(), "other".into()])),
        "global teardown must answer while the recovery read is held in vendor code"
    );
    assert!(removed_while_held);
    assert!(
        !teardown_while_held,
        "the pinned runtime must outlive its vendor call"
    );
    assert!(
        late_recovery.is_err(),
        "a retired runtime must not transfer ownership"
    );
}

/// An unload of a dormant instance whose call is still inside the plugin
/// returns, and the runtime outlives that call: it is torn down by a sweep
/// on the sweeping thread once the call lets go, never under the call and
/// never on the call's own thread.
#[test]
fn unloading_a_dormant_instance_mid_call_keeps_it_alive_until_the_call_returns() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, calls) = dormant_state_with_a_held_instance();
    let held_call = hold_a_call_inside_the_plugin(&state, &calls, |state| {
        write_plugin_parameter(PluginInstanceId("held".to_string()), 3, 0.5, state)
            .map_err(|error| error.to_string())
    });

    let unload_state = Arc::clone(&state);
    let unloaded = answer_within(move || {
        crate::block_on_test(unload_plugin(
            Some(PluginInstanceId("held".to_string())),
            &NoWindowHost,
            &unload_state,
        ))
        .map(|reply| reply.unloaded_instance_ids)
    })
    .expect("an unload must not wait for the call still inside the plugin");
    assert_eq!(unloaded, Ok(vec!["held".to_string()]));
    assert!(!locked_or_poisoned(&state.plugins).contains_key("held"));
    assert!(
        locked_or_poisoned(&calls.teardown_threads).is_empty(),
        "the runtime must not be torn down while a call is still inside it"
    );

    drop(calls.release);
    assert_eq!(held_call.join().expect("the held call must return"), Ok(()));
    assert!(
        locked_or_poisoned(&calls.teardown_threads).is_empty(),
        "the returning call must not become the runtime's final owner"
    );

    state.sweep_retired_engine_plugins(&NoWindowHost);
    assert_eq!(
        locked_or_poisoned(&calls.teardown_threads).clone(),
        [std::thread::current().id()],
        "the sweep must tear the released runtime down, on the sweeping thread"
    );
}

/// The engine attach never takes a dormant instance a call is still inside:
/// handing it over would put a second thread into the plugin beside that
/// call. It stays dormant, and the attach after the call returns takes it.
#[test]
fn the_attach_leaves_a_dormant_instance_a_call_is_inside_for_the_next_batch() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let (state, calls) = dormant_state_with_a_held_instance();
    locked_or_poisoned(&state.plugins).remove("other");
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    let held_call = hold_a_call_inside_the_plugin(&state, &calls, |state| {
        write_plugin_parameter(PluginInstanceId("held".to_string()), 3, 0.5, state)
            .map_err(|error| error.to_string())
    });

    let attach_state = Arc::clone(&state);
    let attached = answer_within(move || {
        attach_dormant_plugins(&attach_state, 1)
            .map(|attached| attached.len())
            .map_err(|error| error.to_string())
    })
    .expect("the attach must not wait for the call still inside the plugin");
    assert_eq!(attached, Ok(0));
    assert!(locked_or_poisoned(&state.plugins).contains_key("held"));
    assert!(locked_or_poisoned(&state.engine_plugins).is_empty());

    drop(calls.release);
    assert_eq!(held_call.join().expect("the held call must return"), Ok(()));
    assert_eq!(
        attach_dormant_plugins(&state, 1)
            .map(|attached| attached.len())
            .map_err(|error| error.to_string()),
        Ok(1)
    );
    assert!(locked_or_poisoned(&state.engine_plugins).contains_key("held"));
}

/// An editor visit snapshots each store in turn, so a tick that ran while
/// the attach moved an instance between them saw it in neither and spent
/// the hint. The attach wakes the next tick to look again.
#[test]
fn an_attach_wakes_the_editor_drain_for_the_instances_it_moved() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Command Fixture", vec![], true);
    locked_or_poisoned(&state.plugins).insert(
        "moved".to_string(),
        PluginInstanceData::dormant_fixture(HostedRuntime::from(wrapper)),
    );
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    daw_plugin_host::take_pending_editor_resize_signal();

    let attached = attach_dormant_plugins(&state, 1).map(|attached| attached.len());

    assert_eq!(attached.map_err(|error| error.to_string()), Ok(1));
    assert!(
        daw_plugin_host::take_pending_editor_resize_signal(),
        "the moved instance is visited again in its new store"
    );
}

#[test]
fn an_attach_with_nothing_dormant_raises_no_editor_wake() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    daw_plugin_host::take_pending_editor_resize_signal();

    let attached = attach_dormant_plugins(&state, 1).map(|attached| attached.len());

    assert_eq!(attached.map_err(|error| error.to_string()), Ok(0));
    assert!(!daw_plugin_host::take_pending_editor_resize_signal());
}

#[test]
fn dormant_vst3_restore_reads_the_accepted_controller_value_on_registered_ui_thread() {
    use crate::host::hosted_reload::HostedPluginDocument;
    use crate::host::native_bridge::HostedPluginSlot;
    use crate::host::plugin_host_requests::{registered_ui_thread_guard, use_ui_thread};
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    use crate::host::ui_thread::{UiThread, UiThreadTask};
    use daw_engine::plugin_slot::NativePlugin;
    use daw_plugin_host::vst3_wrapper::native_vst3_command_fixture;
    use daw_plugin_host::{AudioPlugin, HostedPluginRuntime};
    use std::sync::mpsc;

    let _gate_serial = serialize_against_exclusive_gate_holds();
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let (sender, receiver) = mpsc::channel();
    ui.run_on_ui_thread(&UiThreadTask::new(move || {
        let (wrapper, fixture) = native_vst3_command_fixture(0.2);
        let prior = wrapper.get_parameters()[0].value;
        let queue = wrapper.parameter_event_queue();
        let record = PluginInstanceData::dormant_fixture(wrapper.into());
        sender.send((record, fixture, prior, queue)).unwrap();
    }))
    .unwrap();
    let (mut record, fixture, prior, queue) = receiver.recv().unwrap();
    assert_eq!(prior, 0.2);
    assert_eq!(
        fixture.take_normalized_getter_threads(),
        vec![ui.thread_id, ui.thread_id]
    );
    let state = Arc::new(AppState::default());
    let document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "document".into(),
    };
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .unwrap();
    let stream = crate::host::hosted_reload::HostedVst3Stream::new(
        queue,
        Arc::clone(&state.hosted_document_revision),
    )
    .unwrap();
    let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
        owner: document.clone(),
        adoption: None,
        is_vst3: true,
        vst3_stream: Some(stream),
    }));
    let original = Arc::try_unwrap(record.plugin)
        .ok()
        .expect("fixture runtime is solely owned");
    record.plugin = Arc::new(super::super::hosted_recovery::wrap_hosted_runtime(
        original.into_inner(),
        Some(Arc::clone(&receipt)),
    ));
    state
        .plugins
        .lock()
        .unwrap()
        .insert("dormant-vst3".into(), record);
    let bytes = fixture.state_for_gain(0.35);

    fixture.refuse_controller_component_state(true);
    let refused_controller = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let refused = refused_controller.apply(&state, &bytes, &document).unwrap();
    assert!(refused.ordinary_parameters.is_none());
    assert!(refused.baseline.is_none());
    assert_eq!(fixture.processor_gain(), 0.35);
    assert_eq!(fixture.controller_gain(), 0.2);
    drop(refused_controller);
    fixture.refuse_controller_component_state(false);

    let restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let parameters = restore.apply(&state, &bytes, &document).unwrap();
    let processor = fixture.processor_gain();
    let controller = fixture.controller_gain();
    let read_threads = fixture.take_normalized_getter_threads();
    let ordinary_was_none = parameters.ordinary_parameters.is_none();
    let accepted = parameters
        .baseline
        .as_ref()
        .map(|candidate| candidate.baseline.parameters[0].value);
    restore
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            parameters.baseline,
        )
        .unwrap();
    let installed = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_some();
    drop(restore);
    let aba_restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    state
        .set_hosted_plugin_document(Some(HostedPluginDocument {
            window_id: "window".into(),
            document_id: "other".into(),
        }))
        .unwrap();
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .unwrap();
    let aba_result = aba_restore.apply(&state, &bytes, &document).unwrap();
    let aba_ordinary_succeeded = aba_result.ordinary_parameters.is_none();
    let aba_candidate_withheld = aba_result.baseline.is_none();
    drop(aba_restore);
    let other_state = AppState::default();
    for _ in 0..3 {
        other_state
            .set_hosted_plugin_document(Some(document.clone()))
            .unwrap();
    }
    assert_eq!(
        crate::host::hosted_reload::hosted_document_cut(&state.hosted_document_revision),
        crate::host::hosted_reload::hosted_document_cut(&other_state.hosted_document_revision)
    );
    let other_document_restore =
        PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let other_document_result = other_document_restore
        .apply(&other_state, &bytes, &document)
        .unwrap();
    let other_document_withheld = other_document_result.ordinary_parameters.is_none()
        && other_document_result.baseline.is_none();
    drop(other_document_restore);
    let after_aba = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let after_aba_result = after_aba.apply(&state, &bytes, &document).unwrap();
    let after_aba_candidate = after_aba_result.baseline.is_some();
    after_aba
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            after_aba_result.baseline,
        )
        .unwrap();
    let _ = fixture.take_normalized_getter_threads();
    drop(after_aba);
    let roster_before = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .queue
        .vst3_roster_revision();
    let (fixture_tx, fixture_rx) = mpsc::channel();
    ui.run_on_ui_thread(&UiThreadTask::new(move || {
        fixture.request_parameter_titles_changed();
        fixture_tx.send(fixture).unwrap();
    }))
    .unwrap();
    let fixture = fixture_rx.recv().unwrap();
    let runtime_for_refresh = Arc::clone(&state.plugins.lock().unwrap()["dormant-vst3"].plugin);
    let consumed_rescan = runtime_for_refresh
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.take_parameters_rescan())
        })
        .unwrap();
    let old_roster_stale = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    let roster_after = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .queue
        .vst3_roster_revision();
    let pending_refresh = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let pending_refresh_result = pending_refresh.apply(&state, &bytes, &document).unwrap();
    let pending_refresh_withheld = pending_refresh_result.baseline.is_none();
    drop(pending_refresh);
    let visit = runtime_for_refresh.control_visit().unwrap();
    let (refresh_was_pending, refresh_still_pending) = visit
        .on_ui_thread_within(
            ui.as_ref(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            |plugin| {
                let before = plugin.has_pending_vst3_controller_refresh();
                plugin.re_read_controller();
                (before, plugin.has_pending_vst3_controller_refresh())
            },
        )
        .unwrap();
    drop(visit);
    drop(runtime_for_refresh);
    let refreshed = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let refreshed_result = refreshed.apply(&state, &bytes, &document).unwrap();
    let refreshed_revision = refreshed_result
        .baseline
        .as_ref()
        .map(|candidate| candidate.baseline.roster_revision);
    refreshed
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            refreshed_result.baseline,
        )
        .unwrap();
    let refreshed_installed = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_some();
    let refreshed_read_threads = fixture.take_normalized_getter_threads();
    drop(refreshed);
    use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
    let same_registration_revoked = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    let same_ui_restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let same_ui_result = same_ui_restore.apply(&state, &bytes, &document).unwrap();
    let same_ui_new_candidate = same_ui_result.baseline.is_some();
    same_ui_restore
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            same_ui_result.baseline,
        )
        .unwrap();
    let same_ui_new_installed = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_some();
    let _ = fixture.take_normalized_getter_threads();
    drop(same_ui_restore);

    let same_ui_before_publish =
        PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let same_ui_before_result = same_ui_before_publish
        .apply(&state, &bytes, &document)
        .unwrap();
    let same_ui_before_candidate = same_ui_before_result.baseline.is_some();
    use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
    same_ui_before_publish
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            same_ui_before_result.baseline,
        )
        .unwrap();
    let same_ui_before_withheld = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    drop(same_ui_before_publish);
    let fresh_ui = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let fresh_ui_result = fresh_ui.apply(&state, &bytes, &document).unwrap();
    let fresh_ui_candidate = fresh_ui_result.baseline.is_some();
    fresh_ui
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            fresh_ui_result.baseline,
        )
        .unwrap();
    let fresh_ui_installed = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_some();
    let _ = fixture.take_normalized_getter_threads();
    drop(fresh_ui);
    let replacement = Arc::new(DedicatedUiWindowHost::start());
    use_ui_thread(Arc::clone(&replacement) as Arc<dyn UiThread>);
    let revoked = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);

    let later = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let later_parameters = later.apply(&state, &bytes, &document).unwrap();
    let later_read_threads = fixture.take_normalized_getter_threads();
    let later_candidate_exists = later_parameters.baseline.is_some();
    use_ui_thread(Arc::clone(&replacement) as Arc<dyn UiThread>);
    later
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            later_parameters.baseline,
        )
        .unwrap();
    let replaced_before_publish = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
    drop(later);

    let runtime = Arc::clone(&state.plugins.lock().unwrap()["dormant-vst3"].plugin);
    let fence = Arc::clone(runtime.vst3_write_fence.as_ref().unwrap());
    let before_write = fence.quiescent_cut().unwrap();
    let (entered_tx, entered_rx) = mpsc::channel();
    let (resume_tx, resume_rx) = mpsc::channel();
    runtime.interpose_vst3_audio_enqueue(move || {
        entered_tx.send(()).unwrap();
        resume_rx.recv().unwrap();
    });
    let writer_runtime = Arc::clone(&runtime);
    let writer =
        std::thread::spawn(move || writer_runtime.enqueue_parameter_on_audio_thread(0, 0.6, 0));
    entered_rx.recv().unwrap();
    let slot_empty_while_held = !runtime.has_pending_parameter_writes();
    let held_cut = fence.quiescent_cut();
    let raced = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let raced_result = raced.apply(&state, &bytes, &document);
    resume_tx.send(()).unwrap();
    let write_accepted = writer.join().unwrap();
    let pending_after_release = runtime.has_pending_parameter_writes();
    let settled_cut = fence.quiescent_cut();
    let raced_result = raced_result.unwrap();
    let raced_baseline_was_none = raced_result.baseline.is_none();
    drop(raced);
    let mut slot = HostedPluginSlot::new(Arc::clone(&runtime));
    let mut left = [1.0; 16];
    let mut right = [1.0; 16];
    slot.process_audio(&mut left, &mut right, 16);
    let delivered_gain = fixture.processor_gain();

    let late = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let late_application = late.apply(&state, &bytes, &document).unwrap();
    let late_candidate_existed = late_application.baseline.is_some();
    let late_write_accepted = runtime.enqueue_parameter_on_audio_thread(0, 0.7, 0);
    slot.process_audio(&mut left, &mut right, 16);
    let late_write_drained = !runtime.has_pending_parameter_writes();
    let late_delivered_gain = fixture.processor_gain();
    late.publish(
        &state,
        "dormant-vst3",
        &document,
        None,
        None,
        late_application.baseline,
    )
    .unwrap();
    let drained_write_withheld = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    drop(late);

    let queue = Arc::clone(&receipt.lock().unwrap().vst3_stream.as_ref().unwrap().queue);
    let source_before_gesture = queue.vst3_quiescent_cut();
    let held_ui = ui.hold_next_task();
    let worker_state = Arc::clone(&state);
    let worker_document = document.clone();
    let worker_bytes = bytes.clone();
    let source_worker = std::thread::spawn(move || {
        let restore = PluginStateRestore::begin(&worker_state, "dormant-vst3", &worker_document)?;
        restore.apply(&worker_state, &worker_bytes, &worker_document)
    });
    held_ui.until_held();
    fixture.perform_editor_gesture(0.8);
    let source_after_gesture = queue.vst3_quiescent_cut();
    held_ui.release();
    let source_raced = source_worker.join().unwrap().unwrap();
    let source_race_unqualified = source_raced.baseline.is_none();
    let source_race_ordinary_succeeded = source_raced.ordinary_parameters.is_none();

    let source_before_meter = queue.vst3_quiescent_cut();
    fixture.report_read_only_meter(0.25);
    slot.process_audio(&mut left, &mut right, 16);
    let source_after_meter = queue.vst3_quiescent_cut();
    let pending_report_before = runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.has_pending_vst3_controller_updates())
        })
        .unwrap();
    let pending_restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let pending_application = pending_restore.apply(&state, &bytes, &document).unwrap();
    let pending_baseline_was_none = pending_application.baseline.is_none();
    let pending_report_after = runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.has_pending_vst3_controller_updates())
        })
        .unwrap();
    let forwarded = runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.flush_parameters_off_audio_thread())
        })
        .unwrap();
    let pending_after_forward = runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.has_pending_vst3_controller_updates())
        })
        .unwrap();
    drop(pending_restore);

    fixture.accept_meter_setter();
    let report_witness = runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.vst3_controller_report_witness())
        })
        .unwrap()
        .unwrap();
    let before_publish = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let before_result = before_publish.apply(&state, &bytes, &document).unwrap();
    let before_candidate = before_result
        .baseline
        .expect("a settled report queue qualifies");
    let before_report_cut = before_candidate.baseline.report_cut;
    let before_source_cut = before_candidate.baseline.source_cut;
    let before_write_cut = before_candidate.baseline.write_cut;
    let before_roster = before_candidate.baseline.roster_revision;
    let same_live_witness = before_candidate
        .baseline
        .report_witness
        .same_queue(&report_witness);
    fixture.report_read_only_meter(0.3);
    slot.process_audio(&mut left, &mut right, 16);
    let visit = runtime.control_visit().unwrap();
    let before_forwarded = visit
        .on_ui_thread_within(
            ui.as_ref(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            |plugin| plugin.flush_parameters_off_audio_thread(),
        )
        .unwrap();
    drop(visit);
    let before_drained = runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(!plugin.has_pending_vst3_controller_updates())
        })
        .unwrap();
    let before_cut_changed = report_witness
        .cut()
        .is_some_and(|cut| cut != before_report_cut);
    let before_other_cuts_unchanged = queue.vst3_quiescent_cut() == Some(before_source_cut)
        && fence.quiescent_cut() == Some(before_write_cut)
        && queue.vst3_roster_revision() == Some(before_roster);
    before_publish
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            Some(before_candidate),
        )
        .unwrap();
    let drained_before_publication_withheld = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    drop(before_publish);

    let after_publish = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let after_result = after_publish.apply(&state, &bytes, &document).unwrap();
    let after_candidate = after_result
        .baseline
        .expect("a later restore requalifies the actual report cut");
    let after_value = after_candidate.baseline.parameters[0].value;
    let after_report_cut = after_candidate.baseline.report_cut;
    let after_source_cut = after_candidate.baseline.source_cut;
    let after_write_cut = after_candidate.baseline.write_cut;
    let after_roster = after_candidate.baseline.roster_revision;
    after_publish
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            Some(after_candidate),
        )
        .unwrap();
    let installed_before_late_report = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_some();
    fixture.report_read_only_meter(0.4);
    slot.process_audio(&mut left, &mut right, 16);
    let visit = runtime.control_visit().unwrap();
    let after_forwarded = visit
        .on_ui_thread_within(
            ui.as_ref(),
            Duration::from_secs(2),
            Duration::from_secs(2),
            |plugin| plugin.flush_parameters_off_audio_thread(),
        )
        .unwrap();
    drop(visit);
    let after_drained = runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(!plugin.has_pending_vst3_controller_updates())
        })
        .unwrap();
    let after_cut_changed = report_witness
        .cut()
        .is_some_and(|cut| cut != after_report_cut);
    let after_other_cuts_unchanged = queue.vst3_quiescent_cut() == Some(after_source_cut)
        && fence.quiescent_cut() == Some(after_write_cut)
        && queue.vst3_roster_revision() == Some(after_roster);
    let drained_after_publication_withheld = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    drop(after_publish);
    let attach_restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let attach_restore_result = attach_restore.apply(&state, &bytes, &document).unwrap();
    attach_restore
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            None,
            attach_restore_result.baseline,
        )
        .unwrap();
    let before_attach_baseline = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .starting_baseline()
        .unwrap();
    let before_attach_transfer = fence.transfer.quiescent_cut().unwrap();
    let old_endpoint = Arc::clone(runtime.vst3_replay_endpoint.as_ref().unwrap());
    let old_baseline = &before_attach_baseline;
    let old_ticket = old_endpoint
        .submit(daw_plugin_host::vst3_wrapper::Vst3ReplayRequest {
            parameter: old_baseline.parameters[0].id,
            value: 0.55,
            cuts: daw_plugin_host::vst3_wrapper::Vst3ReplayCuts {
                source: old_baseline.source_cut,
                write: old_baseline.write_cut,
                lifecycle: old_baseline.lifecycle_cut,
                transfer: before_attach_transfer,
                document: old_baseline.document_cut,
                ui: old_baseline.ui_revision,
                roster: old_baseline.roster_revision,
                report_issued: old_baseline.report_cut.0,
                report_dropped: old_baseline.report_cut.1,
            },
        })
        .unwrap();
    drop(attach_restore);
    drop(slot);
    drop(runtime);

    let (engine, commands, retired) = daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    let attached = attach_dormant_plugins(&state, 1).unwrap();
    let (same_receipt, same_fence, same_queue) = {
        let plugins = state.engine_plugins.lock().unwrap();
        let instance = plugins.get("dormant-vst3").unwrap();
        (
            instance
                .runtime
                .reload_receipt
                .as_ref()
                .is_some_and(|actual| Arc::ptr_eq(actual, &receipt)),
            instance
                .runtime
                .vst3_write_fence
                .as_ref()
                .is_some_and(|actual| Arc::ptr_eq(actual, &fence)),
            instance
                .parameter_events
                .as_ref()
                .is_some_and(|actual| Arc::ptr_eq(actual, &queue)),
        )
    };
    let attached_runtime =
        Arc::clone(&state.engine_plugins.lock().unwrap()["dormant-vst3"].runtime);
    let attached_witness = attached_runtime
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, std::convert::Infallible>(plugin.vst3_controller_report_witness())
        })
        .unwrap()
        .unwrap();
    let same_report_witness = report_witness.same_queue(&attached_witness);
    let baseline_preserved_after_attach = {
        let receipt = receipt.lock().unwrap();
        let stream = receipt.vst3_stream.as_ref().unwrap();
        stream
            .starting_baseline()
            .is_some_and(|current| Arc::ptr_eq(&current, &before_attach_baseline))
            && stream.baseline_is_current(&before_attach_baseline)
    };
    let endpoint = Arc::clone(attached_runtime.vst3_replay_endpoint.as_ref().unwrap());
    let endpoint_was_replaced = !Arc::ptr_eq(&old_endpoint, &endpoint);
    let old_request_never_claimed =
        old_endpoint.cancel(old_ticket) && old_endpoint.release(old_ticket);
    drop(old_endpoint);
    let baseline = Arc::clone(&before_attach_baseline);
    let cuts = daw_plugin_host::vst3_wrapper::Vst3ReplayCuts {
        source: baseline.source_cut,
        write: baseline.write_cut,
        lifecycle: baseline.lifecycle_cut,
        transfer: fence.transfer.quiescent_cut().unwrap(),
        document: baseline.document_cut,
        ui: baseline.ui_revision,
        roster: baseline.roster_revision,
        report_issued: baseline.report_cut.0,
        report_dropped: baseline.report_cut.1,
    };
    let request = daw_plugin_host::vst3_wrapper::Vst3ReplayRequest {
        parameter: baseline.parameters[0].id,
        value: 0.6,
        cuts,
    };
    struct ProbeWorker {
        release: Option<mpsc::Sender<()>>,
        thread: Option<std::thread::JoinHandle<[f32; 16]>>,
    }
    impl Drop for ProbeWorker {
        fn drop(&mut self) {
            if let Some(release) = self.release.take() {
                let _ = release.send(());
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
    let held_ticket = endpoint.submit(request).unwrap();
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    assert!(endpoint.interpose_before_claim(move || {
        let _ = entered_tx.send(());
        let _ = release_rx.recv_timeout(Duration::from_secs(5));
    }));
    let worker_runtime = Arc::clone(&attached_runtime);
    let thread = std::thread::spawn(move || {
        let mut slot = HostedPluginSlot::new(worker_runtime);
        let mut left = [1.0_f32; 16];
        let mut right = [1.0_f32; 16];
        slot.process_audio(&mut left, &mut right, 16);
        left
    });
    let mut worker = ProbeWorker {
        release: Some(release_tx),
        thread: Some(thread),
    };
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    state
        .set_hosted_plugin_document(Some(HostedPluginDocument {
            window_id: "window".into(),
            document_id: "other".into(),
        }))
        .unwrap();
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .unwrap();
    worker.release.take().unwrap().send(()).unwrap();
    let withheld_pcm = worker.thread.take().unwrap().join().unwrap();
    drop(worker);
    let preclaim_withheld = endpoint.outcome(held_ticket)
        == Some(daw_plugin_host::vst3_wrapper::Vst3ReplayOutcome::Withheld);
    assert!(endpoint.release(held_ticket));
    let preclaim_pcm_unchanged = withheld_pcm
        .iter()
        .all(|sample| (*sample - 0.35).abs() < 1e-6);

    attached_runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin.flush_parameters_off_audio_thread();
            Ok::<_, std::convert::Infallible>(())
        })
        .unwrap();
    let requalified = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let application = requalified.apply(&state, &bytes, &document).unwrap();
    requalified
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            application.ordinary_parameters.as_deref(),
            application.baseline,
        )
        .unwrap();
    drop(requalified);
    let baseline = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .starting_baseline()
        .unwrap();
    let request = daw_plugin_host::vst3_wrapper::Vst3ReplayRequest {
        parameter: baseline.parameters[0].id,
        value: 0.6,
        cuts: daw_plugin_host::vst3_wrapper::Vst3ReplayCuts {
            source: baseline.source_cut,
            write: baseline.write_cut,
            lifecycle: baseline.lifecycle_cut,
            transfer: fence.transfer.quiescent_cut().unwrap(),
            document: baseline.document_cut,
            ui: baseline.ui_revision,
            roster: baseline.roster_revision,
            report_issued: baseline.report_cut.0,
            report_dropped: baseline.report_cut.1,
        },
    };
    let ui_ticket = endpoint.submit(request).unwrap();
    let (ui_entered_tx, ui_entered_rx) = mpsc::channel();
    let (ui_release_tx, ui_release_rx) = mpsc::channel();
    assert!(endpoint.interpose_before_claim(move || {
        let _ = ui_entered_tx.send(());
        let _ = ui_release_rx.recv_timeout(Duration::from_secs(5));
    }));
    let ui_worker_runtime = Arc::clone(&attached_runtime);
    let thread = std::thread::spawn(move || {
        let mut slot = HostedPluginSlot::new(ui_worker_runtime);
        let mut left = [1.0_f32; 16];
        let mut right = [1.0_f32; 16];
        slot.process_audio(&mut left, &mut right, 16);
        left
    });
    let mut ui_worker = ProbeWorker {
        release: Some(ui_release_tx),
        thread: Some(thread),
    };
    ui_entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    use_ui_thread(Arc::clone(&ui) as Arc<dyn UiThread>);
    ui_worker.release.take().unwrap().send(()).unwrap();
    let ui_withheld_pcm = ui_worker.thread.take().unwrap().join().unwrap();
    drop(ui_worker);
    let ui_preclaim_withheld = endpoint.outcome(ui_ticket)
        == Some(daw_plugin_host::vst3_wrapper::Vst3ReplayOutcome::Withheld);
    assert!(endpoint.release(ui_ticket));
    let ui_pcm_unchanged = ui_withheld_pcm
        .iter()
        .all(|sample| (*sample - 0.35).abs() < 1e-6);
    attached_runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin.flush_parameters_off_audio_thread();
            Ok::<_, std::convert::Infallible>(())
        })
        .unwrap();
    let ui_restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let ui_application = ui_restore.apply(&state, &bytes, &document).unwrap();
    ui_restore
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            ui_application.ordinary_parameters.as_deref(),
            ui_application.baseline,
        )
        .unwrap();
    drop(ui_restore);
    let baseline = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .starting_baseline()
        .unwrap();
    let request = daw_plugin_host::vst3_wrapper::Vst3ReplayRequest {
        parameter: baseline.parameters[0].id,
        value: 0.6,
        cuts: daw_plugin_host::vst3_wrapper::Vst3ReplayCuts {
            source: baseline.source_cut,
            write: baseline.write_cut,
            lifecycle: baseline.lifecycle_cut,
            transfer: fence.transfer.quiescent_cut().unwrap(),
            document: baseline.document_cut,
            ui: baseline.ui_revision,
            roster: baseline.roster_revision,
            report_issued: baseline.report_cut.0,
            report_dropped: baseline.report_cut.1,
        },
    };
    struct WriterWorker {
        release: Option<mpsc::Sender<()>>,
        thread: Option<std::thread::JoinHandle<bool>>,
    }
    impl Drop for WriterWorker {
        fn drop(&mut self) {
            if let Some(release) = self.release.take() {
                let _ = release.send(());
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
    let writer_ticket = endpoint.submit(request).unwrap();
    let (writer_entered_tx, writer_entered_rx) = mpsc::channel();
    let (writer_release_tx, writer_release_rx) = mpsc::channel();
    attached_runtime.interpose_vst3_audio_enqueue(move || {
        let _ = writer_entered_tx.send(());
        let _ = writer_release_rx.recv_timeout(Duration::from_secs(5));
    });
    let writer_runtime = Arc::clone(&attached_runtime);
    let parameter = request.parameter;
    let thread = std::thread::spawn(move || {
        writer_runtime.enqueue_parameter_on_audio_thread(parameter, 0.8, 0)
    });
    let mut writer = WriterWorker {
        release: Some(writer_release_tx),
        thread: Some(thread),
    };
    writer_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    let newer_writer_accepted =
        attached_runtime.enqueue_parameter_on_audio_thread(parameter, 0.45, 0);
    let mut writer_slot = HostedPluginSlot::new(Arc::clone(&attached_runtime));
    let mut writer_left = [1.0_f32; 16];
    let mut writer_right = [1.0_f32; 16];
    writer_slot.process_audio(&mut writer_left, &mut writer_right, 16);
    let held_writer_withheld = endpoint.outcome(writer_ticket)
        == Some(daw_plugin_host::vst3_wrapper::Vst3ReplayOutcome::Withheld);
    let newer_pcm = writer_left
        .iter()
        .all(|sample| (*sample - 0.45).abs() < 1e-6);
    assert!(endpoint.release(writer_ticket));
    writer.release.take().unwrap().send(()).unwrap();
    let older_writer_accepted = writer.thread.take().unwrap().join().unwrap();
    drop(writer);
    writer_left.fill(1.0);
    writer_right.fill(1.0);
    writer_slot.process_audio(&mut writer_left, &mut writer_right, 16);
    let older_pcm = writer_left
        .iter()
        .all(|sample| (*sample - 0.8).abs() < 1e-6);
    drop(writer_slot);
    attached_runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin.flush_parameters_off_audio_thread();
            Ok::<_, std::convert::Infallible>(())
        })
        .unwrap();
    let final_restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let final_application = final_restore.apply(&state, &bytes, &document).unwrap();
    final_restore
        .publish(
            &state,
            "dormant-vst3",
            &document,
            None,
            final_application.ordinary_parameters.as_deref(),
            final_application.baseline,
        )
        .unwrap();
    drop(final_restore);
    let baseline = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .starting_baseline()
        .unwrap();
    let request = daw_plugin_host::vst3_wrapper::Vst3ReplayRequest {
        parameter: baseline.parameters[0].id,
        value: 0.6,
        cuts: daw_plugin_host::vst3_wrapper::Vst3ReplayCuts {
            source: baseline.source_cut,
            write: baseline.write_cut,
            lifecycle: baseline.lifecycle_cut,
            transfer: fence.transfer.quiescent_cut().unwrap(),
            document: baseline.document_cut,
            ui: baseline.ui_revision,
            roster: baseline.roster_revision,
            report_issued: baseline.report_cut.0,
            report_dropped: baseline.report_cut.1,
        },
    };
    let ticket = endpoint.submit(request).unwrap();
    let mut attached_slot = HostedPluginSlot::new(Arc::clone(&attached_runtime));
    let mut replay_left = [1.0_f32; 16];
    let mut replay_right = [1.0_f32; 16];
    attached_slot.process_audio(&mut replay_left, &mut replay_right, 16);
    let actual_sdk_ack = endpoint.outcome(ticket);
    let actual_pcm = replay_left
        .iter()
        .all(|sample| (*sample - 0.6).abs() < 1e-6);
    assert!(endpoint.release(ticket));
    drop(attached_slot);
    drop(endpoint);
    drop(attached_runtime);
    let dormant_removed = !state.plugins.lock().unwrap().contains_key("dormant-vst3");
    let attached_count = attached.len();
    let after_attach_transfer = fence.transfer.quiescent_cut();
    ui.run_on_ui_thread(&UiThreadTask::new_release(move || {
        drop(commands);
        drop(retired);
        drop(state);
        drop(fixture);
    }))
    .unwrap();

    assert!(
        aba_ordinary_succeeded
            && aba_candidate_withheld
            && other_document_withheld
            && after_aba_candidate
    );
    assert!(after_attach_transfer.is_some_and(|cut| cut > before_attach_transfer));
    assert!(baseline_preserved_after_attach);
    assert!(endpoint_was_replaced && old_request_never_claimed);
    assert!(preclaim_withheld && preclaim_pcm_unchanged);
    assert!(ui_preclaim_withheld && ui_pcm_unchanged);
    assert!(
        held_writer_withheld
            && newer_writer_accepted
            && older_writer_accepted
            && newer_pcm
            && older_pcm
    );
    assert_eq!(
        actual_sdk_ack,
        Some(daw_plugin_host::vst3_wrapper::Vst3ReplayOutcome::Accepted)
    );
    assert!(actual_pcm);
    assert_eq!(processor, 0.35);
    assert_eq!(controller, 0.35);
    assert!(ordinary_was_none);
    assert!(installed);
    assert!(consumed_rescan && old_roster_stale && pending_refresh_withheld);
    assert!(roster_before.is_some() && roster_after > roster_before);
    assert!(refresh_was_pending && !refresh_still_pending);
    assert_eq!(refreshed_revision, roster_after);
    assert!(refreshed_installed);
    assert_eq!(refreshed_read_threads, vec![ui.thread_id]);
    assert!(revoked);
    assert!(same_registration_revoked && same_ui_new_candidate && same_ui_new_installed);
    assert!(
        same_ui_before_candidate
            && same_ui_before_withheld
            && fresh_ui_candidate
            && fresh_ui_installed
    );
    assert!(later_candidate_exists);
    assert!(replaced_before_publish);
    assert_eq!(later_read_threads, vec![ui.thread_id]);
    assert!(slot_empty_while_held);
    assert_eq!(held_cut, None);
    assert!(raced_baseline_was_none);
    assert!(write_accepted && pending_after_release);
    assert!(settled_cut.is_some_and(|cut| cut > before_write));
    assert_eq!(delivered_gain, 0.6);
    assert!(late_candidate_existed && late_write_accepted && late_write_drained);
    assert_eq!(late_delivered_gain, 0.7);
    assert!(drained_write_withheld);
    assert!(source_before_gesture.is_some());
    assert!(source_after_gesture > source_before_gesture);
    assert!(source_race_unqualified && source_race_ordinary_succeeded);
    assert!(source_before_meter.is_some());
    assert_eq!(source_after_meter, source_before_meter);
    assert!(pending_report_before && pending_report_after);
    assert!(pending_baseline_was_none);
    assert!(forwarded && !pending_after_forward);
    assert!(
        same_live_witness
            && before_forwarded
            && before_drained
            && before_cut_changed
            && before_other_cuts_unchanged
    );
    assert!(drained_before_publication_withheld);
    assert_eq!(after_value, 0.35);
    assert!(
        installed_before_late_report
            && after_forwarded
            && after_drained
            && after_cut_changed
            && after_other_cuts_unchanged
    );
    assert!(drained_after_publication_withheld && same_report_witness);
    assert_eq!(attached_count, 1);
    assert!(dormant_removed && same_receipt && same_fence && same_queue);
    assert_eq!(
        accepted,
        Some(0.35),
        "the accepted dormant restore must return its controller reading"
    );
    assert_eq!(
        read_threads,
        vec![ui.thread_id],
        "the accepted controller read must run on the registered UI thread"
    );
}
