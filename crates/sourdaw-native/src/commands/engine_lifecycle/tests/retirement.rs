use std::sync::{Arc, Mutex};
use std::thread::ThreadId;

use daw_plugin_host::ClapWrapper;

use crate::commands::crumbs::CrumbsState;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::{NoWindowHost, PluginEditorWindow, PluginWindowHost};
use crate::host::ui_thread::UiThread;
use crate::state::{AppState, PluginInstanceData};

use super::support::{
    engine_owned_runtime, fill_slot_with_capture_engine, insert_engine_owned_plugin, retire,
    retired_runtime_count, stall_the_engine_in_the_slot,
};

/// A window host that records the labels it was asked to destroy.
///
/// Runs editor calls inline — the default [`UiThread`], the same answer
/// [`NoWindowHost`] gives — because a test thread is the only thread there
/// is here. What it adds over `NoWindowHost` is the record.
#[derive(Default)]
struct DestroyRecordingWindowHost {
    destroyed: Mutex<Vec<String>>,
}

impl DestroyRecordingWindowHost {
    fn destroyed_labels(&self) -> Vec<String> {
        self.destroyed
            .lock()
            .expect("the destroy log is readable")
            .clone()
    }
}

impl UiThread for DestroyRecordingWindowHost {}

impl PluginWindowHost for DestroyRecordingWindowHost {
    fn window_exists(&self, _label: &str) -> bool {
        false
    }

    fn create_editor_window(
        &self,
        _label: &str,
        _title: &str,
        _instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError> {
        Err(crate::host::plugin_window::PluginWindowError::NoWindowServer)
    }

    fn destroy_window(&self, label: &str) {
        self.destroyed
            .lock()
            .expect("the destroy log is writable")
            .push(label.to_string());
    }

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}

/// An engine-owned runtime whose editor is already open, plus the log
/// every editor lifecycle call on it writes its thread to.
///
/// The log is taken from the wrapper before the access seam closes over
/// it, and emptied of the open's own entry, so anything in it afterwards
/// is a call the retire made.
fn engine_owned_runtime_with_an_open_editor(
    name: &str,
) -> (Arc<SharedHostedPlugin>, Arc<Mutex<Vec<ThreadId>>>) {
    let mut wrapper = ClapWrapper::new_engine_owned_command_fixture(name, Vec::new(), true);
    wrapper
        .open_gui(std::ptr::null_mut())
        .expect("the fixture's editor opens");
    let editor_calls = wrapper
        .engine_owned_command_fixture_gui_threads()
        .expect("the fixture logs its editor calls");
    editor_calls
        .lock()
        .expect("the editor call log is writable")
        .clear();
    (
        Arc::new(SharedHostedPlugin::new(wrapper.into())),
        editor_calls,
    )
}

#[test]
fn a_retired_engine_plugin_is_freed_only_when_the_scheduler_releases_it() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    let runtime = engine_owned_runtime("Retire Fixture");
    // Standing in for the scheduler's own clone: the audio thread may
    // still be holding the slot that owns it when the retire runs.
    let scheduler_clone = Arc::clone(&runtime);
    insert_engine_owned_plugin(&state, "engine-instance", runtime);
    stall_the_engine_in_the_slot(&state);

    retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .is_empty(),
        "a record left behind would map a device onto an effect id the next engine never took"
    );
    assert_eq!(
        retired_runtime_count(&state),
        1,
        "a runtime the scheduler still holds must survive the retire's own sweep"
    );

    drop(scheduler_clone);
    state.sweep_retired_engine_plugins(&NoWindowHost);

    assert_eq!(
        retired_runtime_count(&state),
        0,
        "the release is the acknowledgment the reclamation waits for"
    );
}

/// The other half of the sweep contract: with no scheduler clone left, the
/// retire's own sweep is the reclamation point and there is no later one
/// on this path.
#[test]
fn a_retire_frees_a_runtime_nothing_else_still_holds() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(
        &state,
        "engine-instance",
        engine_owned_runtime("Retire Fixture"),
    );
    stall_the_engine_in_the_slot(&state);

    retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert_eq!(
        retired_runtime_count(&state),
        0,
        "no other Arc holds this runtime, so the retire's own sweep is what has to free it"
    );
}

/// What a retired runtime must report about itself: the intent to process
/// withdrawn, and the control path closed as *retired* rather than merely
/// unloading.
#[test]
fn a_retired_runtime_stops_wanting_to_process_and_refuses_control_as_retired() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    let runtime = engine_owned_runtime("Retire Fixture");
    // Kept so the sweep cannot free the runtime before it is read.
    let observed = Arc::clone(&runtime);
    insert_engine_owned_plugin(&state, "engine-instance", runtime);
    stall_the_engine_in_the_slot(&state);
    assert!(
        observed.processing_gate().wants_processing(),
        "the fixture starts in the state a loaded plugin reaches: wanted, and processing"
    );

    retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert!(
        !observed.processing_gate().wants_processing(),
        "without the withdrawal the audio thread is never told to leave the processing state"
    );
    assert_eq!(
        observed
            .ensure_public_control_allowed()
            .expect_err("a retired runtime admits no public control")
            .to_string(),
        "Engine-owned plugin instance 'Retire Fixture' has been retired",
        "a runtime left merely unloading reads as an operation still in flight, not as one whose instance is gone"
    );
}

/// A runtime whose editor is still open must get its `close_gui` here,
/// on the shell's UI thread. Left to the final drop, the format's teardown
/// runs `gui.destroy` on whichever worker held the last `Arc`.
///
/// The scheduler's clone is held for the whole test, which is both what a
/// live audio thread does and what makes the claim discriminating: the
/// wrapper's own `Drop` closes an editor it still finds open, so a runtime
/// this test let the sweep free would record the very call whose absence is
/// the defect.
#[test]
fn a_retire_closes_an_open_editor_and_forgets_its_window() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    let (runtime, editor_calls) = engine_owned_runtime_with_an_open_editor("Editor Fixture");
    let _scheduler_clone = Arc::clone(&runtime);
    insert_engine_owned_plugin(&state, "engine-instance", runtime);
    state
        .plugin_windows
        .lock()
        .expect("the window records are writable")
        .insert("engine-instance".to_string(), "plugin-window-1".to_string());
    stall_the_engine_in_the_slot(&state);

    let windows_host = DestroyRecordingWindowHost::default();
    retire(&state, &CrumbsState::default(), &windows_host);

    assert_eq!(
        editor_calls
            .lock()
            .expect("the editor call log is readable")
            .len(),
        1,
        "the editor's close must reach the plugin while the retire still owns the call"
    );
    assert!(
        state
            .plugin_windows
            .lock()
            .expect("the window records are readable")
            .get("engine-instance")
            .is_none(),
        "a record left behind names a window for an instance the renderer was told to reload"
    );
    assert_eq!(
        windows_host.destroyed_labels(),
        vec!["plugin-window-1".to_string()],
        "the shell's window has to go with the editor it held"
    );
}

#[test]
fn a_retire_reports_the_engine_owned_instances_it_drained_in_ascending_order() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(&state, "b", engine_owned_runtime("Retire Fixture"));
    insert_engine_owned_plugin(&state, "a", engine_owned_runtime("Retire Fixture"));
    stall_the_engine_in_the_slot(&state);

    let result = retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert_eq!(
        result.retired_instance_ids,
        vec!["a".to_string(), "b".to_string()],
        "the renderer reloads exactly the engine-owned records the retire drained, sorted for determinism regardless of insertion order"
    );
}

#[test]
fn retiring_leaves_a_dormant_plugin_for_the_next_engine_to_attach() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    state.plugins.lock().expect("plugins lock").insert(
        "dormant-instance".to_string(),
        PluginInstanceData::dormant_fixture(
            ClapWrapper::new_engine_owned_command_fixture("Dormant", Vec::new(), false).into(),
        ),
    );
    stall_the_engine_in_the_slot(&state);

    retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock")
            .contains_key("dormant-instance"),
        "an instance still waiting for an engine is exactly what the next bootstrap attaches"
    );
}
