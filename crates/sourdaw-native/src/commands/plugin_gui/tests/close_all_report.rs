use super::super::*;
use super::support::*;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use crate::state::PluginInstanceData;
use daw_plugin_host::ClapWrapper;
use std::sync::Arc;

/// One instance failing to close its editor must not abandon every instance
/// after it and the window destruction, which would leave native windows on
/// screen with no owner and no way to close them.
#[test]
fn closing_every_gui_continues_past_an_instance_that_refuses() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "refusing-instance", true);
    insert_engine_owned_fixture(&state, "healthy-instance", true);
    // An instance mid-unload rejects public control — the case that would
    // abort the pass.
    engine_fixture_runtime(&state, "refusing-instance").begin_unload();
    {
        let mut windows = state.plugin_windows.lock().expect("plugin_windows lock");
        windows.insert("refusing-instance".into(), "plugin-refusing".into());
        windows.insert("healthy-instance".into(), "plugin-healthy".into());
    }

    let report = close_every_plugin_gui(Some(&NoWindowHost), &state)
        .expect("a refusing instance must not fail the whole pass");

    assert_eq!(
        report.closed_instance_ids,
        ["healthy-instance"],
        "the instances that did close must be reported"
    );
    assert_eq!(report.errors.len(), 1);
    assert!(
        report.errors[0].starts_with("refusing-instance: "),
        "the error report must name the instance that failed, got: {:?}",
        report.errors
    );
    assert!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .is_empty(),
        "every native window must be destroyed even when an instance refuses"
    );
}

/// The report is about editors. An instance with no editor window has
/// nothing to close, so claiming it closed — or that it failed to — is a
/// false statement about work that was never owed, and on the exit path
/// that noise is the only signal a real failure has.
#[test]
fn an_instance_with_no_editor_window_appears_in_neither_close_list() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-with-editor", true);
    insert_engine_owned_fixture(&state, "engine-without-editor", true);
    state.plugins.lock().expect("plugins lock").insert(
        "command-without-editor".into(),
        crate::state::PluginInstanceData::dormant_fixture(
            ClapWrapper::new_engine_owned_command_fixture("Command Fixture", vec![], true)
                .into(),
        ),
    );
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert(
            "engine-with-editor".into(),
            "plugin-engine-with-editor".into(),
        );

    let report = close_every_plugin_gui(Some(&NoWindowHost), &state)
        .expect("closing every editor should succeed");

    assert_eq!(
        report.closed_instance_ids,
        ["engine-with-editor"],
        "only instances that actually had an editor may be reported as closed"
    );
    assert!(
        report.errors.is_empty(),
        "an instance with no editor is not a failure, got: {:?}",
        report.errors
    );
}

/// Run the exit pass somewhere it can be watched, and answer within `wait`.
///
/// A pass that parks does not fail, it hangs — and a hang says nothing about
/// what broke. Waiting on it from outside turns the freeze this covers into
/// a missing answer, which is a failure with a name on it.
fn exit_pass_within(
    state: &Arc<AppState>,
    wait: std::time::Duration,
) -> Result<PluginGuiCloseReport, String> {
    let closing = Arc::clone(state);
    let (answer, answered) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = answer
            .send(close_every_plugin_gui(None, &closing).map_err(|error| error.to_string()));
    });
    answered
        .recv_timeout(wait)
        .expect("the exit pass must not park on a lock the shell's thread cannot release")
}

/// The quit freeze. The exit cascade runs this pass on the shell's main thread,
/// and a worker holding an instance's control gate may be waiting for that
/// same thread to run an editor call. The gate's wait outlasts the shell's
/// force-exit deadline, so a pass that took it would close the cycle and
/// burn the shell's whole force-exit budget with every plugin still alive
/// at the end of it.
#[test]
fn the_exit_pass_refuses_an_instance_whose_control_gate_is_held() {
    let state = Arc::new(AppState::default());
    insert_engine_owned_fixture(&state, "engine-owned-fixture", true);
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert("engine-owned-fixture".into(), "plugin-window".into());
    let runtime = engine_fixture_runtime(&state, "engine-owned-fixture");

    let (release, released) = std::sync::mpsc::channel::<()>();
    let (claimed, was_claimed) = std::sync::mpsc::channel::<()>();
    let holder = std::thread::spawn(move || {
        let _ = runtime.with_control(std::time::Duration::from_secs(2), |_| {
            let _ = claimed.send(());
            let _ = released.recv();
            Ok::<_, String>(())
        });
    });
    was_claimed
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the gate must be held before the pass runs");

    let report = exit_pass_within(&state, std::time::Duration::from_secs(5))
        .expect("the exit pass must complete");

    assert!(
        report.closed_instance_ids.is_empty(),
        "an editor that was refused is not an editor that closed: {:?}",
        report.closed_instance_ids
    );
    assert_eq!(
        report.errors.len(),
        1,
        "the refusal must be reported rather than swallowed: {:?}",
        report.errors
    );
    assert!(
        report.errors[0].contains("engine-owned-fixture"),
        "the report must name the instance whose editor was left open: {}",
        report.errors[0]
    );

    let _ = release.send(());
    holder.join().expect("the gate holder should finish");
}

/// The same refusal through the other store: whatever holds `plugins`, the
/// exit pass runs on the shell's thread and must not park on it.
#[test]
fn the_exit_pass_refuses_command_owned_instances_whose_store_is_held() {
    let state = Arc::new(AppState::default());
    state.plugins.lock().expect("plugins lock").insert(
        "command-instance".into(),
        PluginInstanceData::dormant_fixture(
            ClapWrapper::new_engine_owned_command_fixture("Command Fixture", vec![], true)
                .into(),
        ),
    );
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert("command-instance".into(), "plugin-window".into());

    let held = state.plugins.lock().expect("plugins lock");
    let report = exit_pass_within(&state, std::time::Duration::from_secs(5))
        .expect("the exit pass must complete");
    drop(held);

    assert!(
        report.closed_instance_ids.is_empty(),
        "no editor was reached, so none closed: {:?}",
        report.closed_instance_ids
    );
    assert_eq!(
        report.errors,
        ["Command-owned plugin instances were busy; their editors were not closed"],
        "the skipped store must be reported"
    );
}

/// A dormant instance whose call never comes back out of the plugin costs
/// the exit pass that one editor, not the store: the pass reaches every
/// other command-owned editor and names the stuck one.
#[test]
fn the_exit_pass_closes_other_dormant_editors_while_one_dormant_call_is_hung() {
    let state = Arc::new(AppState::default());
    let (held, calls) = PluginInstanceData::dormant_fixture_holding_vendor_calls(
        "Held Dormant",
        std::time::Duration::from_millis(50),
    );
    {
        let mut plugins = state.plugins.lock().expect("plugins lock");
        plugins.insert("held".into(), held);
        plugins.insert(
            "other".into(),
            PluginInstanceData::dormant_fixture(
                ClapWrapper::new_engine_owned_command_fixture("Other Dormant", vec![], true)
                    .into(),
            ),
        );
    }
    {
        let mut windows = state.plugin_windows.lock().expect("plugin_windows lock");
        windows.insert("held".into(), "held-window".into());
        windows.insert("other".into(), "other-window".into());
    }
    let writer_state = Arc::clone(&state);
    let held_call = std::thread::spawn(move || {
        crate::block_on_test(crate::commands::plugins::set_plugin_parameter(
            daw_core::PluginInstanceId("held".to_string()),
            3,
            0.5,
            &writer_state,
        ))
    });
    calls
        .entered
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("the held call must reach the plugin");

    let report = exit_pass_within(&state, std::time::Duration::from_secs(5))
        .expect("the exit pass must complete");

    assert_eq!(report.closed_instance_ids, ["other"]);
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(
        report.errors[0].starts_with("held: "),
        "the report must name the instance whose editor was left open: {}",
        report.errors[0]
    );

    drop(calls.release);
    assert_eq!(held_call.join().expect("the held call must return"), Ok(()));
}

/// The exit pass's own close of a dormant editor runs off the map: while
/// that close is inside the plugin, every other command still answers.
#[test]
fn the_exit_pass_closes_a_dormant_editor_with_the_plugin_map_released() {
    let (state, calls) = state_with_a_held_dormant_editor();
    let (map_was_free, other_answer, report) =
        editor_call_held_inside_the_plugin(&state, calls, |state| {
            close_every_plugin_gui(None, state).map_err(|error| error.to_string())
        });

    assert_only_the_held_instance_was_held(map_was_free, other_answer);
    let report = report.expect("the exit pass must complete");
    assert_eq!(report.closed_instance_ids, ["held"]);
    assert!(report.errors.is_empty(), "{:?}", report.errors);
}

#[test]
fn closing_a_dormant_editor_runs_with_the_plugin_map_released() {
    let (state, calls) = state_with_a_held_dormant_editor();
    let (map_was_free, other_answer, closed) =
        editor_call_held_inside_the_plugin(&state, calls, |state| {
            crate::block_on_test(close_editor_and_window("held", &NoWindowHost, state))
                .map_err(|error| error.to_string())
        });

    assert_only_the_held_instance_was_held(map_was_free, other_answer);
    assert_eq!(closed, Ok(()));
}
