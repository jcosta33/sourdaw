use super::super::*;
use super::support::calls::*;
use super::support::params::*;
use super::support::runtime::*;
use crate::host::native_bridge::{HostedPluginSlot, SharedHostedPlugin};
use crate::host::plugin_host_requests::registered_ui_thread_guard;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::ui_thread::{call_on_ui_thread, UiThread};
use crate::state::AppState;
use crate::state::EnginePluginInstanceData;
use crate::state::PluginInstanceData;
use daw_core::PluginInstanceId;
use daw_engine::plugin_slot::NativePlugin;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::{AudioPlugin, ClapWrapper};
use sourdaw_harness_fx::{GAIN_DEFAULT, GAIN_PARAM_ID};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use std::time::Instant;

/// Only a busy gate answers no text. A refusal the gate's wait cannot cure,
/// here a retired instance, must still reach the caller by name.
#[test]
fn format_plugin_parameter_value_reports_a_refusal_that_is_not_a_busy_gate() {
    let state = AppState::default();
    insert_dormant_call_counting_fixture(&state, "dormant-text-retired");
    dormant_plugin_runtime(&state, "dormant-text-retired")
        .expect("the plugins lock should be available")
        .expect("the dormant fixture should exist")
        .retire();

    let error = crate::block_on_test(format_plugin_parameter_value(
        PluginInstanceId("dormant-text-retired".to_string()),
        7,
        0.5,
        &state,
    ))
    .expect_err("a retired instance has no text to give and must say so");

    assert!(
        error.contains("has been retired"),
        "the refusal names the retired instance: {error}"
    );
}

#[test]
fn format_plugin_parameter_value_refuses_an_unknown_instance() {
    let state = AppState::default();

    let error = crate::block_on_test(format_plugin_parameter_value(
        PluginInstanceId("no-such-instance".to_string()),
        7,
        0.5,
        &state,
    ))
    .expect_err("an unknown instance has no text to give");

    assert!(
        error.contains("no-such-instance"),
        "the refusal names the instance: {error}"
    );
}

/// A text read is issued per inspector row, so behind a held gate it must
/// answer no text at once rather than park a runtime worker for the wait.
#[test]
fn format_plugin_parameter_value_answers_no_text_while_the_gate_is_held() {
    let state = Arc::new(AppState::default());
    insert_engine_owned_fixture(&state, "instance-text-busy", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-text-busy");
    let _held_gate = runtime
        .control_visit()
        .expect("an idle fixture admits a control visit");

    let reading = Arc::clone(&state);
    let answered = answer_within(move || {
        crate::block_on_test(format_plugin_parameter_value(
            PluginInstanceId("instance-text-busy".to_string()),
            7,
            0.5,
            &reading,
        ))
    });

    assert_eq!(
        answered,
        Some(Ok(None)),
        "a busy gate answers no text without waiting for it"
    );
}

/// A dormant instance is read per inspector row too, so behind a held gate
/// it answers no text at once rather than wait out the gate's deadline.
#[test]
fn format_plugin_parameter_value_answers_no_text_while_a_dormant_gate_is_held() {
    let state = Arc::new(AppState::default());
    let wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Dormant Text Busy", Vec::new(), false);
    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            "dormant-text-busy".to_string(),
            PluginInstanceData::dormant_fixture(wrapper.into()),
        );
    let runtime = Arc::clone(
        &state
            .plugins
            .lock()
            .expect("plugins lock should be available")
            .get("dormant-text-busy")
            .expect("the dormant fixture is loaded")
            .plugin,
    );
    let _held_gate = runtime
        .control_visit()
        .expect("an idle fixture admits a control visit");

    let reading = Arc::clone(&state);
    let answered = answer_within(move || {
        crate::block_on_test(format_plugin_parameter_value(
            PluginInstanceId("dormant-text-busy".to_string()),
            7,
            0.5,
            &reading,
        ))
    });

    assert_eq!(
        answered,
        Some(Ok(None)),
        "a busy dormant gate answers no text without waiting for it"
    );
}

#[test]
fn set_plugin_parameter_refuses_a_non_finite_value_by_name() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-write-nan", Vec::new());
    let dormant_calls = insert_dormant_call_counting_fixture(&state, "dormant-write-nan");

    for value in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let dormant_error = crate::block_on_test(set_plugin_parameter(
            PluginInstanceId("dormant-write-nan".to_string()),
            7,
            value,
            &state,
        ))
        .expect_err("a non-finite value is not a parameter value");
        assert!(
            dormant_error.contains("A plugin parameter cannot take a non-finite value"),
            "the dormant refusal names a non-finite write: {dormant_error}"
        );

        let error = crate::block_on_test(set_plugin_parameter(
            PluginInstanceId("instance-write-nan".to_string()),
            7,
            value,
            &state,
        ))
        .expect_err("a non-finite value is not a parameter value");

        assert!(
            error.contains("A plugin parameter cannot take a non-finite value"),
            "the refusal names a non-finite write: {error}"
        );
    }
    let runtime = engine_fixture_runtime(&state, "instance-write-nan");
    assert!(
        !runtime.has_pending_parameter_writes(),
        "a refused value is never queued for the audio thread"
    );
    assert_eq!(
        dormant_calls.load(std::sync::atomic::Ordering::SeqCst),
        0,
        "a refused value never reaches the plugin"
    );
}

/// The plugin's own vendor calls on a dormant fixture, counted from after
/// the fixture's construction.
fn insert_dormant_call_counting_fixture(
    state: &AppState,
    instance_id: &str,
) -> Arc<std::sync::atomic::AtomicUsize> {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&calls);
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Counting Dormant", Vec::new(), false);
    wrapper.observe_engine_owned_command_fixture_vendor_calls(Box::new(move || {
        counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }));
    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            instance_id.to_string(),
            PluginInstanceData::dormant_fixture(wrapper.into()),
        );
    calls.store(0, std::sync::atomic::Ordering::SeqCst);
    calls
}

/// The other side of the refusal: every finite number a plugin can be given
/// still goes through, including the ones a careless finiteness check could
/// swallow (negative zero, a subnormal, a very large finite value).
#[test]
fn set_plugin_parameter_still_accepts_every_finite_value() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-write-finite", Vec::new());
    let dormant_calls = insert_dormant_call_counting_fixture(&state, "dormant-write-finite");
    let values = [0.0, 1.0, 0.5, -0.0, f64::MIN_POSITIVE / 2.0, 1e300, -1e300];

    for (written, value) in values.into_iter().enumerate() {
        crate::block_on_test(set_plugin_parameter(
            PluginInstanceId("dormant-write-finite".to_string()),
            7,
            value,
            &state,
        ))
        .unwrap_or_else(|error| panic!("{value:e} reaches a dormant plugin: {error}"));
        assert_eq!(
            dormant_calls.load(std::sync::atomic::Ordering::SeqCst),
            written + 1,
            "{value:e} is passed to the dormant plugin"
        );

        crate::block_on_test(set_plugin_parameter(
            PluginInstanceId("instance-write-finite".to_string()),
            7,
            value,
            &state,
        ))
        .unwrap_or_else(|error| panic!("{value:e} is queued for the engine plugin: {error}"));
        let parameters = crate::block_on_test(get_plugin_parameters(
            PluginInstanceId("instance-write-finite".to_string()),
            &state,
        ))
        .expect("parameters should resolve");
        assert_eq!(
            parameters
                .first()
                .map(|parameter| parameter.value.to_bits()),
            Some(value.to_bits()),
            "{value:e} is the exact value queued for the engine plugin"
        );
    }
}

/// The other half: a host write that the audio thread has not applied yet is
/// newer than anything the plugin can report, so polling must not roll it
/// back to the value it is about to replace.
#[test]
fn get_plugin_parameters_keeps_a_write_the_audio_thread_has_not_applied() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-pending-write", Vec::new());

    crate::block_on_test(set_plugin_parameter(
        PluginInstanceId("instance-pending-write".to_string()),
        7,
        0.75,
        &state,
    ))
    .expect("the parameter write should be accepted");

    let parameters = crate::block_on_test(get_plugin_parameters(
        PluginInstanceId("instance-pending-write".to_string()),
        &state,
    ))
    .expect("parameters should resolve");

    assert_eq!(
        parameters.iter().map(|p| p.value).collect::<Vec<_>>(),
        vec![0.75],
        "a queued write must not be reported as the value it is replacing"
    );
}

/// Take `engine_plugins` while a command is parked on its runtime's control
/// gate, or name the phase and fail: these commands release the map before
/// their control wait, so a lock that never frees is exactly the regression
/// the swap tests guard against.
///
/// A polled condition wait on a real contention point — `try_lock` plus
/// `yield_now`, bounded by a deadline — not a wall-clock ordering: the wait
/// ends when the map is actually free, and the deadline only converts a
/// would-be hang into a loud failure.
fn lock_engine_plugins_for_the_swap<'state>(
    state: &'state AppState,
    phase: &str,
) -> std::sync::MutexGuard<'state, HashMap<String, EnginePluginInstanceData>> {
    let deadline = Instant::now() + Duration::from_secs(2);
    loop {
        if let Ok(engine_plugins) = state.engine_plugins.try_lock() {
            return engine_plugins;
        }
        assert!(
            Instant::now() < deadline,
            "{phase} must free engine_plugins while it waits for plugin control"
        );
        std::thread::yield_now();
    }
}

/// Wait until the command thread under test is provably past its runtime
/// resolution: resolving clones the record's `Arc`, so the strong count
/// rising above the pre-spawn `baseline` is that resolve made observable.
///
/// The raised count is stable, not a transient to be missed — the command
/// parks on the control gate this choreography holds, and only leaves the
/// command — dropping its clone — after that gate opens. A command that
/// resolved before a swap therefore holds the runtime the swap replaces,
/// whatever the scheduler does with it in between.
fn wait_for_the_command_resolve(runtime: &Arc<SharedHostedPlugin>, baseline: usize, phase: &str) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Arc::strong_count(runtime) <= baseline {
        assert!(
            Instant::now() < deadline,
            "{phase} must resolve the runtime it addresses before the choreography proceeds"
        );
        std::thread::yield_now();
    }
}

fn parameter_values(parameters: &[PluginParameter]) -> Vec<f64> {
    parameters.iter().map(|parameter| parameter.value).collect()
}

/// `set_plugin_parameter` used to hold the `engine_plugins` map lock across
/// `enqueue_parameter`, which waits on the instance's control gate for up
/// to the gate's deadline — so a plugin holding control parked every other
/// reader of that map with it. The map must be free while the control write is in
/// flight.
///
/// And once it is free, an unload+reload can land in that window: the value
/// went to the runtime that is gone, so it must not be written onto the
/// record that replaced it.
///
/// The interleaving is constructed with gates, not sleeps: the control
/// holder parks the write on the runtime's real control gate, the reload
/// replaces the record while that gate is still held, and the gate is
/// handed back only once the replacement is installed — so the write can
/// never complete against the record it resolved.
#[test]
fn set_plugin_parameter_frees_the_map_during_the_write_and_refuses_a_swapped_record() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-swapped-write", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-swapped-write");

    std::thread::scope(|scope| {
        let (control_held, control_gate_taken) = std::sync::mpsc::channel();
        let state_ref = &state;
        let resolve_baseline = Arc::strong_count(&runtime);
        // The holder owns the runtime's control gate — the mutex and the
        // access seam beneath it — for its whole closure, and the closure
        // performs the swap itself. The swap waits for the writer's
        // resolve to become observable: resolving clones the record's
        // `Arc`, so the count rising above its pre-spawn baseline proves
        // the writer holds the OLD runtime — a writer the scheduler
        // parked mid-command can therefore never resolve the replacement
        // and legitimately write to it. The map must be free for the
        // swap — the first half of this contract — and the replacement
        // goes in under one critical section while the gate is still
        // held, so the write-back always meets a swapped record.
        let control_holder = scope.spawn(move || {
            runtime.with_control(Duration::from_secs(5), |_plugin| {
                control_held.send(()).expect("the test is still listening");
                wait_for_the_command_resolve(&runtime, resolve_baseline, "the writer");
                let replacement = reloaded_engine_owned_record(0.25);
                let mut engine_plugins =
                    lock_engine_plugins_for_the_swap(state_ref, "set_plugin_parameter");
                reload_engine_owned_record(
                    &mut engine_plugins,
                    "instance-swapped-write",
                    replacement,
                );
                Ok::<_, String>(())
            })
        });
        control_gate_taken
            .recv_timeout(Duration::from_secs(5))
            .expect("the control holder must take the gate before the write runs");

        let writer = scope.spawn(move || {
            crate::block_on_test(set_plugin_parameter(
                PluginInstanceId("instance-swapped-write".to_string()),
                7,
                0.75,
                state_ref,
            ))
        });

        assert_eq!(writer.join().expect("writer thread"), Ok(()));
        control_holder
            .join()
            .expect("control holder thread")
            .expect("fixture control access should succeed");
    });

    let engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
    let instance = engine_plugins
        .get("instance-swapped-write")
        .expect("the reloaded record should exist");
    assert_eq!(
        parameter_values(&instance.parameters),
        vec![0.25],
        "a write addressed to the unloaded runtime must not land on its replacement"
    );
}

/// The state-restore path had the same defect on a longer timescale: it held
/// the `engine_plugins` map across a 2 s control timeout plus the plugin's
/// own `set_state`, so a slow plugin parked the audio relay for seconds. And
/// once the map is free, an unload+reload can land in that window: the
/// parameters the dead runtime reported are not the replacement's.
///
/// The interleaving is constructed with gates, not sleeps: the control
/// holder parks the restore on the runtime's real control gate, the reload
/// replaces the record while that gate is still held, and the gate is
/// handed back only once the replacement is installed — so the restore can
/// never complete against the record it resolved.
#[test]
fn write_plugin_state_chunk_frees_the_map_during_the_restore_and_refuses_a_swapped_record() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-swapped-restore", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-swapped-restore");
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![plugin_parameter(7, 0.9)])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    std::thread::scope(|scope| {
        let (control_held, control_gate_taken) = std::sync::mpsc::channel();
        let state_ref = &state;
        let resolve_baseline = Arc::strong_count(&runtime);
        // The holder owns the runtime's control gate — the mutex and the
        // access seam beneath it — for its whole closure, and the closure
        // performs the swap itself. The swap waits for the writer's
        // resolve to become observable: resolving clones the record's
        // `Arc`, so the count rising above its pre-spawn baseline proves
        // the writer holds the OLD runtime, whatever the scheduler does.
        // The map must be free for the swap — the first half of this
        // contract — and the replacement goes in under one critical
        // section while the gate is still held, so the write-back always
        // meets a swapped record.
        let control_holder = scope.spawn(move || {
            runtime.with_control(Duration::from_secs(5), |_plugin| {
                control_held.send(()).expect("the test is still listening");
                wait_for_the_command_resolve(&runtime, resolve_baseline, "the writer");
                let replacement = reloaded_engine_owned_record(0.25);
                let mut engine_plugins =
                    lock_engine_plugins_for_the_swap(state_ref, "write_plugin_state_chunk");
                reload_engine_owned_record(
                    &mut engine_plugins,
                    "instance-swapped-restore",
                    replacement,
                );
                Ok::<_, String>(())
            })
        });
        control_gate_taken
            .recv_timeout(Duration::from_secs(5))
            .expect("the control holder must take the gate before the restore runs");

        let writer = scope.spawn(move || {
            write_plugin_state_chunk("instance-swapped-restore", &[9, 8, 7], state_ref)
        });

        assert!(matches!(
            writer.join().expect("writer thread"),
            Err(PluginCommandError::HostedRestoreSuperseded)
        ));
        control_holder
            .join()
            .expect("control holder thread")
            .expect("fixture control access should succeed");
    });

    let engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
    assert_eq!(
        parameter_values(
            &engine_plugins
                .get("instance-swapped-restore")
                .expect("the reloaded record should exist")
                .parameters
        ),
        vec![0.25],
        "a restore addressed to the unloaded runtime must not refresh its replacement's cache"
    );
}

/// Same window on the read side: an unload+reload between the poll and the
/// cache write-back makes `get_mut` resolve a NEW record, and the dead
/// plugin's parameters used to be stored onto it and returned as its own.
///
/// The interleaving is constructed with gates, not sleeps: the control
/// holder parks the poll on the runtime's real control gate, the reload
/// replaces the record while that gate is still held, and the gate is
/// handed back only once the replacement is installed — so the poll can
/// never complete against the record it resolved.
#[test]
fn get_plugin_parameters_refuses_to_store_a_dead_runtimes_poll_onto_its_replacement() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-swapped-poll", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-swapped-poll");
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![plugin_parameter(7, 0.9)])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    let polled = std::thread::scope(|scope| {
        let (control_held, control_gate_taken) = std::sync::mpsc::channel();
        let state_ref = &state;
        let resolve_baseline = Arc::strong_count(&runtime);
        // The holder owns the runtime's control gate — the mutex and the
        // access seam beneath it — for its whole closure, and the closure
        // performs the swap itself. The swap waits for the reader's
        // resolve to become observable: resolving clones the record's
        // `Arc`, so the count rising above its pre-spawn baseline proves
        // the reader holds the OLD runtime, whatever the scheduler does.
        // The map must be free for the swap, and the replacement goes in
        // under one critical section while the gate is still held, so the
        // poll always describes the dead runtime and the write-back
        // always meets a swapped record.
        let control_holder = scope.spawn(move || {
            runtime.with_control(Duration::from_secs(5), |_plugin| {
                control_held.send(()).expect("the test is still listening");
                wait_for_the_command_resolve(&runtime, resolve_baseline, "the reader");
                let replacement = reloaded_engine_owned_record(0.25);
                let mut engine_plugins =
                    lock_engine_plugins_for_the_swap(state_ref, "get_plugin_parameters");
                reload_engine_owned_record(
                    &mut engine_plugins,
                    "instance-swapped-poll",
                    replacement,
                );
                Ok::<_, String>(())
            })
        });
        control_gate_taken
            .recv_timeout(Duration::from_secs(5))
            .expect("the control holder must take the gate before the poll runs");

        let reader = scope.spawn(move || {
            crate::block_on_test(get_plugin_parameters(
                PluginInstanceId("instance-swapped-poll".to_string()),
                state_ref,
            ))
        });

        let polled = reader.join().expect("reader thread");
        control_holder
            .join()
            .expect("control holder thread")
            .expect("fixture control access should succeed");
        polled
    })
    .expect("parameters should resolve");

    assert_eq!(
        parameter_values(&polled),
        vec![0.25],
        "the replacement instance must answer with its own values, not the dead runtime's"
    );
    let engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
    assert_eq!(
        parameter_values(
            &engine_plugins
                .get("instance-swapped-poll")
                .expect("the reloaded record should exist")
                .parameters
        ),
        vec![0.25],
        "the replacement instance's cache must be untouched by the dead runtime's poll"
    );
}

/// The other hole in the same window: a parameter write accepted after the
/// poll was determined is newer than the poll, and the cache already holds
/// it. Storing the poll on top reverts it — the exact knob snap-back
/// `poll_parameters` claims to prevent.
///
/// The window is constructed with gates, not sleeps: the map is taken only
/// once the reader's resolve is observable, is held from before the poll
/// may run until the newer write and its cache entry are both in, and the
/// write is enqueued after a control round trip that queues behind the
/// reader's poll — so the write-back meets a cache that is newer than the
/// poll, and no schedule of correct code fails.
#[test]
fn get_plugin_parameters_does_not_revert_a_write_accepted_during_the_poll() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-late-write", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-late-write");
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![plugin_parameter(7, 0.9)])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    let polled = std::thread::scope(|scope| {
        let (control_held, control_gate_taken) = std::sync::mpsc::channel();
        let (let_poll_run, poll_may_run) = std::sync::mpsc::channel();
        let (go_hold_map, hold_map) = std::sync::mpsc::channel();
        let (map_held, map_was_held) = std::sync::mpsc::channel();

        // The holder owns the runtime's control gate for its whole
        // closure and opens it only on this thread's say-so — which is
        // sent once the map below is held — so the reader's write-back
        // can never run before the newer write is in the cache.
        let event_runtime = Arc::clone(&runtime);
        let state_ref = &state;
        let resolve_baseline = Arc::strong_count(&runtime);
        let control_holder = scope.spawn(move || {
            runtime.with_control(Duration::from_secs(5), |_plugin| {
                control_held.send(()).expect("the test is still listening");
                poll_may_run
                    .recv_timeout(Duration::from_secs(5))
                    .expect("the test opens the gate once the map is held");
                Ok::<_, String>(())
            })
        });
        control_gate_taken
            .recv_timeout(Duration::from_secs(5))
            .expect("the control holder must take the gate before the poll runs");

        let reader = scope.spawn(move || {
            crate::block_on_test(get_plugin_parameters(
                PluginInstanceId("instance-late-write".to_string()),
                state_ref,
            ))
        });

        // Holds the map across the reader's poll, then lands the write in
        // that window exactly as `set_plugin_parameter` does: enqueue,
        // then record it in the cache.
        let map_holder = scope.spawn(move || {
            hold_map
                .recv_timeout(Duration::from_secs(5))
                .expect("the test asks for the map once the reader runs");

            // The map is taken only once the reader's resolve is
            // observable: resolving clones the record's `Arc`, so the
            // count rising above the pre-spawn baseline proves the reader
            // is inside the command with this runtime. From there the
            // still-closed gate leaves the poll the only step it can
            // take, so the enqueue below cannot land before the reader
            // has even resolved.
            wait_for_the_command_resolve(&event_runtime, resolve_baseline, "the reader");

            let mut engine_plugins =
                lock_engine_plugins_for_the_swap(state_ref, "get_plugin_parameters");
            map_held.send(()).expect("the test is still listening");

            // The gate above is still closed, so the reader parks on the
            // control mutex and this round trip queues behind it; the
            // reader holds that mutex across its whole poll, so this
            // returning means the reader's snapshot is taken and the
            // enqueued write is the newer one. The one escape is a reader
            // descheduled between its resolve and the mutex: this then
            // runs uncontended and the enqueue precedes the poll, whose
            // own pending check refuses the window for this run — that
            // schedule leaves the write-back guard unexercised but no
            // schedule of correct code fails.
            event_runtime
                .with_control(Duration::from_secs(2), |_plugin| Ok::<_, String>(()))
                .expect("fixture control access should succeed");
            event_runtime
                .enqueue_parameter(7, 0.75)
                .expect("the queued write should be accepted");
            engine_plugins
                .get_mut("instance-late-write")
                .expect("fixture should exist")
                .parameters = vec![plugin_parameter(7, 0.75)];
        });

        go_hold_map
            .send(())
            .expect("the map holder is still waiting");
        map_was_held
            .recv_timeout(Duration::from_secs(5))
            .expect("the map must be held before the poll may run");
        let_poll_run
            .send(())
            .expect("the control holder is still parked in its gate");

        let polled = reader.join().expect("reader thread");
        control_holder
            .join()
            .expect("control holder thread")
            .expect("fixture control access should succeed");
        map_holder.join().expect("map holder thread");
        polled
    })
    .expect("parameters should resolve");

    assert_eq!(
        parameter_values(&polled),
        vec![0.75],
        "a write accepted during the poll must not be reverted by the poll's write-back"
    );
    let engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
    assert_eq!(
        parameter_values(
            &engine_plugins
                .get("instance-late-write")
                .expect("fixture should exist")
                .parameters
        ),
        vec![0.75],
        "the cache must keep the newer write, not the older poll"
    );
}

fn built_harness_cdylib() -> PathBuf {
    let file_name = if cfg!(target_os = "macos") {
        "libsourdaw_harness_fx.dylib"
    } else if cfg!(target_os = "windows") {
        "sourdaw_harness_fx.dll"
    } else {
        "libsourdaw_harness_fx.so"
    };
    let test_binary = std::env::current_exe().expect("the test binary path resolves");
    let deps_dir = test_binary
        .parent()
        .expect("the test binary lives in a deps directory");
    let in_deps = deps_dir.join(file_name);
    if in_deps.exists() {
        return in_deps;
    }
    deps_dir
        .parent()
        .expect("the deps directory lives in a profile directory")
        .join(file_name)
}

struct InstalledClap {
    root: PathBuf,
    path: PathBuf,
}

impl InstalledClap {
    fn create() -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("the clock is after the epoch")
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "sourdaw-parameter-locking-clap-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&root).expect("the fixture directory is created");
        let installed = Self {
            path: root.join("HarnessFx.clap"),
            root,
        };
        std::fs::copy(built_harness_cdylib(), &installed.path)
            .expect("the built CLAP harness is installed");
        installed
    }
}

impl Drop for InstalledClap {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.root).expect("the fixture directory is removed");
    }
}

struct LiveClap {
    state: Arc<AppState>,
    ui: Arc<DedicatedUiWindowHost>,
    _installed: InstalledClap,
}

impl LiveClap {
    fn create(ui: Arc<DedicatedUiWindowHost>) -> Self {
        let installed = InstalledClap::create();
        let path = installed.path.clone();
        let (runtime, parameters) = call_on_ui_thread(ui.as_ref(), move || {
            let wrapper = ClapWrapper::new(
                path.to_str().expect("the test path is UTF-8"),
                sourdaw_harness_fx::CLAP_PLUGIN_ID,
                48_000.0,
            )
            .expect("the real CLAP harness loads");
            let parameters = wrapper.get_parameters();
            (
                Arc::new(SharedHostedPlugin::new(wrapper.into())),
                parameters,
            )
        })
        .expect("construction runs on the registered UI thread");
        let state = Arc::new(AppState::default());
        state.engine_plugins.lock().expect("plugins").insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 11,
                runtime,
                name: "Sourdaw Harness Fx".to_string(),
                parameters,
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
        Self {
            state,
            ui,
            _installed: installed,
        }
    }

    fn runtime(&self) -> Arc<SharedHostedPlugin> {
        Arc::clone(&self.state.engine_plugins.lock().expect("plugins")["inst-1"].runtime)
    }

    fn vendor_gain(&self) -> Option<f64> {
        clap_vendor_gain(&self.runtime(), self.ui.as_ref())
    }
}

impl Drop for LiveClap {
    fn drop(&mut self) {
        let instances = std::mem::take(&mut *self.state.engine_plugins.lock().expect("plugins"));
        for instance in instances.values() {
            instance.runtime.leave_processing_after_last_block();
        }
        call_on_ui_thread(self.ui.as_ref(), move || drop(instances))
            .expect("the real CLAP instance is destroyed on its UI thread");
    }
}

fn clap_vendor_gain(runtime: &SharedHostedPlugin, ui: &DedicatedUiWindowHost) -> Option<f64> {
    let visit = runtime
        .control_visit()
        .expect("the vendor read acquires the control gate");
    visit
        .on_ui_thread(ui, Duration::from_secs(2), |plugin| {
            plugin
                .get_parameters()
                .into_iter()
                .find(|parameter| parameter.id == GAIN_PARAM_ID)
                .map(|parameter| parameter.value)
        })
        .expect("the vendor answers on its registered UI thread")
}

fn gain_value(parameters: &[PluginParameter]) -> Option<f64> {
    parameters
        .iter()
        .find(|parameter| parameter.id == GAIN_PARAM_ID)
        .map(|parameter| parameter.value)
}

#[test]
fn get_plugin_parameters_does_not_revert_a_write_that_drains_before_cache_publication() {
    let ui = Arc::new(DedicatedUiWindowHost::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let live = LiveClap::create(Arc::clone(&ui));
    let runtime = live.runtime();
    let mut slot = HostedPluginSlot::new(Arc::clone(&runtime));
    let instance_id = PluginInstanceId("inst-1".to_string());

    let initial_cache = {
        let engine_plugins = live
            .state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock");
        gain_value(&engine_plugins["inst-1"].parameters)
    };
    assert_eq!(initial_cache, Some(GAIN_DEFAULT));
    assert_eq!(live.vendor_gain(), Some(GAIN_DEFAULT));

    let hook_state = Arc::clone(&live.state);
    let hook_runtime = Arc::clone(&runtime);
    let hook_ui = Arc::clone(&ui);
    let hook_id = instance_id.clone();
    let _hook = AfterPollHookGuard::install(move || {
        let state_for_write = Arc::clone(&hook_state);
        let write_result = std::thread::scope(|scope| {
            scope
                .spawn(move || {
                    crate::block_on_test(set_plugin_parameter(
                        hook_id,
                        GAIN_PARAM_ID,
                        0.75,
                        &state_for_write,
                    ))
                })
                .join()
                .expect("parameter write thread should not panic")
        });
        assert_eq!(write_result, Ok(()));
        assert!(hook_runtime.has_pending_parameter_writes());
        let cached_after_write = {
            let engine_plugins = hook_state
                .engine_plugins
                .lock()
                .expect("engine_plugins lock");
            gain_value(&engine_plugins["inst-1"].parameters)
        };
        assert_eq!(cached_after_write, Some(0.75));

        let mut left = [0.0; 64];
        let mut right = [0.0; 64];
        slot.process_audio(&mut left, &mut right, 64);
        assert!(
            !hook_runtime.has_pending_parameter_writes(),
            "the audio thread must drain the queued write before cache publication"
        );
        assert_eq!(
            clap_vendor_gain(&hook_runtime, hook_ui.as_ref()),
            Some(0.75),
            "the CLAP plugin itself must have applied the drained write"
        );
    });

    let polled = crate::block_on_test(get_plugin_parameters(instance_id.clone(), &live.state))
        .expect("parameters should resolve");

    assert_eq!(
        gain_value(&polled),
        Some(0.75),
        "get_plugin_parameters must return the newer accepted write, not the stale poll"
    );
    let cached_after_poll = {
        let engine_plugins = live
            .state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock");
        gain_value(&engine_plugins["inst-1"].parameters)
    };
    assert_eq!(
        cached_after_poll,
        Some(0.75),
        "instance.parameters must keep the newer accepted write"
    );
    assert_eq!(live.vendor_gain(), Some(0.75));
    assert!(!runtime.has_pending_parameter_writes());

    let subsequent = crate::block_on_test(get_plugin_parameters(instance_id, &live.state))
        .expect("subsequent parameters poll should succeed");
    assert_eq!(gain_value(&subsequent), Some(0.75));
}

#[test]
fn get_plugin_parameters_still_observes_plugin_changes_after_a_drained_write() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-post-drain-poll", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-post-drain-poll");
    let mut slot = HostedPluginSlot::new(Arc::clone(&runtime));
    let instance_id = PluginInstanceId("instance-post-drain-poll".to_string());

    crate::block_on_test(set_plugin_parameter(instance_id.clone(), 7, 0.75, &state))
        .expect("the host accepts the parameter write");
    assert!(runtime.has_pending_parameter_writes());

    let mut left = [0.0; 64];
    let mut right = [0.0; 64];
    slot.process_audio(&mut left, &mut right, 64);
    assert!(!runtime.has_pending_parameter_writes());

    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![plugin_parameter(7, 0.35)])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    let polled = crate::block_on_test(get_plugin_parameters(instance_id, &state))
        .expect("parameters should resolve");
    assert_eq!(
        parameter_values(&polled),
        vec![0.35],
        "a poll after a drained write must still observe later plugin-side changes"
    );
    let cached = {
        let engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
        parameter_values(&engine_plugins["instance-post-drain-poll"].parameters)
    };
    assert_eq!(cached, vec![0.35]);
}
