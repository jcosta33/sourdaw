use super::super::*;
use super::support::runtime::*;
use super::support::scan::*;
use super::support::ui::*;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::scheduler::HOSTED_PLUGIN_RESERVE;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::scanner::ScannedPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;
use std::sync::Mutex;

const TEST_ENGINE_SAMPLE_RATE: f64 = 48_000.0;

/// A load the running engine refuses tears its runtime down holding nothing:
/// not the engine lock, not the runtime gate, not the lifecycle lease.
///
/// Destroying a plugin runs its own `deactivate`, `destroy` and `deinit` on
/// this thread, for as long as the plugin takes. Under the engine lock that
/// is the shell's quit cascade waiting on third-party code; under
/// `PLUGIN_RUNTIME_GATE`, which is fair, it is a queued
/// `unload_all_plugin_runtimes` writer and — behind that writer — every
/// later load and unload, plus each graph batch's `try_read` attach failing
/// outright for the whole window. The fixture reports what this thread still
/// held when it went down.
///
/// Reached by crossing the session ceiling from inside the injected
/// constructor, which is the one moment between the load's early ergonomic
/// check and the registration that re-decides it: that is the count-then-act
/// race `insert_engine_plugin_record` exists to close, and the only way this
/// path's post-move refusal happens with a plugin that activated properly.
#[test]
fn a_load_the_engine_refuses_tears_its_runtime_down_holding_no_lock() {
    let plugins =
        LoadFixtureRoot::create("a-load-the-engine-refuses-tears-its-runtime-down-holding-no-");
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let engine_free_at_teardown = Arc::new(std::sync::atomic::AtomicBool::new(false));
    take_teardown_events();

    let error = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("refused-by-the-engine".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        {
            let observed_state = Arc::clone(&state);
            let engine_free = Arc::clone(&engine_free_at_teardown);
            move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
                // The ceiling is crossed here, after the load read it and before
                // the registration reads it again.
                for index in 0..HOSTED_PLUGIN_RESERVE {
                    insert_engine_owned_fixture(
                        &observed_state,
                        &format!("ceiling-{index}"),
                        Vec::new(),
                    );
                }
                let mut wrapper = ClapWrapper::new_engine_owned_command_fixture(
                    "Refused By The Engine",
                    Vec::new(),
                    false,
                );
                wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
                    note_teardown_event(TeardownEvent::RuntimeTornDown);
                    engine_free.store(
                        observed_state.engine.try_lock().is_ok(),
                        std::sync::atomic::Ordering::SeqCst,
                    );
                }));
                Ok(HostedRuntime::from(wrapper))
            }
        },
    ))
    .expect_err("a session already at its ceiling must refuse the load")
    .to_string();

    assert!(
        error.contains("native plugin instances"),
        "the caller is told the session is full, got: {error}"
    );
    assert!(
        !state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .contains_key("refused-by-the-engine"),
        "a refused load parks nothing: the caller owns no instance to retry"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .contains_key("refused-by-the-engine"),
        "and the engine kept none of it"
    );
    let events = take_teardown_events();
    assert!(
        events.contains(&TeardownEvent::RuntimeTornDown),
        "the refused runtime must actually have been torn down, not leaked"
    );
    assert!(
        engine_free_at_teardown.load(std::sync::atomic::Ordering::SeqCst),
        "a plugin's teardown must not run under the engine lock: the quit \
             cascade takes it from the shell's UI thread"
    );
    assert_eq!(
        event_before_teardown(&events),
        Some(TeardownEvent::RuntimeGateReleased),
        "nor under the runtime gate, which is fair: a quit's write request \
             queued behind this teardown parks every later load and unload, and \
             fails every batch's attach outright. Got: {events:?}"
    );
}

/// The editor-support ask is an exit like the refusals, and it holds an
/// activated plugin when it fails.
///
/// It is the one step between the runtime's construction and its handover
/// that leaves this thread entirely: the answer for VST3 is a real
/// `createView`, so the ask crosses to the shell's UI thread and comes back
/// with an error when that thread cannot take it. Nothing about the plugin
/// is wrong at that point — it activated — so the load has a live runtime to
/// tear down, and it owes that teardown the same order every other refusal
/// owes it.
#[test]
fn a_load_whose_editor_ask_never_reached_the_shell_tears_down_off_the_runtime_gate() {
    let plugins =
        LoadFixtureRoot::create("a-load-whose-editor-ask-never-reached-the-shell-tears-down-o");
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let engine_free_at_teardown = Arc::new(std::sync::atomic::AtomicBool::new(false));
    take_teardown_events();

    let error = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("editor-ask-unanswered".to_string()),
        &ScriptedUiWindowHost::refusing_the_editor_ask(),
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        {
            let observed_state = Arc::clone(&state);
            let engine_free = Arc::clone(&engine_free_at_teardown);
            move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
                let mut wrapper = ClapWrapper::new_engine_owned_command_fixture(
                    "Editor Ask Unanswered",
                    Vec::new(),
                    true,
                );
                wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
                    note_teardown_event(TeardownEvent::RuntimeTornDown);
                    engine_free.store(
                        observed_state.engine.try_lock().is_ok(),
                        std::sync::atomic::Ordering::SeqCst,
                    );
                }));
                Ok(HostedRuntime::from(wrapper))
            }
        },
    ))
    .expect_err("a load whose editor ask never ran must not report a loaded plugin")
    .to_string();

    assert!(
        error.contains("UI thread"),
        "the caller is told the shell never took the ask, got: {error}"
    );
    assert!(
        !state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .contains_key("editor-ask-unanswered"),
        "a load refused before the handover parks nothing"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .contains_key("editor-ask-unanswered"),
        "and hands the engine nothing"
    );
    let events = take_teardown_events();
    assert!(
        events.contains(&TeardownEvent::RuntimeTornDown),
        "the runtime it built must actually have been torn down, not leaked"
    );
    assert!(
        engine_free_at_teardown.load(std::sync::atomic::Ordering::SeqCst),
        "a plugin's teardown must not run under the engine lock: the quit \
             cascade takes it from the shell's UI thread"
    );
    assert_eq!(
        event_before_teardown(&events),
        Some(TeardownEvent::RuntimeGateReleased),
        "nor under the runtime gate, which is fair: a quit's write request \
             queued behind this teardown parks every later load and unload, and \
             fails every batch's attach outright. Got: {events:?}"
    );
}

/// The load path installs the host-request wake with no lock of the app's
/// held.
///
/// Installing one crosses the runtime's access seam, which waits on the
/// instance's control gate — held across the plugin's own `open_gui` while
/// an editor opens — and then on the audio thread's claim for as long as the
/// bounded seam allows. Under `state.engine` that wait is every graph batch,
/// every transport update and the shell's own quit cascade parked behind a
/// third party's editor code. The fixture reports what the installing thread
/// held at the moment it was installed.
#[test]
fn a_load_installs_the_host_request_wake_with_the_engine_lock_free() {
    let plugins =
        LoadFixtureRoot::create("a-load-installs-the-host-request-wake-with-the-engine-lock-f");
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let installs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let engine_free_at_install = Arc::new(std::sync::atomic::AtomicBool::new(false));

    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("wake-installed".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        {
            let observed_state = Arc::clone(&state);
            let installs = Arc::clone(&installs);
            let engine_free = Arc::clone(&engine_free_at_install);
            move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
                let mut wrapper =
                    ClapWrapper::new_engine_owned_command_fixture("Wake Loaded", Vec::new(), false);
                wrapper.observe_engine_owned_command_fixture_notifier_install(Box::new(
                    move || {
                        installs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        engine_free.store(
                            observed_state.engine.try_lock().is_ok(),
                            std::sync::atomic::Ordering::SeqCst,
                        );
                    },
                ));
                Ok(HostedRuntime::from(wrapper))
            }
        },
    ))
    .expect("a load against a running engine must succeed");

    assert_eq!(
        installs.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "an engine-owned instance must carry its own host requests"
    );
    assert!(
        engine_free_at_install.load(std::sync::atomic::Ordering::SeqCst),
        "the wake must be installed with the engine lock free: the wait is \
             the plugin's, and everything behind that lock would wait with it"
    );
}

/// A load resolves the registry entry the scan wrote, and an `"instrument"`
/// category is the one scan answer that must carry through registration as
/// `Generator`: the engine-owned record this load produces is exactly what
/// `commands::graph::map_device` reads back when the panel later splices
/// this instance into a strip, so a dropped kind here is a silenced clip
/// two modules away.
#[test]
fn a_loaded_instrument_registers_its_generator_kind() {
    let plugins = LoadFixtureRoot::create("a-loaded-instrument-registers-its-generator-kind");
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(
        &state,
        &[ScannedPlugin {
            category: "instrument".to_string(),
            ..scanned("instrument1111", "com.vendor.synth", "clap")
        }],
    );

    crate::block_on_test(load_plugin_with_backend(
        PluginId("instrument1111".to_string()),
        PluginInstanceId("instrument-instance".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            let wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Synth Fixture", Vec::new(), false);
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("an instrument load against a running engine must succeed");

    assert_eq!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .get("instrument-instance")
            .expect("the load must have registered the instance")
            .chain_kind,
        DeviceKind::Generator,
        "an instrument's registry category must carry through to the engine record"
    );
}

/// Loading a plugin into a running engine must read latency before taking
/// the engine lock so no latency getter call ever runs under `state.engine`.
#[test]
fn a_load_into_a_running_engine_reads_plugin_latency_before_taking_the_engine_lock() {
    let plugins = LoadFixtureRoot::create(
        "a-load-into-a-running-engine-reads-plugin-latency-before-taking-the-engine-lock",
    );
    let state = Arc::new(AppState::default());
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa2222", "com.vendor.latent", "clap")]);

    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let block_once = Arc::new(Mutex::new(Some((entered_tx, release_rx))));
    let engine_held_during_read = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let load_state = Arc::clone(&state);
    let observed_state = Arc::clone(&state);
    let observed_held = Arc::clone(&engine_held_during_read);
    let observed_block = Arc::clone(&block_once);
    let scan_policy = plugins.scan_policy();

    let load_thread = std::thread::spawn(move || {
        crate::block_on_test(load_plugin_with_backend(
            PluginId("aaaa2222".to_string()),
            PluginInstanceId("latent-load".to_string()),
            &NoWindowHost,
            &load_state,
            scan_policy,
            unexpected_rescan,
            move |_backend, _path, _descriptor_id, sample_rate, _mode| {
                let mut wrapper =
                    ClapWrapper::new_engine_owned_command_fixture("Latent Load", Vec::new(), false);
                wrapper.set_engine_owned_command_fixture_sample_rate(sample_rate);
                wrapper.set_engine_owned_command_fixture_latency_samples(384);
                let observed_state = Arc::clone(&observed_state);
                let engine_held = Arc::clone(&observed_held);
                let block_once = Arc::clone(&observed_block);
                wrapper.observe_engine_owned_command_fixture_latency_read(Box::new(move || {
                    if observed_state.engine.try_lock().is_err() {
                        engine_held.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                    if let Some((entered_tx, release_rx)) =
                        block_once.lock().expect("block_once lock is free").take()
                    {
                        let _ = entered_tx.send(());
                        let _ = release_rx.recv_timeout(std::time::Duration::from_secs(5));
                    }
                }));
                Ok(HostedRuntime::from(wrapper))
            },
        ))
    });

    entered_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("load must enter latency_samples()");

    {
        let engine_guard = state
            .engine
            .try_lock()
            .expect("state.engine must remain free while latency_samples() blocks");
        let engine = engine_guard.as_ref().expect("the engine is running");
        assert_eq!(f64::from(engine.sample_rate()), TEST_ENGINE_SAMPLE_RATE);
    }

    let _ = release_tx.send(());
    let reply = load_thread
        .join()
        .expect("load thread must not panic")
        .expect("the latent plugin must load into the running engine");

    assert_eq!(reply.latency_samples, 384);
    assert!(
        !engine_held_during_read.load(std::sync::atomic::Ordering::SeqCst),
        "latency_samples() must never run while state.engine is held"
    );

    let mut published = Vec::new();
    while let Ok(command) = command_rx.pop() {
        if let daw_engine::scheduler::GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames,
            dry_delay,
        } = command
        {
            published.push((effect_id, latency_frames, dry_delay.is_some()));
        }
    }
    assert_eq!(
        published.len(),
        1,
        "the load must publish the plugin's declared latency once"
    );
    assert_eq!(published[0].1, 384);
    assert!(
        published[0].2,
        "the published latency must carry a dry delay"
    );
}
