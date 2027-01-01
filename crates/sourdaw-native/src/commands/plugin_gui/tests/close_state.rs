use super::super::*;
use super::support::*;
use crate::events::NoopEventSink;
use crate::host::plugin_window::next_editor_open_sequence;
use crate::host::plugin_window::plugin_editor_window_label;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_plugin_host::AudioPlugin;

/// Our own close paths destroy the window, so a shell can report a
/// destruction after a reset has already run for the same window. The reset
/// must tolerate that: repeating it may not leave the instance unopenable.
#[test]
fn repeating_the_reset_for_the_same_window_is_idempotent() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", true);
    let runtime = engine_fixture_runtime(&state, "engine-owned-fixture");
    runtime
        .with_control(std::time::Duration::from_secs(2), |plugin| {
            plugin
                .open_gui(std::ptr::null_mut())
                .map_err(|error| error.to_string())
        })
        .expect("the fixture GUI should open");
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert(
            "engine-owned-fixture".to_string(),
            "plugin-engine-owned-fixture".to_string(),
        );

    let events = RecordingEventSink::default();
    crate::block_on_test(reset_plugin_gui_state_after_os_close(
        "engine-owned-fixture",
        "plugin-engine-owned-fixture",
        &NoWindowHost,
        &state,
        &events,
    ));
    crate::block_on_test(reset_plugin_gui_state_after_os_close(
        "engine-owned-fixture",
        "plugin-engine-owned-fixture",
        &NoWindowHost,
        &state,
        &events,
    ));

    assert!(state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .is_empty());
    assert_eq!(
        events.events().len(),
        1,
        "the second report changes no state, so it must not tell the frontend the editor \
         closed a second time"
    );
    assert!(
        runtime
            .with_control(std::time::Duration::from_secs(2), |plugin| {
                plugin
                    .open_gui(std::ptr::null_mut())
                    .map_err(|error| error.to_string())
            })
            .is_ok(),
        "a repeated reset must still leave the editor openable"
    );
}

#[test]
fn os_close_resets_engine_owned_gui_state_and_reopen_recreates_gui() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", true);
    let runtime = engine_fixture_runtime(&state, "engine-owned-fixture");

    // Open (as open_plugin_gui does) and record the window label.
    let size = runtime.with_control(std::time::Duration::from_secs(2), |plugin| {
        plugin
            .open_gui(std::ptr::null_mut())
            .map_err(|error| error.to_string())
    });
    assert!(size.is_ok());
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert(
            "engine-owned-fixture".to_string(),
            "plugin-engine-owned-fixture".to_string(),
        );

    let events = RecordingEventSink::default();
    crate::block_on_test(reset_plugin_gui_state_after_os_close(
        "engine-owned-fixture",
        "plugin-engine-owned-fixture",
        &NoWindowHost,
        &state,
        &events,
    ));

    assert!(state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .get("engine-owned-fixture")
        .is_none());
    assert_eq!(
        events.events(),
        [(
            PLUGIN_GUI_CLOSED_EVENT.to_string(),
            serde_json::json!({
                "instance_id": "engine-owned-fixture",
                "window_label": "plugin-engine-owned-fixture"
            })
        )],
        "an editor the OS closed must reach the frontend, which still shows it as open"
    );

    // The reopen path reaches open_gui with clean state and recreates the GUI.
    let reopened = runtime.with_control(std::time::Duration::from_secs(2), |plugin| {
        plugin
            .open_gui(std::ptr::null_mut())
            .map_err(|error| error.to_string())
    });
    assert!(
        reopened.is_ok(),
        "reopen after OS-level close must recreate the GUI, got: {:?}",
        reopened.err()
    );
}

/// The reachable staleness: the shell reports a close off the app's event
/// thread, so the report can arrive after the user has already reopened that
/// instance's editor. The report names the opening it belongs to, and the
/// editor on screen belongs to a later one, so nothing about it may be
/// touched — least of all the plugin's GUI, which is the live editor.
#[test]
fn a_close_report_for_a_replaced_editor_leaves_the_live_one_alone() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "engine-owned-fixture", true);
    let runtime = engine_fixture_runtime(&state, "engine-owned-fixture");

    let closed_label =
        plugin_editor_window_label("engine-owned-fixture", next_editor_open_sequence());
    let live_label =
        plugin_editor_window_label("engine-owned-fixture", next_editor_open_sequence());
    assert_ne!(
        closed_label, live_label,
        "two openings of one instance must not share a label, or no report can be placed"
    );

    // The editor the user is looking at now, published under its own label.
    let size = runtime.with_control(std::time::Duration::from_secs(2), |plugin| {
        plugin
            .open_gui(std::ptr::null_mut())
            .map_err(|error| error.to_string())
    });
    assert!(size.is_ok());
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert("engine-owned-fixture".to_string(), live_label.clone());

    let events = RecordingEventSink::default();
    crate::block_on_test(reset_plugin_gui_state_after_os_close(
        "engine-owned-fixture",
        &closed_label,
        &NoWindowHost,
        &state,
        &events,
    ));

    assert_eq!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock")
            .get("engine-owned-fixture")
            .cloned(),
        Some(live_label),
        "the live editor keeps its record"
    );
    assert!(
        events.events().is_empty(),
        "the instance still has an open editor, so reporting it closed would blank a \
         control that works"
    );

    let reopen = runtime.with_control(std::time::Duration::from_secs(2), |plugin| {
        plugin
            .open_gui(std::ptr::null_mut())
            .map_err(|error| error.to_string())
    });
    assert_eq!(
        reopen.err().map(|error| error.to_string()).as_deref(),
        Some("GUI is already open"),
        "the stale report must not have closed the plugin's GUI out from under the editor \
         the user just opened"
    );
}

#[test]
fn os_close_removes_window_label_for_unknown_instance_without_plugins() {
    let state = AppState::default();
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert("ghost".to_string(), "plugin-ghost".to_string());

    crate::block_on_test(reset_plugin_gui_state_after_os_close(
        "ghost",
        "plugin-ghost",
        &NoWindowHost,
        &state,
        &NoopEventSink,
    ));

    assert!(state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .is_empty());
}
