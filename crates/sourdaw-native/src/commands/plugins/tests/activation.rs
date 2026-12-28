use super::super::*;
use super::support::params::*;
use super::support::runtime::*;
use super::support::scan::*;
use crate::host::hosted_reload::state_digest;
use crate::host::native_bridge::PARAMETER_TEXT_BUDGET;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;
use std::time::Instant;

/// The rate `daw_engine::engine_handle_for_command_capture`'s fixture
/// reports, so a test asserting against the native engine's own rate can
/// name the figure instead of re-deriving it from the fixture each time.
const TEST_ENGINE_SAMPLE_RATE: f64 = 48_000.0;

/// `native_activation_sample_rate` reads the running engine's rate
/// through its own lock-read-drop wiring. Which rate wins — the engine's
/// or the default output device's — is `resolve_activation_sample_rate`'s
/// decision and is pinned by the pure-helper tests below; this test pins
/// only that the wiring reaches the engine's rate at all.
#[test]
fn native_activation_sample_rate_pins_the_engine_rate_through_its_own_wiring() {
    let state = AppState::default();
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let rate = native_activation_sample_rate(&state).expect("the engine lock is free");

    assert_eq!(
        rate, TEST_ENGINE_SAMPLE_RATE,
        "the wiring reads the engine's own rate through its lock-read-drop path"
    );
}

/// A running engine's rate wins, and `resolve_activation_sample_rate`
/// never calls the default-output closure to get there — the closure
/// panics if it is, which is the discriminating half of this test: a
/// caller who forgot to short-circuit on `Some` would pay for the device
/// query, and reading the caller's `state.engine` lock around one would
/// hold it across a blocking device wait.
#[test]
fn a_running_engines_rate_wins_and_the_device_is_never_asked() {
    let rate = resolve_activation_sample_rate(Some(44_100.0), || {
        panic!("the device must not be queried while an engine runs")
    });

    assert_eq!(rate, 44_100.0);
}

/// Before an engine exists, activation reaches for the rate the next
/// engine will actually open its output device at — never a hardcoded
/// guess independent of the caller's own device query.
#[test]
fn without_an_engine_the_default_output_rate_is_the_activation_rate() {
    let rate = resolve_activation_sample_rate(None, || 22_050.0);

    assert_eq!(rate, 22_050.0);
}

/// A runtime activated at a rate other than the running engine's own is
/// parked — handed back rather than registered — and the refusal names
/// both rates so the mismatch is legible.
#[test]
fn a_runtime_activated_at_another_rate_is_parked_with_both_rates_named() {
    let state = AppState::default();
    let (mut engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();

    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Mistuned Fixture", Vec::new(), false);
    wrapper.set_engine_owned_command_fixture_sample_rate(44_100.0);
    let runtime: HostedRuntime = wrapper.into();

    let refusal = register_runtime_with_engine(
        &mut engine,
        &state,
        "mistuned-instance",
        runtime,
        RegisteredPlugin {
            name: "Mistuned Fixture",
            parameters: &[],
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            latency_frames: 0,
            load_resolution: &VettedRegistryEntry::fixture(),
            reload_receipt: None,
            loading_document: None,
        },
    )
    .err()
    .expect("a runtime activated on another clock must be refused");

    assert_eq!(
            refusal.reason.to_string(),
            "Cannot attach plugin 'Mistuned Fixture': it was activated at 44100 Hz but the engine renders at 48000 Hz",
            "the refusal names both the runtime's own rate and the engine's"
        );
    assert!(
        refusal.runtime.is_some(),
        "a mismatched runtime is handed back to be parked, not dropped"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .contains_key("mistuned-instance"),
        "a parked runtime leaves no engine registration behind"
    );
}

#[test]
fn hosted_reload_restores_and_recovers_a_dormant_runtime() {
    let plugins = LoadFixtureRoot::create("hosted-reload-dormant");
    let state = AppState::default();
    plugins.publish(
        &state,
        &[scanned("aaaa1111", "com.vendor.original", "clap")],
    );
    let saved = [48, 61, 35];
    let request = HostedReloadRequest {
        project_id: "aaaa4050-9999-4368-851f-c754297c6180".into(),
        device_id: "saved-device".into(),
        saved_state_sha256: Some(state_digest(&saved)),
    };
    let activate =
        |document: &HostedPluginDocument| {
            crate::block_on_test(activate_plugin_with_backend(
                PluginActivation {
                    plugin_id: PluginId("aaaa1111".into()),
                    instance_id: PluginInstanceId("dormant".into()),
                    scope: Some((document, Some(&request))),
                },
                &NoWindowHost,
                &state,
                plugins.scan_policy(),
                unexpected_rescan,
                |_, _, _, _, _| {
                    Ok(ClapWrapper::new_engine_owned_command_fixture(
                        "Dormant fixture",
                        vec![0],
                        false,
                    )
                    .into())
                },
            ))
        };
    let outgoing = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "outgoing".into(),
    };
    state
        .set_hosted_plugin_document(Some(outgoing.clone()))
        .unwrap();
    let loaded = activate(&outgoing).unwrap();
    assert_eq!(loaded.disposition, PluginActivationDisposition::Loaded);
    assert_eq!(loaded.instance.engine_plugin_id, None);

    crate::block_on_test(set_plugin_state_bytes(
        "dormant".into(),
        &saved,
        outgoing,
        &state,
    ))
    .unwrap();
    let before = dormant_plugin_runtime(&state, "dormant").unwrap().unwrap();
    let incoming = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "incoming".into(),
    };
    state
        .set_hosted_plugin_document(Some(incoming.clone()))
        .unwrap();
    let adopted = activate(&incoming).unwrap();
    assert_eq!(adopted.disposition, PluginActivationDisposition::Adopted);
    assert_eq!(adopted.instance.engine_plugin_id, None);
    let after = dormant_plugin_runtime(&state, "dormant").unwrap().unwrap();
    assert!(Arc::ptr_eq(&before, &after));
    assert_eq!(read_plugin_state_chunk("dormant", &state).unwrap(), saved);
}

#[test]
fn hosted_reload_requires_the_same_runtime_and_accepted_saved_state() {
    let plugins = LoadFixtureRoot::create("hosted-reload-receipt");
    let state = Arc::new(AppState::default());
    let (engine, _commands, _retired) = daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    plugins.publish(
        &state,
        &[
            scanned("aaaa1111", "com.vendor.original", "clap"),
            scanned("bbbb2222", "com.vendor.other", "clap"),
        ],
    );
    let outgoing = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "first".into(),
    };
    let current = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "third".into(),
    };
    let overtaking = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "next".into(),
    };
    let other_window = HostedPluginDocument {
        window_id: "other".into(),
        document_id: "fourth".into(),
    };
    let publish = |document: &HostedPluginDocument| {
        *state.hosted_plugin_document.write().unwrap() = Some(document.clone());
    };
    let saved = [9, 74, 101, 3, 225];
    let identity = |project: &str, device: &str, bytes: &[u8]| HostedReloadRequest {
        project_id: project.into(),
        device_id: device.into(),
        saved_state_sha256: Some(state_digest(bytes)),
    };
    let project = "aaaa4050-9999-4368-851f-c754297c6180";
    let wanted = identity(project, "device", &saved);
    let sibling = identity(project, "sibling-device", &[57]);
    let constructions = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let overtake_on_vendor_entry = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let activate = |document: &HostedPluginDocument,
                    request: &HostedReloadRequest,
                    plugin: &str,
                    instance: &str| {
        let observed = Arc::clone(&constructions);
        let overtaking_document = overtaking.clone();
        let flag = Arc::clone(&overtake_on_vendor_entry);
        let owner = Arc::downgrade(&state);
        crate::block_on_test(activate_plugin_with_backend(
            PluginActivation {
                plugin_id: PluginId(plugin.into()),
                instance_id: PluginInstanceId(instance.into()),
                scope: Some((document, Some(request))),
            },
            &NoWindowHost,
            &state,
            plugins.scan_policy(),
            unexpected_rescan,
            move |_, _, _, _, _| {
                observed.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let mut fixture = ClapWrapper::new_engine_owned_command_fixture(
                    "Receipt fixture",
                    vec![0],
                    false,
                );
                fixture.set_engine_owned_command_fixture_parameters(vec![
                    plugin_parameter(7, 0.25),
                    plugin_parameter(8, 0.4),
                ]);
                fixture.observe_engine_owned_command_fixture_vendor_calls(Box::new(move || {
                    if flag.swap(false, std::sync::atomic::Ordering::Relaxed) {
                        *owner
                            .upgrade()
                            .unwrap()
                            .hosted_plugin_document
                            .write()
                            .unwrap() = Some(overtaking_document.clone());
                    }
                }));
                Ok(fixture.into())
            },
        ))
    };
    let restore = |document: &HostedPluginDocument, instance: &str, bytes: &[u8]| {
        crate::block_on_test(set_plugin_state_bytes(
            instance.into(),
            bytes,
            document.clone(),
            &state,
        ))
    };
    publish(&outgoing);
    let first = activate(&outgoing, &wanted, "aaaa1111", "instance").unwrap();
    assert_eq!(first.disposition, PluginActivationDisposition::Loaded);
    activate(&outgoing, &sibling, "aaaa1111", "sibling").unwrap();
    restore(&outgoing, "instance", &saved).unwrap();
    restore(&outgoing, "sibling", &[57]).unwrap();
    assert!(matches!(
        activate(&outgoing, &wanted, "aaaa1111", "instance"),
        Err(PluginCommandError::InstanceAlreadyExists { .. })
    ));

    publish(&other_window);
    assert!(matches!(
        activate(&other_window, &wanted, "aaaa1111", "instance"),
        Err(PluginCommandError::InstanceAlreadyExists { .. })
    ));
    let live_runtime = engine_fixture_runtime(&state, "instance");
    live_runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin.set_engine_owned_command_fixture_parameters(vec![
                parameter_with_text(7, 0.9, "vendor value"),
                plugin_parameter(8, 0.4),
            ])
        })
        .expect("the vendor can change its own value while the renderer is absent");
    assert!(!live_runtime.has_pending_parameter_writes());
    assert_eq!(
        state.engine_plugins.lock().unwrap()["instance"].parameters[0].value,
        0.25,
        "the vendor-side change does not update the host write cache"
    );
    publish(&current);
    assert!(restore(&outgoing, "instance", &[255]).is_err());
    assert!(restore(&current, "instance", &[255]).is_err());
    let wrong_project = identity("a0b35d77-a909-4290-8582-e2031164dc69", "device", &saved);
    let wrong_device = identity(project, "wrong-device", &saved);
    let wrong_chunk = identity(project, "device", &[3, 74, 101, 9, 225]);
    for (request, plugin, instance) in [
        (&wrong_project, "aaaa1111", "instance"),
        (&wrong_device, "aaaa1111", "instance"),
        (&wrong_chunk, "aaaa1111", "instance"),
        (&wanted, "bbbb2222", "instance"),
        (&wanted, "aaaa1111", "sibling"),
    ] {
        assert!(matches!(
            activate(&current, request, plugin, instance),
            Err(PluginCommandError::InstanceAlreadyExists { .. })
        ));
    }
    let adopted = activate(&current, &wanted, "aaaa1111", "instance").unwrap();
    assert_eq!(adopted.disposition, PluginActivationDisposition::Adopted);
    assert_eq!(
        adopted.instance.engine_plugin_id,
        first.instance.engine_plugin_id
    );
    assert!(Arc::ptr_eq(
        &live_runtime,
        &engine_fixture_runtime(&state, "instance")
    ));
    assert_eq!(
        adopted.instance.parameters[0].value, 0.9,
        "adoption reports the retained runtime's live parameter"
    );
    assert_eq!(
        adopted.instance.parameters[0].display_text.as_deref(),
        Some("vendor value")
    );
    assert_eq!(read_plugin_state_chunk("instance", &state).unwrap(), saved);
    assert_eq!(
        read_plugin_state_chunk("sibling", &state).unwrap(),
        vec![57]
    );
    crate::block_on_test(set_plugin_parameter(
        PluginInstanceId("instance".into()),
        8,
        0.6,
        &state,
    ))
    .unwrap();
    assert!(live_runtime.has_pending_parameter_writes());
    let current_parameters = crate::block_on_test(get_plugin_parameters(
        PluginInstanceId("instance".into()),
        &state,
    ))
    .unwrap();
    assert_eq!(
        current_parameters
            .iter()
            .map(|parameter| (parameter.id, parameter.value))
            .collect::<Vec<_>>(),
        [(7, 0.9), (8, 0.6)],
        "a pending host write keeps both the adopted vendor value and the new host value"
    );
    assert_eq!(constructions.load(std::sync::atomic::Ordering::Relaxed), 2);
    let loaded = activate(&current, &wanted, "aaaa1111", "new-instance").unwrap();
    assert_eq!(loaded.disposition, PluginActivationDisposition::Loaded);
    assert_ne!(
        loaded.instance.engine_plugin_id,
        first.instance.engine_plugin_id
    );

    // The vendor was already inside its load when the new document
    // committed. Its old runtime may finish, but it cannot produce an
    // accepted restore receipt for either the old or the changed bytes.
    let overtaken_bytes = [255, 254];
    overtake_on_vendor_entry.store(true, std::sync::atomic::Ordering::Relaxed);
    assert!(restore(&current, "instance", &overtaken_bytes)
        .expect_err("a restore overtaken inside the vendor must refuse")
        .contains("document changed"));
    assert_eq!(
        read_plugin_state_chunk("instance", &state).unwrap(),
        overtaken_bytes
    );
    for request in [&wanted, &identity(project, "device", &overtaken_bytes)] {
        assert!(matches!(
            activate(&overtaking, request, "aaaa1111", "instance"),
            Err(PluginCommandError::InstanceAlreadyExists { .. })
        ));
    }
    assert_eq!(
        read_plugin_state_chunk("sibling", &state).unwrap(),
        vec![57]
    );
    write_plugin_parameter(PluginInstanceId("sibling".into()), 7, 0.6, &state).unwrap();
    let sibling_runtime = engine_fixture_runtime(&state, "sibling");
    assert!(sibling_runtime.has_pending_parameter_writes());
    let adopted_sibling = activate(&overtaking, &sibling, "aaaa1111", "sibling").unwrap();
    assert_eq!(
        adopted_sibling.disposition,
        PluginActivationDisposition::Adopted
    );
    assert!(Arc::ptr_eq(
        &sibling_runtime,
        &engine_fixture_runtime(&state, "sibling")
    ));
    assert_eq!(
        adopted_sibling.instance.parameters[0].value, 0.6,
        "adoption retains the accepted host value until the audio callback applies it"
    );
}

/// `load_plugin`'s own signature carries no rate parameter, so the only
/// value `create_runtime` can see is what `load_plugin_under_runtime_gate`
/// resolved from the running engine — never anything the caller supplied.
#[test]
fn load_plugin_activates_with_no_rate_from_the_caller() {
    let plugins = LoadFixtureRoot::create("load-plugin-activates-with-no-rate-from-the-caller");
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let observed_rate = Arc::new(Mutex::new(None));
    let observed = Arc::clone(&observed_rate);

    let instance = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("caller-supplies-no-rate".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, sample_rate, _mode| {
            *observed.lock().expect("observed rate lock is free") = Some(sample_rate);
            let mut wrapper = ClapWrapper::new_engine_owned_command_fixture(
                "Caller Supplies No Rate",
                Vec::new(),
                false,
            );
            wrapper.set_engine_owned_command_fixture_sample_rate(sample_rate);
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("a runtime activated at the engine's own rate must register");

    assert_eq!(
        *observed_rate.lock().expect("observed rate lock is free"),
        Some(TEST_ENGINE_SAMPLE_RATE),
        "the rate reaching create_runtime is the running engine's own — \
             load_plugin's public signature has nowhere for a caller to supply \
             one"
    );
    assert!(
        instance.engine_plugin_id.is_some(),
        "activating at the engine's own rate registers rather than parks"
    );
}

#[test]
fn load_plugin_returns_the_parameters_with_the_plugins_text() {
    let plugins = LoadFixtureRoot::create("load-plugin-returns-the-plugins-text");
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let instance = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("load-text".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, sample_rate, _mode| {
            let mut wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Load Text", Vec::new(), false);
            wrapper.set_engine_owned_command_fixture_sample_rate(sample_rate);
            wrapper.set_engine_owned_command_fixture_parameters(vec![parameter_with_text(
                7, 0.4, "40 %",
            )]);
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("the fixture runtime must load");

    assert_eq!(texts_of(&instance.parameters), vec![Some("40 %")]);
}

#[test]
fn load_plugin_starts_no_text_read_once_the_text_budget_is_spent() {
    let plugins = LoadFixtureRoot::create("load-plugin-text-budget");
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);
    let vendor_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&vendor_calls);

    let instance = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("load-text-budget".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, sample_rate, _mode| {
            let mut wrapper = ClapWrapper::new_engine_owned_command_fixture(
                "Load Text Budget",
                Vec::new(),
                false,
            );
            wrapper.set_engine_owned_command_fixture_sample_rate(sample_rate);
            wrapper.set_engine_owned_command_fixture_parameters(vec![
                parameter_with_text(7, 0.4, "40 %"),
                parameter_with_text(8, 0.6, "60 %"),
            ]);
            // Vendor call 0 is the enumeration; call 1 is the first text
            // read, which outlasts the whole budget as measured from inside
            // the read.
            wrapper.observe_engine_owned_command_fixture_vendor_calls(Box::new(move || {
                let call = counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if call == 1 {
                    let read_began = Instant::now();
                    while read_began.elapsed() < PARAMETER_TEXT_BUDGET {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                }
            }));
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("the fixture runtime must load");

    assert_eq!(texts_of(&instance.parameters), vec![Some("40 %"), None]);
    assert_eq!(
        vendor_calls.load(std::sync::atomic::Ordering::SeqCst),
        2,
        "the enumeration and one text read: no read starts once the budget is spent"
    );
}

#[test]
fn vst3_hosted_document_terminal_revision_withholds_private_authority() {
    use crate::host::hosted_reload::hosted_document_cut;
    use std::sync::atomic::Ordering;

    let state = AppState::default();
    state
        .hosted_document_revision
        .store(usize::MAX - 3, Ordering::SeqCst);
    assert_eq!(hosted_document_cut(&state.hosted_document_revision), None);
    let document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "document".into(),
    };
    state
        .set_hosted_plugin_document(Some(document.clone()))
        .unwrap();
    assert!(document.is_current(&state));
    assert_eq!(hosted_document_cut(&state.hosted_document_revision), None);
    state.set_hosted_plugin_document(None).unwrap();
    assert_eq!(hosted_document_cut(&state.hosted_document_revision), None);
}

#[test]
fn vst3_fresh_ui_inspection_and_retained_claim_preserve_provisional_owner() {
    use crate::commands::plugins::host_runtime::inspect_fresh_vst3_on_ui_thread;
    use crate::commands::plugins::hosted_recovery::prepare_hosted_recovery;
    use crate::commands::plugins::plugin_state::PluginStateRestore;
    use crate::host::hosted_reload::{HostedReloadIdentity, HostedReloadReceipt, HostedVst3Stream};
    use crate::host::native_bridge::HostedPluginSlot;
    use crate::host::plugin_host_requests::registered_ui_thread_guard;
    use crate::host::plugin_window::testing::DedicatedUiWindowHost;
    use crate::host::ui_thread::{UiThread, UiThreadTask};
    use crate::state::PluginInstanceData;
    use daw_engine::plugin_slot::NativePlugin;
    use daw_plugin_host::vst3_wrapper::native_vst3_command_fixture;
    use daw_plugin_host::AudioPlugin;
    use std::sync::mpsc;

    let _gate_serial = serialize_against_exclusive_gate_holds();
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let state = Arc::new(AppState::default());
    let old = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "old".into(),
    };
    let current = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "current".into(),
    };
    let next = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "next".into(),
    };
    state.set_hosted_plugin_document(Some(old.clone())).unwrap();
    let (send, recv) = mpsc::channel();
    ui.run_on_ui_thread(&UiThreadTask::new(move || {
        let (mut wrapper, fixture) = native_vst3_command_fixture(0.2);
        wrapper.set_state(&fixture.state_for_gain(0.2)).unwrap();
        send.send((wrapper, fixture)).unwrap();
    }))
    .unwrap();
    let (wrapper, fixture) = recv.recv().unwrap();
    let mut runtime: HostedRuntime = wrapper.into();
    let stream = HostedVst3Stream::new(
        runtime.parameter_event_queue().unwrap(),
        Arc::clone(&state.hosted_document_revision),
    )
    .unwrap();
    let no_ui =
        inspect_fresh_vst3_on_ui_thread(&NoWindowHost, &mut runtime, stream.clone(), &old, &state)
            .unwrap();
    assert!(no_ui.is_none());
    let (parameters, _, baseline) =
        inspect_fresh_vst3_on_ui_thread(&*ui, &mut runtime, stream.clone(), &old, &state)
            .unwrap()
            .unwrap();
    assert_eq!(parameters[0].value, 0.2);
    assert_eq!(parameters[0].display_text.as_deref(), Some("0.20 dB"));
    assert_eq!(fixture.take_normalized_getter_threads(), vec![ui.thread_id]);
    let baseline = baseline.expect("registered UI yields a provisional fresh snapshot");
    let mut state_bytes = fixture.state_for_gain(0.2);
    let mut request = HostedReloadRequest {
        project_id: "aaaa4050-9999-4368-851f-c754297c6180".into(),
        device_id: "device".into(),
        saved_state_sha256: Some(state_digest(&state_bytes)),
    };
    let mut record = PluginInstanceData::dormant_fixture(runtime);
    record.load_resolution.entry.format = "vst3".into();
    let vetted = record.load_resolution.clone();
    let mut stream = stream;
    stream.install_baseline(baseline);
    let old_snapshot = stream.starting_baseline().unwrap();
    assert!(stream.baseline_is_current(&old_snapshot));
    state
        .set_hosted_plugin_document(Some(current.clone()))
        .unwrap();
    state.set_hosted_plugin_document(Some(old.clone())).unwrap();
    assert!(
        !stream.baseline_is_current(&old_snapshot),
        "A→B→A cannot revive the old document snapshot"
    );
    let old_stream = stream.id.clone();
    let fence = Arc::clone(&stream.write_fence);
    let receipt = Arc::new(Mutex::new(HostedReloadReceipt {
        owner: old,
        adoption: Some(HostedReloadIdentity {
            project_id: request.project_id().unwrap(),
            device_id: request.device_id.clone(),
            plugin_id: "plugin".into(),
            accepted_state_sha256: request.saved_state_sha256.clone(),
        }),
        is_vst3: true,
        vst3_stream: Some(stream),
    }));
    let owner = Arc::get_mut(&mut record.plugin).unwrap();
    owner.reload_receipt = Some(Arc::clone(&receipt));
    owner.vst3_write_fence = Some(Arc::clone(&fence));
    state
        .plugins
        .lock()
        .unwrap()
        .insert("instance".into(), record);
    state
        .set_hosted_plugin_document(Some(current.clone()))
        .unwrap();
    let plugin_id = PluginId("plugin".into());
    let instance_id = PluginInstanceId("instance".into());
    let recovery = prepare_hosted_recovery(
        &state,
        &current,
        &request,
        &plugin_id,
        &instance_id,
        &vetted,
    )
    .unwrap()
    .unwrap();
    let before_transfer = fence.transfer.quiescent_cut().unwrap();
    let adopted =
        crate::block_on_test(recovery.complete(&state, &current, &plugin_id, &instance_id, &*ui))
            .unwrap();
    assert!(
        fence
            .transfer
            .quiescent_cut()
            .is_some_and(|cut| cut > before_transfer),
        "same-queue adoption invalidates old requests"
    );
    assert_eq!(adopted.parameters[0].value, 0.2);
    let new_stream = adopted.vst3_stream_id.unwrap();
    assert_ne!(old_stream, new_stream);
    {
        let receipt = receipt.lock().unwrap();
        assert_eq!(receipt.owner, current);
        let stream = receipt.vst3_stream.as_ref().unwrap();
        assert_eq!(stream.id, new_stream);
        assert_eq!(stream.eligible_baseline().unwrap().parameters[0].value, 0.2);
        assert!(Arc::ptr_eq(&stream.write_fence, &fence));
    }
    state_bytes = fixture.state_for_gain(0.35);
    request.saved_state_sha256 = Some(state_digest(&state_bytes));
    fixture.refuse_controller_component_state(true);
    let pre_restore_snapshot = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .starting_baseline()
        .unwrap();
    let refused = PluginStateRestore::begin(&state, "instance", &current).unwrap();
    assert!(
        !receipt
            .lock()
            .unwrap()
            .vst3_stream
            .as_ref()
            .unwrap()
            .baseline_is_current(&pre_restore_snapshot),
        "an old clone cannot take the new restore cut"
    );
    let refused_application = refused.apply(&state, &state_bytes, &current).unwrap();
    assert!(refused_application.baseline.is_none());
    assert_eq!(fixture.processor_gain(), 0.35);
    assert_eq!(fixture.controller_gain(), 0.2);
    refused
        .publish(
            &state,
            "instance",
            &current,
            request.saved_state_sha256.clone(),
            None,
            None,
        )
        .unwrap();
    drop(refused);
    state
        .set_hosted_plugin_document(Some(next.clone()))
        .unwrap();
    let recovery =
        prepare_hosted_recovery(&state, &next, &request, &plugin_id, &instance_id, &vetted)
            .unwrap()
            .unwrap();
    let refused_adoption =
        crate::block_on_test(recovery.complete(&state, &next, &plugin_id, &instance_id, &*ui))
            .unwrap();
    assert_eq!(refused_adoption.parameters[0].value, 0.2);
    assert!(receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .starting_baseline()
        .is_none());
    fixture.refuse_controller_component_state(false);
    let qualified = PluginStateRestore::begin(&state, "instance", &next).unwrap();
    let qualified_application = qualified.apply(&state, &state_bytes, &next).unwrap();
    assert!(qualified_application.baseline.is_some());
    qualified
        .publish(
            &state,
            "instance",
            &next,
            request.saved_state_sha256.clone(),
            None,
            qualified_application.baseline,
        )
        .unwrap();
    drop(qualified);
    assert!(
        !receipt
            .lock()
            .unwrap()
            .vst3_stream
            .as_ref()
            .unwrap()
            .baseline_is_current(&pre_restore_snapshot),
        "a later accepted restore cannot revive a previously captured snapshot"
    );
    let held_document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "held".into(),
    };
    state
        .set_hosted_plugin_document(Some(held_document.clone()))
        .unwrap();
    let recovery = prepare_hosted_recovery(
        &state,
        &held_document,
        &request,
        &plugin_id,
        &instance_id,
        &vetted,
    )
    .unwrap()
    .unwrap();
    let writer = Arc::clone(&state.plugins.lock().unwrap()["instance"].plugin);
    let held = ui.hold_next_task();
    let thread_ui = Arc::clone(&ui);
    let thread_state = Arc::clone(&state);
    let thread = std::thread::spawn(move || {
        crate::block_on_test(recovery.complete(
            &thread_state,
            &held_document,
            &plugin_id,
            &instance_id,
            &*thread_ui,
        ))
    });
    held.until_held();
    let accepted = writer.enqueue_parameter_on_audio_thread(0, 0.7, 0);
    held.release();
    let result = thread.join().unwrap();
    let withheld = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();

    let mut slot = HostedPluginSlot::new(Arc::clone(&writer));
    let mut left = [1.0; 16];
    let mut right = [1.0; 16];
    slot.process_audio(&mut left, &mut right, 16);
    let next = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "held".into(),
    };
    state_bytes = fixture.state_for_gain(0.35);
    request.saved_state_sha256 = Some(state_digest(&state_bytes));
    let restore = PluginStateRestore::begin(&state, "instance", &next).unwrap();
    let restored = restore.apply(&state, &state_bytes, &next).unwrap();
    let candidate = restored
        .baseline
        .expect("the settled owner supplies a candidate");
    let baseline = candidate.baseline.clone();
    restore
        .publish(
            &state,
            "instance",
            &next,
            request.saved_state_sha256.clone(),
            None,
            Some(candidate),
        )
        .unwrap();
    drop(restore);
    let (stream_id, prior) = {
        let receipt = receipt.lock().unwrap();
        let stream = receipt.vst3_stream.as_ref().unwrap();
        (
            stream.id.clone(),
            stream.starting_baseline().expect("restore was qualified"),
        )
    };
    let final_document = HostedPluginDocument {
        window_id: "window".into(),
        document_id: "final".into(),
    };
    state
        .set_hosted_plugin_document(Some(final_document.clone()))
        .unwrap();
    let plugin_id = PluginId("plugin".into());
    let instance_id = PluginInstanceId("instance".into());
    let recovery = prepare_hosted_recovery(
        &state,
        &final_document,
        &request,
        &plugin_id,
        &instance_id,
        &vetted,
    )
    .unwrap()
    .unwrap();
    let mut values = baseline.parameters.clone();
    let late_write = writer.enqueue_parameter_on_audio_thread(0, 0.8, 0);
    slot.process_audio(&mut left, &mut right, 16);
    let late_drained = !writer.has_pending_parameter_writes();
    let (source_unchanged, write_advanced) = {
        let receipt = receipt.lock().unwrap();
        let stream = receipt.vst3_stream.as_ref().unwrap();
        (
            stream.queue.vst3_quiescent_cut() == Some(baseline.source_cut),
            stream
                .write_fence
                .quiescent_cut()
                .is_some_and(|cut| cut > baseline.write_cut),
        )
    };
    let late_claim = crate::block_on_test(recovery.claim(
        &state,
        &final_document,
        &instance_id,
        &mut values,
        None,
        Some((stream_id, prior, baseline)),
    ));
    let late_withheld = receipt
        .lock()
        .unwrap()
        .vst3_stream
        .as_ref()
        .unwrap()
        .eligible_baseline()
        .is_none();
    drop(slot);
    drop(writer);
    let record = state.plugins.lock().unwrap().remove("instance").unwrap();
    let runtime = Arc::try_unwrap(record.plugin)
        .ok()
        .expect("one dormant owner");
    ui.run_on_ui_thread(&UiThreadTask::new_release(move || {
        drop(runtime);
        drop(fixture);
    }))
    .unwrap();
    assert!(accepted);
    assert!(result.is_ok());
    assert!(withheld);
    assert!(late_write && late_drained && source_unchanged && write_advanced);
    assert!(late_claim.is_ok() && late_withheld);
}
