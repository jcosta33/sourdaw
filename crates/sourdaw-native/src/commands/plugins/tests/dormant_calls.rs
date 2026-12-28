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
    use crate::host::plugin_host_requests::registered_ui_thread_guard;
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    use crate::host::ui_thread::{UiThread, UiThreadTask};
    use daw_plugin_host::vst3_wrapper::native_vst3_command_fixture;
    use daw_plugin_host::AudioPlugin;
    use std::sync::mpsc;

    let _gate_serial = serialize_against_exclusive_gate_holds();
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let (sender, receiver) = mpsc::channel();
    ui.run_on_ui_thread(&UiThreadTask::new(move || {
        let (wrapper, fixture) = native_vst3_command_fixture(0.2);
        let prior = wrapper.get_parameters()[0].value;
        sender.send((wrapper, fixture, prior)).unwrap();
    }))
    .unwrap();
    let (wrapper, fixture, prior) = receiver.recv().unwrap();
    assert_eq!(prior, 0.2);
    assert_eq!(fixture.take_normalized_getter_threads(), vec![ui.thread_id]);
    let state = AppState::default();
    let document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "document".into(),
    };
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .unwrap();
    state.plugins.lock().unwrap().insert(
        "dormant-vst3".into(),
        PluginInstanceData::dormant_fixture(wrapper.into()),
    );
    let bytes = fixture.state_for_gain(0.35);

    fixture.refuse_controller_component_state(true);
    let refused_controller = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    assert!(refused_controller
        .apply(&state, &bytes, &document)
        .unwrap()
        .is_none());
    assert_eq!(fixture.processor_gain(), 0.35);
    assert_eq!(fixture.controller_gain(), 0.2);
    drop(refused_controller);
    fixture.refuse_controller_component_state(false);

    let restore = PluginStateRestore::begin(&state, "dormant-vst3", &document).unwrap();
    let parameters = restore.apply(&state, &bytes, &document).unwrap();
    let processor = fixture.processor_gain();
    let controller = fixture.controller_gain();
    let read_threads = fixture.take_normalized_getter_threads();
    drop(restore);
    let record = state
        .plugins
        .lock()
        .unwrap()
        .remove("dormant-vst3")
        .unwrap();
    let runtime = Arc::try_unwrap(record.plugin)
        .ok()
        .expect("the dormant runtime has one owner");
    ui.run_on_ui_thread(&UiThreadTask::new_release(move || drop(runtime)))
        .unwrap();

    assert_eq!(processor, 0.35);
    assert_eq!(controller, 0.35);
    let accepted = parameters.as_ref().map(|parameters| parameters[0].value);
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
