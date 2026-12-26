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
