use super::super::*;
use super::support::runtime::*;
use super::support::scan::*;
use super::support::ui::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::NoWindowHost;
use crate::state::locked_or_poisoned;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::scheduler::HOSTED_PLUGIN_RESERVE;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::scanner::ScannedPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;
use std::sync::Mutex;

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

/// The dormant-attach path is a second route onto the engine record the
/// load path above already covers: an instance parked in `state.plugins`
/// before an engine existed carries its own scanned `chain_kind`, and
/// the dormant attach must carry that through to the engine
/// record exactly as `register_runtime_with_engine` does for a fresh
/// load, or a project reopened before the engine started would silence
/// every instrument it holds the moment it attaches.
#[test]
fn a_dormant_instrument_attaches_as_a_generator() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Dormant Synth", Vec::new(), false);
    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            "dormant-instrument".to_string(),
            PluginInstanceData {
                plugin: Arc::new(SharedHostedPlugin::new(HostedRuntime::from(wrapper))),
                name: "Dormant Synth".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Generator,
                load_resolution: VettedRegistryEntry::fixture(),
            },
        );

    attach_dormant_plugins(&state, 1).expect("the dormant instance must reach the engine");

    assert_eq!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .get("dormant-instrument")
            .expect("the attach must have registered the instance")
            .chain_kind,
        DeviceKind::Generator,
        "a dormant instrument's chain kind must carry through the attach"
    );
}

/// A dormant instance whose teardown records the threads it ran on, parked
/// in `state.plugins`.
fn park_dormant_recording_teardown(
    state: &AppState,
    instance_id: &str,
) -> Arc<Mutex<Vec<std::thread::ThreadId>>> {
    let torn_down_on = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&torn_down_on);
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Parked Dormant", Vec::new(), false);
    wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
        log.lock()
            .expect("teardown log")
            .push(std::thread::current().id());
    }));
    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            instance_id.to_string(),
            PluginInstanceData::dormant_fixture(wrapper.into()),
        );
    torn_down_on
}

/// The attach takes the dormant instance out of the map before it reaches
/// the engine, so a poisoned engine lock must not drop it: that would run
/// the plugin's teardown on the graph-batch thread, and lose an instance the
/// user still has loaded. It stays dormant.
#[test]
fn a_poisoned_engine_lock_leaves_the_dormant_instance_parked_and_alive() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    let torn_down_on = park_dormant_recording_teardown(&state, "dormant-instance");
    poison(&state.engine);

    let attached =
        attach_dormant_plugins(&state, 1).expect("the attach call itself must not error");

    assert!(attached.is_empty());
    assert!(
        locked_or_poisoned(&state.plugins).contains_key("dormant-instance"),
        "the instance must stay dormant in state.plugins"
    );
    let torn_down = torn_down_on.lock().expect("teardown log").clone();
    assert!(
        torn_down.is_empty(),
        "the runtime must not be torn down on the batch thread"
    );
}

/// The refusal branch puts the instance back through the same store, and
/// that store can be poisoned too, by a panic that lands while the attach is
/// between taking the instance out and putting it back. The test poisons
/// the map in that window — after the chunk left it, before the attach
/// hold — and the hold then refuses it (no engine).
#[test]
fn a_poisoned_plugin_store_still_takes_a_refused_instance_back() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let torn_down_on = park_dormant_recording_teardown(&state, "dormant-instance");
    let poisoning = Arc::clone(&state);
    attach_reservation_gap::install(&state, move || {
        assert!(
            !locked_or_poisoned(&poisoning.plugins).contains_key("dormant-instance"),
            "the attach must take the instance out of the map"
        );
        poison(&poisoning.plugins);
    });

    let attached = attach_dormant_plugins(&state, 1)
        .expect("a refused instance is that instance's problem, not the attach's");

    assert!(
        attached.is_empty(),
        "no engine runs, so the attach is refused"
    );
    assert!(state.plugins.is_poisoned(), "the window was reached");
    assert!(
        locked_or_poisoned(&state.plugins).contains_key("dormant-instance"),
        "the refused instance must be parked again even through a poisoned store"
    );
    let torn_down = torn_down_on.lock().expect("teardown log").clone();
    assert!(
        torn_down.is_empty(),
        "the runtime must not be torn down on the attaching thread"
    );
}

/// A dormant runtime activated at a rate other than the running engine's
/// is refused the same way a fresh load is: the attach leaves it parked
/// in `state.plugins`, never registered in `state.engine_plugins`, rather
/// than wrongly wiring a mistuned instance onto the engine's clock.
#[test]
fn a_dormant_runtime_at_another_rate_stays_parked_after_attach() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Mistuned Dormant", Vec::new(), false);
    wrapper.set_engine_owned_command_fixture_sample_rate(44_100.0);
    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            "mistuned-dormant".to_string(),
            PluginInstanceData::dormant_fixture(wrapper.into()),
        );

    let attached =
        attach_dormant_plugins(&state, 1).expect("the attach call itself must not error");

    assert!(
        attached.is_empty(),
        "a mismatched runtime is refused rather than attached"
    );
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .contains_key("mistuned-dormant"),
        "a refused dormant instance stays parked in state.plugins"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key("mistuned-dormant"),
        "a refused dormant instance never reaches state.engine_plugins"
    );
}

/// And the attach path does the same, for the same reason.
///
/// It is the worse of the two: `apply_graph_commands` holds the graph
/// registry across this call as well, so an install under the engine lock
/// here parks the next batch behind a plugin's editor twice over.
#[test]
fn an_attach_installs_the_host_request_wake_with_the_engine_lock_free() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let installs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let engine_free_at_install = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Wake Attached", Vec::new(), false);
    {
        let observed_state = Arc::clone(&state);
        let installs = Arc::clone(&installs);
        let engine_free = Arc::clone(&engine_free_at_install);
        wrapper.observe_engine_owned_command_fixture_notifier_install(Box::new(move || {
            installs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            engine_free.store(
                observed_state.engine.try_lock().is_ok(),
                std::sync::atomic::Ordering::SeqCst,
            );
        }));
    }

    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            "wake-attached".to_string(),
            PluginInstanceData {
                plugin: Arc::new(SharedHostedPlugin::new(HostedRuntime::from(wrapper))),
                name: "Wake Attached".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                load_resolution: VettedRegistryEntry::fixture(),
            },
        );

    let attached =
        attach_dormant_plugins(&state, 1).expect("the dormant instance must reach the engine");

    let taken: Vec<&str> = attached
        .iter()
        .map(|plugin| plugin.instance_id.as_str())
        .collect();
    assert_eq!(
        taken,
        ["wake-attached"],
        "the attach must have taken the dormant instance"
    );
    assert_eq!(
        installs.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "an instance the engine took must carry its own host requests"
    );
    assert!(
        engine_free_at_install.load(std::sync::atomic::Ordering::SeqCst),
        "the wake must be installed with the engine lock free: the wait is \
             the plugin's, and everything behind that lock would wait with it"
    );
}

/// The attach takes at most the number of instances its caller reserved
/// ring slots for, and leaves the rest parked.
///
/// The caller counts the dormant instances before it sends its batch, and
/// the batch fills the ring it sizes. An instance parked between that count
/// and this call has no slot behind the batch, so taking it would push onto
/// a full ring and re-park it anyway — a wasted registration and a wasted
/// engine id. Left alone, it is counted by the next batch: the roll that
/// follows a topology within one start sequence.
#[test]
fn the_attach_takes_no_more_instances_than_its_caller_reserved_room_for() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    for instance_id in ["counted-instance", "parked-after-the-count"] {
        let wrapper =
            ClapWrapper::new_engine_owned_command_fixture("Dormant Fixture", Vec::new(), false);
        state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .insert(
                instance_id.to_string(),
                crate::state::PluginInstanceData::dormant_fixture(HostedRuntime::from(wrapper)),
            );
    }

    let attached =
        attach_dormant_plugins(&state, 1).expect("the reserved instance must reach the engine");

    assert_eq!(
        attached.len(),
        1,
        "one slot was reserved, so one instance may be taken: {:?}",
        attached
            .iter()
            .map(|plugin| plugin.instance_id.as_str())
            .collect::<Vec<_>>()
    );
    let taken = attached[0].instance_id.clone();
    let left = state
        .plugins
        .lock()
        .expect("plugins lock should be available");
    assert_eq!(
        left.len(),
        1,
        "the instance beyond the reservation stays parked for the next batch"
    );
    assert!(
        !left.contains_key(&taken),
        "and the one still parked is not the one that was taken"
    );
    let engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    assert!(
        engine_plugins.contains_key(&taken),
        "the engine holds exactly the instance the attach reported"
    );
    assert_eq!(
        engine_plugins.len(),
        1,
        "and nothing else was handed over on the way"
    );
}
