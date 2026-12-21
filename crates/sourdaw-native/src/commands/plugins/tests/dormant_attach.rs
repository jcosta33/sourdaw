use super::super::*;
use super::support::runtime::*;
use super::support::scan::*;
use super::support::ui::*;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::scheduler::HOSTED_PLUGIN_RESERVE;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;

/// A plugin that never activated is refused with no engine running too,
/// rather than parked for an attach that can only ever refuse it.
///
/// Nothing re-activates a parked runtime: the flag is written when the
/// wrapper is built and by the engine-owned latency restart, which a parked
/// instance never reaches. Parked, it would be picked up by every batch for
/// the rest of the session — a lifecycle lease, both plugin maps and the
/// engine lock, taken under the graph registry, on every apply — and refused
/// each time. The caller is told at the load instead, where it can show the
/// failure to the musician.
#[test]
fn a_load_with_no_engine_refuses_a_plugin_that_never_activated_rather_than_parking_it() {
    let plugins =
        LoadFixtureRoot::create("a-load-with-no-engine-refuses-a-plugin-that-never-activated-");
    let state = Arc::new(AppState::default());
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let lease_held_at_teardown = Arc::new(std::sync::atomic::AtomicBool::new(false));
    take_teardown_events();

    let error = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("never-activated-dormant".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        {
            let lease_held = Arc::clone(&lease_held_at_teardown);
            move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
                let mut wrapper = ClapWrapper::new_engine_owned_command_fixture(
                    "Never Activated",
                    Vec::new(),
                    false,
                );
                wrapper.deactivate_engine_owned_command_fixture();
                wrapper.observe_engine_owned_command_fixture_teardown(Box::new(move || {
                    note_teardown_event(TeardownEvent::RuntimeTornDown);
                    lease_held.store(
                        try_lock_plugin_lifecycle("never-activated-dormant").is_none(),
                        std::sync::atomic::Ordering::SeqCst,
                    );
                }));
                Ok(HostedRuntime::from(wrapper))
            }
        },
    ))
    .expect_err("a plugin that never activated must not load, engine or no engine")
    .to_string();

    assert!(
        state
            .engine
            .lock()
            .expect("the engine slot is readable")
            .is_none(),
        "the refusal under test is the one a load takes with no engine running"
    );
    assert!(
        error.contains("failed to activate"),
        "the caller is told what the plugin did, got: {error}"
    );
    assert!(
        !state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .contains_key("never-activated-dormant"),
        "and nothing is parked: an attach could only refuse it, once per batch, forever"
    );
    let events = take_teardown_events();
    assert!(
        events.contains(&TeardownEvent::RuntimeTornDown),
        "the refused runtime must actually have been torn down, not leaked"
    );
    assert_eq!(
        event_before_teardown(&events),
        Some(TeardownEvent::RuntimeGateReleased),
        "and it must go down with the runtime gate already released: that \
             gate is fair, so a quit's write request queued behind this teardown \
             parks every later load and unload, and fails every batch's attach \
             outright. Got: {events:?}"
    );
    assert!(
        lease_held_at_teardown.load(std::sync::atomic::Ordering::SeqCst),
        "and with the instance's own lease still held: a refusal reaches the \
             musician as a load error they retry on the same device, and a retry \
             that took this lease would call the plugin's entry point on the \
             bundle this teardown is still running deinit_entry and dlclose on"
    );
}

/// A load's own sweep may only ever reach a runtime the runtime gate has
/// already let go of — not one it is still torn down while holding.
///
/// Fixture A is loaded, then unloaded: its runtime lands in
/// `retired_engine_plugins`, still held by the `AddHostedPlugin`
/// command this command-capture engine never drained, exactly as a real
/// scheduler holds it between a queued removal and the audio thread
/// dropping the slot. Draining the ring is this test's stand-in for that
/// drop, and it is what makes A reclaimable. Fixture B's load is the next
/// moment the process asks for that memory: its own success sweeps the
/// retirement vec, and A's teardown must land only after that load's own
/// runtime gate guard is gone.
#[test]
fn a_load_sweeps_retired_runtimes_only_after_releasing_the_runtime_gate() {
    let plugins =
        LoadFixtureRoot::create("a-load-sweeps-retired-runtimes-only-after-releasing-the-runt");
    let state = Arc::new(AppState::default());
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    take_teardown_events();

    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("fixture-a".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            let mut wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Fixture A", Vec::new(), false);
            wrapper.observe_engine_owned_command_fixture_teardown(Box::new(|| {
                note_teardown_event(TeardownEvent::RuntimeTornDown);
            }));
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("fixture A loads");

    let unload_response = crate::block_on_test(unload_plugin(
        Some(PluginInstanceId("fixture-a".to_string())),
        &NoWindowHost,
        &state,
    ))
    .expect("the unload call itself does not fail");
    assert_eq!(
        unload_response.errors,
        Vec::<String>::new(),
        "fixture A must unload cleanly, or the reclaim below proves nothing"
    );

    // The scheduler's own acknowledgment: draining the ring drops the
    // `AddHostedPlugin` slot that load pushed, which is the only
    // other owner of A's runtime once the maps have forgotten it.
    while command_rx.pop().is_ok() {}

    take_teardown_events();

    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("fixture-b".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            let wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Fixture B", Vec::new(), false);
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("fixture B loads");

    assert_eq!(
        take_teardown_events(),
        vec![
            TeardownEvent::RuntimeGateReleased,
            TeardownEvent::RuntimeTornDown
        ],
        "B's load must release its own runtime gate guard before sweeping \
             A's retired runtime down"
    );
}

/// A keyed unload's own sweep is subject to the identical rule: it may
/// reach a retired runtime only once the gate guard *this* unload took is
/// gone, never while `unload_plugin_runtime` is still running under it.
///
/// Fixture A is loaded and unloaded first, but the ring that holds its
/// last reference is deliberately left undrained until after fixture C
/// also loads — so C's own load sweeps an empty retirement vec, and A
/// only becomes reclaimable afterward. That isolates the sweep under
/// test to C's *unload*: it is the one call whose sweep can still reach
/// A, and its own runtime gate guard is what must be gone first.
#[test]
fn a_keyed_unload_sweeps_retired_runtimes_only_after_releasing_the_runtime_gate() {
    let plugins =
        LoadFixtureRoot::create("a-keyed-unload-sweeps-retired-runtimes-only-after-releasing-");
    let state = Arc::new(AppState::default());
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    take_teardown_events();

    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("fixture-a".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            let mut wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Fixture A", Vec::new(), false);
            wrapper.observe_engine_owned_command_fixture_teardown(Box::new(|| {
                note_teardown_event(TeardownEvent::RuntimeTornDown);
            }));
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("fixture A loads");

    crate::block_on_test(unload_plugin(
        Some(PluginInstanceId("fixture-a".to_string())),
        &NoWindowHost,
        &state,
    ))
    .expect("fixture A unloads");

    // A is still held by the queued `AddHostedPlugin` its own load
    // pushed, so it is not reclaimable yet: C's load, next, sweeps a
    // retirement vec it cannot free anything from.
    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("fixture-c".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            let wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Fixture C", Vec::new(), false);
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("fixture C loads");

    // The scheduler's own acknowledgment, now that both A's removal and
    // C's addition are queued: draining drops both commands' slots, and
    // A becomes reclaimable only at this point.
    while command_rx.pop().is_ok() {}

    take_teardown_events();

    let unload_response = crate::block_on_test(unload_plugin(
        Some(PluginInstanceId("fixture-c".to_string())),
        &NoWindowHost,
        &state,
    ))
    .expect("the unload call itself does not fail");
    assert_eq!(
        unload_response.errors,
        Vec::<String>::new(),
        "fixture C must unload cleanly"
    );

    assert_eq!(
        take_teardown_events(),
        vec![
            TeardownEvent::RuntimeGateReleased,
            TeardownEvent::RuntimeTornDown
        ],
        "C's own unload must release its runtime gate guard before its \
             sweep reaches A's now-reclaimable runtime"
    );
}

/// The quit cascade's sweep answers to the same rule on the gate's write
/// side: `unload_all_plugin_runtimes` holds one write guard across every
/// instance it tears down, and the single sweep that follows may reach a
/// retired runtime only once that guard is gone.
///
/// Staged as the keyed case is. Fixture A is loaded and unloaded while the
/// ring still holds its last reference, so fixture D's load sweeps a
/// retirement vec it can free nothing from; draining the ring afterward is
/// what makes A reclaimable, and the cascade is then the one remaining call
/// whose sweep can reach it.
#[test]
fn the_quit_cascade_sweeps_retired_runtimes_only_after_releasing_the_runtime_gate() {
    let plugins =
        LoadFixtureRoot::create("the-quit-cascade-sweeps-retired-runtimes-only-after-releasin");
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    take_teardown_events();

    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("fixture-a".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            let mut wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Fixture A", Vec::new(), false);
            wrapper.observe_engine_owned_command_fixture_teardown(Box::new(|| {
                note_teardown_event(TeardownEvent::RuntimeTornDown);
            }));
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("fixture A loads");

    crate::block_on_test(unload_plugin(
        Some(PluginInstanceId("fixture-a".to_string())),
        &NoWindowHost,
        &state,
    ))
    .expect("fixture A unloads");

    // A is still held by the queued `AddHostedPlugin` its own load
    // pushed, so it is not reclaimable yet: D's load, next, sweeps a
    // retirement vec it cannot free anything from.
    crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("fixture-d".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        move |_backend, _path, _descriptor_id, _sample_rate, _mode| {
            let wrapper =
                ClapWrapper::new_engine_owned_command_fixture("Fixture D", Vec::new(), false);
            Ok(HostedRuntime::from(wrapper))
        },
    ))
    .expect("fixture D loads");

    // The scheduler's own acknowledgment, now that both A's removal and
    // D's addition are queued: draining drops both commands' slots, and
    // A becomes reclaimable only at this point.
    while command_rx.pop().is_ok() {}

    take_teardown_events();

    let cascade_response = crate::block_on_test(unload_plugin(None, &NoWindowHost, &state))
        .expect("the cascade call itself does not fail");
    assert_eq!(
        cascade_response.errors,
        Vec::<String>::new(),
        "fixture D must unload cleanly"
    );

    assert_eq!(
        take_teardown_events(),
        vec![
            TeardownEvent::RuntimeGateReleased,
            TeardownEvent::RuntimeTornDown
        ],
        "the cascade must release its runtime gate write guard before its \
             sweep reaches A's now-reclaimable runtime"
    );
}

/// The reservation counts instances the engine took, not instances tried.
///
/// A refusal pushes no command and spends no reserved slot, so an instance
/// the engine turns down must not cost the one behind it its place. The two
/// are told apart by attaching in id order with a refusing instance first:
/// a limit that counted attempts would stop on the refusal and leave the
/// engine holding nothing, on a batch that reserved room for one.
#[test]
fn a_refused_instance_does_not_spend_the_slot_reserved_for_another() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    // Sorts first, and never activated, so the attach reaches it first and
    // refuses it.
    let mut refusing =
        ClapWrapper::new_engine_owned_command_fixture("Unactivated Fixture", Vec::new(), false);
    refusing.deactivate_engine_owned_command_fixture();
    let mut plugins = state
        .plugins
        .lock()
        .expect("plugins lock should be available");
    plugins.insert(
        "a-refuses-to-attach".to_string(),
        crate::state::PluginInstanceData::dormant_fixture(HostedRuntime::from(refusing)),
    );
    let attaching =
        ClapWrapper::new_engine_owned_command_fixture("Dormant Fixture", Vec::new(), false);
    plugins.insert(
        "b-attaches".to_string(),
        crate::state::PluginInstanceData::dormant_fixture(HostedRuntime::from(attaching)),
    );
    drop(plugins);

    let attached = attach_dormant_plugins(&state, 1)
        .expect("a refused instance is that instance's problem, not the attach's");

    let taken: Vec<&str> = attached
        .iter()
        .map(|plugin| plugin.instance_id.as_str())
        .collect();
    assert_eq!(
        taken,
        ["b-attaches"],
        "the refusal ahead of it must not have spent the reserved slot"
    );
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .contains_key("a-refuses-to-attach"),
        "and the refused instance stays parked for a later batch to retry"
    );
    assert!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .contains_key("b-attaches"),
        "the engine holds the instance the attach reported"
    );
}

/// Wiring: the ceiling the predicate states is the one the load path
/// itself enforces, before the plugin library is even constructed. A
/// session at the ceiling loading a resolvable registry entry must get
/// the ceiling message — with the call unwired, this same load proceeds
/// to the library and fails as "Failed to load CLAP plugin at ...", so
/// the exact message pins the call site.
#[test]
fn load_plugin_refuses_at_the_hosted_session_ceiling_before_loading_the_library() {
    let plugins =
        LoadFixtureRoot::create("load-plugin-refuses-at-the-hosted-session-ceiling-before-loa");
    let state = AppState::default();
    for index in 0..HOSTED_PLUGIN_RESERVE {
        insert_engine_owned_fixture(&state, &format!("instance-{index}"), Vec::new());
    }
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let error = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("over-ceiling-instance".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        create_hosted_runtime,
    ))
    .expect_err("a load at the hosted session ceiling must refuse")
    .to_string();

    assert_eq!(
        error,
        format!("the session hosts its maximum of {HOSTED_PLUGIN_RESERVE} native plugin instances"),
        "the refusal must be the ceiling's own message, not a later failure"
    );
}

/// A load names its instance by a bounded id: native refuses an empty or
/// over-long one by name before it resolves, constructs or records anything,
/// so no dormant instance can later be reported under an id the renderer
/// drops. The 256 boundary itself is pinned on the shared check.
#[test]
fn load_plugin_refuses_a_malformed_instance_id_before_creating_anything() {
    let plugins = LoadFixtureRoot::create("load-plugin-refuses-a-malformed-instance-id");
    let state = AppState::default();
    plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    for (instance_id, expected) in [
        (String::new(), "plugin instance id is empty".to_string()),
        (
            "x".repeat(257),
            "plugin instance id is longer than 256 characters".to_string(),
        ),
    ] {
        let error = crate::block_on_test(load_plugin_with_backend(
            PluginId("aaaa1111".to_string()),
            PluginInstanceId(instance_id.clone()),
            &NoWindowHost,
            &state,
            plugins.scan_policy(),
            unexpected_rescan,
            |_, _, _, _, _| panic!("a malformed instance id must refuse before construction"),
        ))
        .expect_err("a malformed instance id must refuse the load")
        .to_string();

        assert_eq!(error, expected);
        assert!(
            state.plugins.lock().expect("plugins lock").is_empty(),
            "a refused load leaves no dormant instance"
        );
        assert!(
            state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock")
                .is_empty(),
            "a refused load leaves no engine instance"
        );
    }
}
