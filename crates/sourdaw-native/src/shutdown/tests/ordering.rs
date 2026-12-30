use super::support::{
    engine_plugin_count, insert_command_owned_plugin, insert_live_engine_plugin,
    order_recording_host, retire_a_runtime,
};
use super::*;

#[test]
fn shutdown_closes_editors_before_it_sweeps_the_retirement_vec() {
    let state = Arc::new(AppState::default());
    retire_a_runtime(&state);
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock should be available")
        .insert("instance-a".to_string(), "plugin-instance-a".to_string());

    let host = order_recording_host(&state);

    shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&host),
    );

    assert_eq!(
        host.destroyed
            .lock()
            .expect("destroyed lock should be available")
            .as_slice(),
        ["plugin-instance-a"],
        "the editor's native window must be destroyed on exit"
    );
    assert_eq!(
        host.retired_at_destroy.load(Ordering::SeqCst),
        1,
        "the sweep must run after the editors close, not before"
    );
}

#[test]
fn shutdown_is_idempotent() {
    let state = AppState::default();
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock should be available")
        .insert("instance-a".to_string(), "plugin-instance-a".to_string());

    let first = shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
    );
    let second = shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&NoWindowHost),
    );

    assert_eq!(first, ShutdownReport::default());
    assert_eq!(second, first);
    assert!(
        state
            .plugin_windows
            .lock()
            .expect("plugin_windows lock should be available")
            .is_empty(),
        "the first pass must leave no editor for the second to find"
    );
}

#[test]
fn shutdown_sweeps_even_without_a_window_host() {
    let state = AppState::default();
    retire_a_runtime(&state);

    shutdown(&CollabState::default(), &MidiState::default(), &state, None);

    assert!(
        state
            .retired_engine_plugins
            .lock()
            .expect("retirement lock should be available")
            .is_empty(),
        "the terminal reclamation point must not depend on a window host"
    );
}

/// Runs a dormant re-attach pass from inside the editor close, standing in
/// for the wake a closed editor's dormant clone raises once quit has begun.
struct ReattachingHost {
    state: Arc<AppState>,
    events: ChannelEventSink,
    attached_at_destroy: Mutex<Option<bool>>,
}

struct ChannelEventSink(Mutex<mpsc::Sender<String>>);

impl crate::events::EventSink for ChannelEventSink {
    fn emit_json(&self, event: &str, _payload: serde_json::Value) {
        let _ = self
            .0
            .lock()
            .expect("event sender lock")
            .send(event.to_string());
    }
}

impl crate::host::ui_thread::UiThread for ReattachingHost {}

impl PluginWindowHost for ReattachingHost {
    fn window_exists(&self, _label: &str) -> bool {
        true
    }

    fn create_editor_window(
        &self,
        _label: &str,
        _title: &str,
        _instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, crate::host::plugin_window::PluginWindowError>
    {
        Err("test host creates no windows".to_string().into())
    }

    fn destroy_window(&self, _label: &str) {
        crate::commands::dormant_reattach::reattach_dormant_plugins(&self.state, &self.events);
        let attached = self
            .state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .contains_key("dormant-during-quit");
        *self.attached_at_destroy.lock().expect("record lock") = Some(attached);
    }

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}

/// A wake raised once quit has begun moves nothing: an instance a pass took
/// out of the dormant store after the cascade took the live ones would be
/// registered where nothing terminates it. Mutation: drop the cascade's
/// `close_dormant_reattach` call, and the pass attaches the instance and
/// says so.
#[test]
fn a_reattach_woken_after_quit_began_attaches_nothing_and_says_nothing() {
    let _gate_serial = crate::commands::plugins::serialize_against_exclusive_gate_holds();
    let state = Arc::new(AppState::default());
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    insert_command_owned_plugin(&state, "dormant-during-quit");
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock should be available")
        .insert("editor-a".to_string(), "plugin-editor-a".to_string());
    let (sender, events) = mpsc::channel();
    let host = ReattachingHost {
        state: Arc::clone(&state),
        events: ChannelEventSink(Mutex::new(sender)),
        attached_at_destroy: Mutex::new(None),
    };

    shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&host),
    );

    assert_eq!(
        *host.attached_at_destroy.lock().expect("record lock"),
        Some(false),
        "the pass ran inside the editor close and took nothing"
    );
    drop(host);
    assert_eq!(
        events.try_iter().collect::<Vec<_>>(),
        Vec::<String>::new(),
        "and it told the renderer nothing"
    );
    assert_eq!(
        engine_plugin_count(&state),
        0,
        "the cascade left nothing in the engine store"
    );
}

/// The teardown drops the plugin, and an instance whose editor is still
/// open would be torn down with its editor open — so the close pass has to
/// come first, and this pins that it does.
#[test]
fn shutdown_closes_editors_before_it_terminates_their_instances() {
    let state = Arc::new(AppState::default());
    insert_live_engine_plugin(&state, "instance-a");
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock should be available")
        .insert("instance-a".to_string(), "plugin-instance-a".to_string());

    let host = order_recording_host(&state);

    let report = shutdown(
        &CollabState::default(),
        &MidiState::default(),
        &state,
        Some(&host),
    );

    assert_eq!(
        host.live_engine_plugins_at_destroy.load(Ordering::SeqCst),
        1,
        "the instance must still be live while its editor is being closed"
    );
    assert_eq!(report.closed_editors, ["instance-a"]);
    assert_eq!(report.destroyed_instances, 1);
    assert_eq!(engine_plugin_count(&state), 0);
}
