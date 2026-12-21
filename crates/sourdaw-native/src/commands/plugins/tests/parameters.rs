use super::super::*;
use super::support::params::*;
use super::support::runtime::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_core::PluginInstanceId;
use daw_plugin_host::ClapWrapper;
use std::sync::Arc;
use std::time::Duration;

/// The cache only ever recorded writes this host made, so a knob turned in
/// the plugin's own editor never reached any reader of this command.
#[test]
fn get_plugin_parameters_reports_a_change_made_inside_the_plugin() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-plugin-side-change", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-plugin-side-change");

    // The user moved the control in the plugin's editor: the plugin's value
    // changed and the host wrote nothing.
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![plugin_parameter(7, 0.9)])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    let parameters = crate::block_on_test(get_plugin_parameters(
        PluginInstanceId("instance-plugin-side-change".to_string()),
        &state,
    ))
    .expect("parameters should resolve");

    assert_eq!(
        parameters.iter().map(|p| p.value).collect::<Vec<_>>(),
        vec![0.9],
        "a parameter changed inside the plugin must reach the command"
    );
}

#[test]
fn format_plugin_parameter_value_returns_the_plugins_text() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-value-text", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-value-text");
    let mut shaped = plugin_parameter(7, 0.9);
    shaped.display_text = Some("1.20 kHz".to_string());
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![shaped])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    let text = crate::block_on_test(format_plugin_parameter_value(
        PluginInstanceId("instance-value-text".to_string()),
        7,
        0.9,
        &state,
    ))
    .expect("the text should resolve");
    let none = crate::block_on_test(format_plugin_parameter_value(
        PluginInstanceId("instance-value-text".to_string()),
        8,
        0.9,
        &state,
    ))
    .expect("a parameter with no text still resolves");

    assert_eq!(text.as_deref(), Some("1.20 kHz"));
    assert_eq!(none, None);
}

#[test]
fn get_plugin_parameters_on_an_engine_plugin_carries_the_plugins_text() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-poll-text", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-poll-text");
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![parameter_with_text(
                    7, 0.9, "1.20 kHz",
                )])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    let parameters = crate::block_on_test(get_plugin_parameters(
        PluginInstanceId("instance-poll-text".to_string()),
        &state,
    ))
    .expect("parameters should resolve");

    assert_eq!(texts_of(&parameters), vec![Some("1.20 kHz")]);
}

#[test]
fn get_plugin_parameters_on_a_dormant_plugin_carries_the_plugins_text() {
    let state = AppState::default();
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Dormant Text", Vec::new(), false);
    wrapper
        .set_engine_owned_command_fixture_parameters(vec![parameter_with_text(7, 0.5, "-6.0 dB")]);
    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            "dormant-text".to_string(),
            PluginInstanceData::dormant_fixture(wrapper.into()),
        );

    let parameters = crate::block_on_test(get_plugin_parameters(
        PluginInstanceId("dormant-text".to_string()),
        &state,
    ))
    .expect("parameters should resolve");

    assert_eq!(texts_of(&parameters), vec![Some("-6.0 dB")]);
}

#[test]
fn write_plugin_state_chunk_caches_the_refreshed_parameters_with_the_plugins_text() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-restore-text", Vec::new());
    let runtime = engine_fixture_runtime(&state, "instance-restore-text");
    runtime
        .with_control(Duration::from_secs(2), |plugin| {
            plugin
                .set_engine_owned_command_fixture_parameters(vec![parameter_with_text(
                    7, 0.3, "300 Hz",
                )])
                .map_err(|error| error.to_string())
        })
        .expect("fixture control access should succeed");

    write_plugin_state_chunk("instance-restore-text", &[1, 2, 3], &state)
        .expect("state write should succeed");

    let engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    let cached = &engine_plugins
        .get("instance-restore-text")
        .expect("the instance stays loaded")
        .parameters;
    assert_eq!(texts_of(cached), vec![Some("300 Hz")]);
}

/// The text pass of a restore blocks inside its first text read, a
/// parameter write lands, and the pass is released. The write is newer than
/// the snapshot the pass was reading.
#[test]
fn write_plugin_state_chunk_keeps_a_parameter_write_that_lands_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Engine Owned Fixture", Vec::new(), true);
    wrapper
        .set_engine_owned_command_fixture_parameters(vec![parameter_with_text(7, 0.3, "300 Hz")]);
    let vendor_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&vendor_calls);
    let (started, text_read_started) = std::sync::mpsc::channel::<()>();
    let (go, text_read_may_finish) = std::sync::mpsc::channel::<()>();
    let started = std::sync::Mutex::new(started);
    let text_read_may_finish = std::sync::Mutex::new(text_read_may_finish);
    wrapper.observe_engine_owned_command_fixture_vendor_calls(Box::new(move || {
        // Call 0 is set_state, 1 the enumeration, 2 the first text read.
        if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != 2 {
            return;
        }
        started
            .lock()
            .expect("the started channel is free")
            .send(())
            .expect("the test thread awaits the text read");
        text_read_may_finish
            .lock()
            .expect("the go channel is free")
            .recv()
            .expect("the test thread releases the text read");
    }));
    insert_engine_owned_wrapper(&state, "instance-restore-race", wrapper);
    vendor_calls.store(0, std::sync::atomic::Ordering::SeqCst);
    let runtime = engine_fixture_runtime(&state, "instance-restore-race");

    let restoring = Arc::clone(&state);
    let restore = std::thread::spawn(move || {
        write_plugin_state_chunk("instance-restore-race", &[1, 2, 3], &restoring)
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the restore reaches its text pass");
    {
        let mut engine_plugins = state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available");
        go.send(()).expect("the text read awaits its release");
        runtime
            .enqueue_parameter(7, 0.9)
            .expect("the write is queued");
        let instance = engine_plugins
            .get_mut("instance-restore-race")
            .expect("the instance stays loaded");
        update_parameter_cache_after_enqueue(&mut instance.parameters, 7, 0.9, Ok(()))
            .expect("the cache takes the write");
    }
    restore
        .join()
        .expect("the restore thread must not panic")
        .expect("the restore succeeds");

    assert!(runtime.has_pending_parameter_writes());
    let parameters = crate::block_on_test(get_plugin_parameters(
        PluginInstanceId("instance-restore-race".to_string()),
        &state,
    ))
    .expect("parameters should resolve");
    assert_eq!(
        parameters.first().map(|parameter| parameter.value),
        Some(0.9),
        "a write that landed during the text pass is not overwritten by the snapshot"
    );
}

/// An engine-owned fixture whose vendor call number `parked_call` (counted
/// from after construction) parks until released. Returns the receiver that
/// signals the call was reached and the sender that releases it.
fn insert_fixture_parked_at_vendor_call(
    state: &AppState,
    instance_id: &str,
    parked_call: usize,
) -> (std::sync::mpsc::Receiver<()>, std::sync::mpsc::Sender<()>) {
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Engine Owned Fixture", Vec::new(), true);
    wrapper
        .set_engine_owned_command_fixture_parameters(vec![parameter_with_text(7, 0.3, "300 Hz")]);
    let vendor_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counting = Arc::clone(&vendor_calls);
    let armed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let observing = Arc::clone(&armed);
    let (started, reached) = std::sync::mpsc::channel::<()>();
    let (go, released) = std::sync::mpsc::channel::<()>();
    let started = std::sync::Mutex::new(started);
    let released = std::sync::Mutex::new(released);
    wrapper.observe_engine_owned_command_fixture_vendor_calls(Box::new(move || {
        // The insert below enumerates the fixture on the test thread; only a
        // call made after it is a call of the command under test.
        if !observing.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        if counting.fetch_add(1, std::sync::atomic::Ordering::SeqCst) != parked_call {
            return;
        }
        started
            .lock()
            .expect("the started channel is free")
            .send(())
            .expect("the test thread awaits the parked call");
        released
            .lock()
            .expect("the go channel is free")
            .recv()
            .expect("the test thread releases the parked call");
    }));
    insert_engine_owned_wrapper(state, instance_id, wrapper);
    vendor_calls.store(0, std::sync::atomic::Ordering::SeqCst);
    armed.store(true, std::sync::atomic::Ordering::SeqCst);
    (reached, go)
}

/// Swap the record under `instance_id` for a reloaded one while `go`
/// releases the parked text pass, and return the new record's runtime.
fn reload_while_releasing_the_text_pass(
    state: &AppState,
    instance_id: &str,
    go: &std::sync::mpsc::Sender<()>,
) -> Arc<SharedHostedPlugin> {
    let reloaded = reloaded_engine_owned_record(0.3);
    let reloaded_runtime = Arc::clone(&reloaded.runtime);
    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    go.send(()).expect("the text read awaits its release");
    reload_engine_owned_record(&mut engine_plugins, instance_id, reloaded);
    reloaded_runtime
}

fn cached_texts_of(state: &AppState, instance_id: &str) -> Vec<Option<String>> {
    let engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    engine_plugins
        .get(instance_id)
        .expect("the reloaded record stays loaded")
        .parameters
        .iter()
        .map(|parameter| parameter.display_text.clone())
        .collect()
}

/// The text pass of a parameter read blocks inside its first text read, the
/// instance is unloaded and reloaded under the same id, and the pass is
/// released. The text belongs to the runtime that is gone.
#[test]
fn get_plugin_parameters_does_not_text_a_record_reloaded_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    // Call 0 is the poll's enumeration, 1 the first text read.
    let (text_read_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-read-reload", 1);

    let reading = Arc::clone(&state);
    let read = std::thread::spawn(move || {
        read_plugin_parameters(
            PluginInstanceId("instance-read-reload".to_string()),
            &reading,
        )
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the read reaches its text pass");
    let reloaded_runtime =
        reload_while_releasing_the_text_pass(&state, "instance-read-reload", &go);
    let answered = read
        .join()
        .expect("the read thread must not panic")
        .expect("the read succeeds");

    assert_eq!(texts_of(&answered), vec![None]);
    assert!(Arc::ptr_eq(
        &engine_fixture_runtime(&state, "instance-read-reload"),
        &reloaded_runtime
    ));
    assert_eq!(
        cached_texts_of(&state, "instance-read-reload"),
        vec![None],
        "text read from the unloaded runtime must not land on the reloaded record"
    );
}

/// The restore's text pass blocks inside its first text read, the instance
/// is unloaded and reloaded under the same id, and the pass is released.
#[test]
fn write_plugin_state_chunk_does_not_text_a_record_reloaded_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    // Call 0 is set_state, 1 the enumeration, 2 the first text read.
    let (text_read_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-restore-reload", 2);

    let restoring = Arc::clone(&state);
    let restore = std::thread::spawn(move || {
        write_plugin_state_chunk("instance-restore-reload", &[1, 2, 3], &restoring)
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the restore reaches its text pass");
    let reloaded_runtime =
        reload_while_releasing_the_text_pass(&state, "instance-restore-reload", &go);
    restore
        .join()
        .expect("the restore thread must not panic")
        .expect("the restore succeeds");

    assert!(Arc::ptr_eq(
        &engine_fixture_runtime(&state, "instance-restore-reload"),
        &reloaded_runtime
    ));
    assert_eq!(
        cached_texts_of(&state, "instance-restore-reload"),
        vec![None],
        "text read from the unloaded runtime must not land on the reloaded record"
    );
}

/// Cache `text` on the first parameter of a loaded record, as an earlier
/// text pass would have.
fn seed_cached_text(state: &AppState, instance_id: &str, text: &str) {
    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    engine_plugins
        .get_mut(instance_id)
        .expect("the instance is loaded")
        .parameters[0]
        .display_text = Some(text.to_string());
}

/// The text pass of a parameter read blocks inside its first text read.
/// The cache already holds this value's text, so the read must not blank it
/// for the length of the pass.
#[test]
fn get_plugin_parameters_keeps_the_cached_text_of_an_unchanged_value_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    // Call 0 is the poll's enumeration, 1 the first text read.
    let (text_read_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-read-carry", 1);
    seed_cached_text(&state, "instance-read-carry", "seeded");

    let reading = Arc::clone(&state);
    let read = std::thread::spawn(move || {
        read_plugin_parameters(
            PluginInstanceId("instance-read-carry".to_string()),
            &reading,
        )
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the read reaches its text pass");
    let during_the_pass = cached_texts_of(&state, "instance-read-carry");
    go.send(()).expect("the text read awaits its release");
    read.join()
        .expect("the read thread must not panic")
        .expect("the read succeeds");

    assert_eq!(
        during_the_pass,
        vec![Some("seeded".to_string())],
        "the cached text stays until the pass reads fresh text"
    );
    assert_eq!(
        cached_texts_of(&state, "instance-read-carry"),
        vec![Some("300 Hz".to_string())],
        "the fresh text replaces the carried one"
    );
}

/// The restore's text pass blocks inside its first text read. The cache
/// already holds this value's text, so the restore must not blank it for
/// the length of the pass.
#[test]
fn write_plugin_state_chunk_keeps_the_cached_text_of_an_unchanged_value_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    // Call 0 is set_state, 1 the enumeration, 2 the first text read.
    let (text_read_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-restore-carry", 2);
    seed_cached_text(&state, "instance-restore-carry", "seeded");

    let restoring = Arc::clone(&state);
    let restore = std::thread::spawn(move || {
        write_plugin_state_chunk("instance-restore-carry", &[1, 2, 3], &restoring)
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the restore reaches its text pass");
    let during_the_pass = cached_texts_of(&state, "instance-restore-carry");
    go.send(()).expect("the text read awaits its release");
    restore
        .join()
        .expect("the restore thread must not panic")
        .expect("the restore succeeds");

    assert_eq!(
        during_the_pass,
        vec![Some("seeded".to_string())],
        "the cached text stays until the pass reads fresh text"
    );
    assert_eq!(
        cached_texts_of(&state, "instance-restore-carry"),
        vec![Some("300 Hz".to_string())],
        "the fresh text replaces the carried one"
    );
}

/// The read's text pass blocks inside its first text read, a parameter
/// write lands, and the pass is released. The write is newer than the
/// snapshot the pass was reading.
#[test]
fn get_plugin_parameters_keeps_a_parameter_write_that_lands_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    // Call 0 is the poll's enumeration, 1 the first text read.
    let (text_read_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-read-race", 1);
    let runtime = engine_fixture_runtime(&state, "instance-read-race");

    let reading = Arc::clone(&state);
    let read = std::thread::spawn(move || {
        read_plugin_parameters(PluginInstanceId("instance-read-race".to_string()), &reading)
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the read reaches its text pass");
    {
        let mut engine_plugins = state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available");
        go.send(()).expect("the text read awaits its release");
        runtime
            .enqueue_parameter(7, 0.9)
            .expect("the write is queued");
        let instance = engine_plugins
            .get_mut("instance-read-race")
            .expect("the instance stays loaded");
        update_parameter_cache_after_enqueue(&mut instance.parameters, 7, 0.9, Ok(()))
            .expect("the cache takes the write");
    }
    read.join()
        .expect("the read thread must not panic")
        .expect("the read succeeds");

    let engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    let cached = &engine_plugins
        .get("instance-read-race")
        .expect("the instance stays loaded")
        .parameters;
    assert_eq!(
        cached.first().map(|parameter| parameter.value),
        Some(0.9),
        "a write that landed during the text pass is not overwritten by the snapshot"
    );
}

/// Unload the record under `instance_id` while `go` releases the parked
/// call, as an unload that lands in the middle of a command does.
fn unload_while_releasing_the_parked_call(
    state: &AppState,
    instance_id: &str,
    go: &std::sync::mpsc::Sender<()>,
) {
    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    go.send(()).expect("the parked call awaits its release");
    engine_plugins.remove(instance_id);
}

/// A vendor write on the pinned runtime is not an accepted restore if
/// the instance leaves the registry before the command can publish.
#[test]
fn write_plugin_state_chunk_refuses_an_instance_unloaded_before_restore_publication() {
    let state = Arc::new(AppState::default());
    // Call 0 is set_state.
    let (set_state_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-restore-unloaded", 0);

    let restoring = Arc::clone(&state);
    let restore = std::thread::spawn(move || {
        write_plugin_state_chunk("instance-restore-unloaded", &[1, 2, 3], &restoring)
    });
    set_state_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the restore reaches the plugin's set_state");
    unload_while_releasing_the_parked_call(&state, "instance-restore-unloaded", &go);

    let outcome = restore.join().expect("the restore thread must not panic");

    assert!(
            matches!(outcome, Err(PluginCommandError::HostedRestoreSuperseded)),
            "an unload before settlement leaves no resident instance to accept the restore: {outcome:?}"
        );
    assert!(matches!(
        read_plugin_state_chunk("instance-restore-unloaded", &state),
        Err(PluginCommandError::NoInstance { .. })
    ));
}

/// The restore's text pass is parked, the instance is unloaded, and the
/// pass is released. The restore reached the plugin and cached its values
/// before the unload, so the text that has nowhere to land is not an error.
#[test]
fn write_plugin_state_chunk_succeeds_for_an_instance_unloaded_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    // Call 0 is set_state, 1 the enumeration, 2 the first text read.
    let (text_read_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-text-unloaded", 2);

    let restoring = Arc::clone(&state);
    let restore = std::thread::spawn(move || {
        write_plugin_state_chunk("instance-text-unloaded", &[1, 2, 3], &restoring)
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the restore reaches its text pass");
    unload_while_releasing_the_parked_call(&state, "instance-text-unloaded", &go);

    let outcome = restore.join().expect("the restore thread must not panic");

    assert!(
        outcome.is_ok(),
        "an unload during the text pass is not a failed restore: {outcome:?}"
    );
}

/// The read's text pass is parked and the instance is unloaded. The read
/// names the instance that is gone rather than answer a list that belongs to
/// no record.
#[test]
fn get_plugin_parameters_names_an_instance_unloaded_during_its_text_pass() {
    let state = Arc::new(AppState::default());
    // Call 0 is the poll's enumeration, 1 the first text read.
    let (text_read_started, go) =
        insert_fixture_parked_at_vendor_call(&state, "instance-read-unloaded", 1);

    let reading = Arc::clone(&state);
    let read = std::thread::spawn(move || {
        read_plugin_parameters(
            PluginInstanceId("instance-read-unloaded".to_string()),
            &reading,
        )
    });
    text_read_started
        .recv_timeout(Duration::from_secs(10))
        .expect("the read reaches its text pass");
    unload_while_releasing_the_parked_call(&state, "instance-read-unloaded", &go);

    let outcome = read.join().expect("the read thread must not panic");

    assert!(
        matches!(
            &outcome,
            Err(PluginCommandError::NoInstance { instance_id })
                if instance_id == "instance-read-unloaded"
        ),
        "the read names the unloaded instance: {outcome:?}"
    );
}

#[test]
fn format_plugin_parameter_value_refuses_a_non_finite_value() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-value-text-nan", Vec::new());

    for value in [f64::NAN, f64::INFINITY] {
        let error = crate::block_on_test(format_plugin_parameter_value(
            PluginInstanceId("instance-value-text-nan".to_string()),
            7,
            value,
            &state,
        ))
        .expect_err("a non-finite value has no text to give");

        assert!(
            error.contains("Cannot ask a plugin for the text of a non-finite value"),
            "the refusal names the text query, not a write: {error}"
        );
    }
}
