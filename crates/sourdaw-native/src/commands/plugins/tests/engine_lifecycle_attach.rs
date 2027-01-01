use super::super::*;
use super::support::runtime::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::NoWindowHost;
use crate::state::locked_or_poisoned;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_core::PluginInstanceId;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;
use std::sync::Mutex;

const TEST_ENGINE_SAMPLE_RATE: f64 = 48_000.0;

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

/// Attaching a dormant plugin whose latency getter blocks must leave the
/// engine lock free while the getter runs, yet still publish the declared
/// latency and dry delay once the getter returns.
#[test]
fn an_attach_reads_plugin_latency_before_taking_the_engine_lock() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let block_once = Arc::new(Mutex::new(Some((entered_tx, release_rx))));
    let engine_held_during_read = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Latent Attach", Vec::new(), false);
    wrapper.set_engine_owned_command_fixture_latency_samples(512);
    {
        let observed_state = Arc::clone(&state);
        let engine_held = Arc::clone(&engine_held_during_read);
        let block_once = Arc::clone(&block_once);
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
    }

    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            "latent-attach".to_string(),
            PluginInstanceData {
                plugin: Arc::new(SharedHostedPlugin::new(HostedRuntime::from(wrapper))),
                name: "Latent Attach".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                load_resolution: VettedRegistryEntry::fixture(),
            },
        );

    let attach_state = Arc::clone(&state);
    let attach_thread = std::thread::spawn(move || attach_dormant_plugins(&attach_state, 1));

    entered_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("attach must enter latency_samples()");

    {
        let engine_guard = state
            .engine
            .try_lock()
            .expect("state.engine must remain free while latency_samples() blocks");
        let engine = engine_guard.as_ref().expect("the engine is running");
        assert_eq!(f64::from(engine.sample_rate()), TEST_ENGINE_SAMPLE_RATE);
    }

    let _ = release_tx.send(());
    let attached = attach_thread
        .join()
        .expect("attach thread must not panic")
        .expect("the dormant instance must reach the engine");

    let taken: Vec<&str> = attached
        .iter()
        .map(|plugin| plugin.instance_id.as_str())
        .collect();
    assert_eq!(taken, ["latent-attach"]);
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
        "the attach must publish the plugin's declared latency once"
    );
    assert_eq!(published[0].1, 512);
    assert!(
        published[0].2,
        "the published latency must carry a dry delay"
    );
}

/// A chunk attach releases every instance's lifecycle lease before
/// installing host-request wakes, so an unload of another instance in the
/// same chunk does not wait behind an earlier instance's wake install.
#[test]
fn an_attach_chunk_releases_all_leases_before_installing_host_request_wakes() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let (a_in_wake_tx, a_in_wake_rx) = std::sync::mpsc::channel();
    let (release_a_tx, release_a_rx) = std::sync::mpsc::channel();
    let release_a_rx = Arc::new(Mutex::new(release_a_rx));
    let b_installs = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let c_installs = Arc::new(std::sync::atomic::AtomicUsize::new(0));

    let mut wrapper_a = ClapWrapper::new_engine_owned_command_fixture("Chunk A", Vec::new(), false);
    {
        let a_in_wake_tx = a_in_wake_tx.clone();
        let release_a_rx = Arc::clone(&release_a_rx);
        wrapper_a.observe_engine_owned_command_fixture_notifier_install(Box::new(move || {
            let _ = a_in_wake_tx.send(());
            let _ = release_a_rx
                .lock()
                .expect("release_a_rx lock should not poison")
                .recv();
        }));
    }

    let mut wrapper_b = ClapWrapper::new_engine_owned_command_fixture("Chunk B", Vec::new(), false);
    {
        let b_installs = Arc::clone(&b_installs);
        wrapper_b.observe_engine_owned_command_fixture_notifier_install(Box::new(move || {
            b_installs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }));
    }

    let mut wrapper_c = ClapWrapper::new_engine_owned_command_fixture("Chunk C", Vec::new(), false);
    {
        let c_installs = Arc::clone(&c_installs);
        wrapper_c.observe_engine_owned_command_fixture_notifier_install(Box::new(move || {
            c_installs.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }));
    }

    {
        let mut plugins = state
            .plugins
            .lock()
            .expect("plugins lock should be available");
        for (instance_id, name, wrapper) in [
            ("chunk-a", "Chunk A", wrapper_a),
            ("chunk-b", "Chunk B", wrapper_b),
            ("chunk-c", "Chunk C", wrapper_c),
        ] {
            plugins.insert(
                instance_id.to_string(),
                PluginInstanceData {
                    plugin: Arc::new(SharedHostedPlugin::new(HostedRuntime::from(wrapper))),
                    name: name.to_string(),
                    parameters: Vec::new(),
                    has_gui: false,
                    chain_kind: DeviceKind::Effect,
                    load_resolution: VettedRegistryEntry::fixture(),
                },
            );
        }
    }

    let attach_state = Arc::clone(&state);
    let attach_thread = std::thread::spawn(move || attach_dormant_plugins(&attach_state, 3));

    a_in_wake_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("chunk-a should enter install_host_request_wake");

    let (unload_c_tx, unload_c_rx) = std::sync::mpsc::channel();
    let unload_state = Arc::clone(&state);
    let unload_thread = std::thread::spawn(move || {
        let reply = crate::block_on_test(unload_plugin(
            Some(PluginInstanceId("chunk-c".to_string())),
            &NoWindowHost,
            &unload_state,
        ));
        let _ = unload_c_tx.send(reply);
    });

    let unload_c = match unload_c_rx.recv_timeout(std::time::Duration::from_secs(2)) {
        Ok(reply) => reply,
        Err(error) => {
            let _ = release_a_tx.send(());
            let _ = unload_thread.join();
            let _ = attach_thread.join();
            panic!("chunk-c unload must not block while chunk-a installs its wake: {error}");
        }
    };

    let _ = release_a_tx.send(());
    unload_thread.join().expect("unload thread should finish");
    let attached = attach_thread
        .join()
        .expect("attach thread should finish")
        .expect("the dormant chunk must attach");

    let reply = unload_c.expect("chunk-c unload should succeed");
    assert_eq!(reply.unloaded_instance_ids, ["chunk-c"]);
    assert!(
        reply.errors.is_empty(),
        "chunk-c unload should report no errors: {:?}",
        reply.errors
    );

    let taken: Vec<&str> = attached
        .iter()
        .map(|plugin| plugin.instance_id.as_str())
        .collect();
    assert_eq!(taken, ["chunk-a", "chunk-b", "chunk-c"]);
    assert_eq!(
        b_installs.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "chunk-b should still have its host-request wake installed"
    );
    assert_eq!(
        c_installs.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "chunk-c was unloaded before its wake install ran"
    );

    {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available");
        assert!(engine_plugins.contains_key("chunk-a"));
        assert!(engine_plugins.contains_key("chunk-b"));
        assert!(!engine_plugins.contains_key("chunk-c"));
    }
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .is_empty(),
        "no instance should remain parked in state.plugins"
    );

    // Drain the capture ring so unread `add_hosted_plugin` commands stop
    // holding their `Arc<SharedHostedPlugin>` clones before the sweep.
    while command_rx.pop().is_ok() {}
    state.sweep_retired_engine_plugins(&NoWindowHost);
    assert_eq!(
        state.unreclaimed_retirement_count(),
        0,
        "settle must release its runtime clone so chunk-c is reclaimed"
    );
}
