use crate::events::EventSink;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::PluginEditorWindow;
use crate::host::plugin_window::PluginWindowError;
use crate::host::plugin_window::PluginWindowHost;
use crate::host::ui_thread::UiThread;
use crate::state::AppState;
use crate::state::EnginePluginInstanceData;
use crate::state::PluginInstanceData;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::clap_wrapper::ClapError;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::PluginError;
use daw_plugin_host::SharedEditorWindow;
use std::sync::Arc;
use std::sync::Mutex;

#[derive(Default)]
pub(super) struct RecordingEventSink {
    events: Mutex<Vec<(String, serde_json::Value)>>,
}

impl RecordingEventSink {
    pub(super) fn events(&self) -> Vec<(String, serde_json::Value)> {
        self.events.lock().expect("event log").clone()
    }
}

impl EventSink for RecordingEventSink {
    fn emit_json(&self, event: &str, payload: serde_json::Value) {
        self.events
            .lock()
            .expect("event log")
            .push((event.to_string(), payload));
    }
}

/// What a test runs as a close reaches its lookup of one instance's owner.
pub(super) type OwnerLookupInterleaving = (String, Box<dyn FnOnce() + Send>);

static BEFORE_OWNER_LOOKUP: Mutex<Option<OwnerLookupInterleaving>> = Mutex::new(None);

/// Run `other_side` once, the first time a close looks `instance_id` up.
pub(super) fn interleave_with_owner_lookup(
    instance_id: &str,
    other_side: impl FnOnce() + Send + 'static,
) {
    *BEFORE_OWNER_LOOKUP
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) =
        Some((instance_id.to_string(), Box::new(other_side)));
}

pub(crate) fn reach_owner_lookup(instance_id: &str) {
    let other_side = {
        let mut slot = BEFORE_OWNER_LOOKUP
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match slot.take() {
            Some((at, other_side)) if at == instance_id => Some(other_side),
            unmatched => {
                *slot = unmatched;
                None
            }
        }
    };
    if let Some(other_side) = other_side {
        other_side();
    }
}

/// Every thread the fixture's editor lifecycle ran on, newest last.
pub(super) type GuiLifecycleThreads = Arc<Mutex<Vec<std::thread::ThreadId>>>;

pub(super) fn insert_engine_owned_fixture(state: &AppState, instance_id: &str, has_gui: bool) {
    insert_engine_owned_fixture_watching_gui_threads(state, instance_id, has_gui);
}

pub(super) fn insert_engine_owned_fixture_watching_gui_threads(
    state: &AppState,
    instance_id: &str,
    has_gui: bool,
) -> GuiLifecycleThreads {
    let wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Engine Owned Fixture", vec![], has_gui);
    let gui_threads = wrapper
        .engine_owned_command_fixture_gui_threads()
        .expect("the command fixture records its editor lifecycle threads");
    let runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    engine_plugins.insert(
        instance_id.to_string(),
        EnginePluginInstanceData {
            engine_plugin_id: 17,
            runtime,
            name: "Engine Owned Fixture".to_string(),
            parameters: Vec::new(),
            has_gui,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );
    gui_threads
}

/// An engine-owned fixture with an editor and a stated answer about whether
/// it accepts a host-chosen size.
///
/// The two are independent: a real fixed-layout editor has a GUI and still
/// refuses host sizing, and the open path has to carry whichever answer the
/// plugin gives.
pub(super) fn insert_engine_owned_fixture_with_resize_answer(
    state: &AppState,
    instance_id: &str,
    editor_resizable: bool,
) {
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Engine Owned Fixture", vec![], true);
    wrapper.set_engine_owned_command_fixture_editor_resizable(editor_resizable);
    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    engine_plugins.insert(
        instance_id.to_string(),
        EnginePluginInstanceData {
            engine_plugin_id: 17,
            runtime: Arc::new(SharedHostedPlugin::new(wrapper.into())),
            name: "Engine Owned Fixture".to_string(),
            parameters: Vec::new(),
            has_gui: true,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );
}

pub(super) fn engine_fixture_runtime(
    state: &AppState,
    instance_id: &str,
) -> Arc<SharedHostedPlugin> {
    let engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
    Arc::clone(
        &engine_plugins
            .get(instance_id)
            .expect("engine fixture should exist")
            .runtime,
    )
}

pub(super) fn recorded_threads(threads: &GuiLifecycleThreads) -> Vec<std::thread::ThreadId> {
    threads.lock().expect("gui thread log").clone()
}

/// Runs `close` while an attach is mid-move, as the attach does it: the test
/// holds the instance's lifecycle lease with the instance out of both
/// stores. Returns once `close` has parked on the lease; the instance is then
/// put into the engine's store and the lease released, and `close`'s result
/// is returned.
pub(super) fn closing_during_an_attach_move<Closed: Send>(
    state: &AppState,
    instance_id: &str,
    close: impl FnOnce() -> Closed + Send,
) -> Closed {
    let attach_lease = super::super::super::plugins::try_lock_plugin_lifecycle(instance_id)
        .expect("nothing else holds the instance");
    let in_transit = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .remove(instance_id)
        .expect("the fixture is engine-owned");
    let gate = super::super::super::plugins::plugin_lifecycle_gate(instance_id);
    // The map, the attach's lease and its guard, and `gate` above.
    let idle_holders = Arc::strong_count(&gate);

    std::thread::scope(|scope| {
        let closing = scope.spawn(close);
        // A close parked on the lease holds two more clones of its gate.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while Arc::strong_count(&gate) < idle_holders + 2 {
            assert!(
                !closing.is_finished(),
                "the close ran inside the attach's move instead of waiting for it"
            );
            assert!(
                std::time::Instant::now() < deadline,
                "the close never reached the lifecycle lease"
            );
            std::thread::yield_now();
        }

        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .insert(instance_id.to_string(), in_transit);
        drop(attach_lease);

        closing.join().expect("the close thread should not panic")
    })
}

/// A plugin that records what the editor lifecycle did to it. The real
/// backends answer through the plugin's own SDK; what matters here is the
/// order and the release, which the trait alone decides.
pub(super) struct RecordingPlugin {
    /// The size the open answers, or `None` for an open that fails.
    pub(super) opens: Option<(u32, u32)>,
    pub(super) calls: Vec<&'static str>,
    /// What this plugin answers when asked whether its editor accepts a
    /// host-chosen size.
    pub(super) can_resize: bool,
    pub(super) aspect_ratio: Option<f64>,
    /// The window the open handed it, where its later asks are answered.
    pub(super) editor_window: Option<SharedEditorWindow>,
}

impl AudioPlugin for RecordingPlugin {
    fn has_gui(&self) -> bool {
        true
    }

    fn editor_can_resize(&self) -> bool {
        self.can_resize
    }

    fn editor_aspect_ratio(&self) -> Option<f64> {
        self.aspect_ratio
    }

    fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}
    fn set_parameter(&mut self, _: u32, _: f64) {}
    fn get_parameters(&self) -> Vec<daw_plugin_host::PluginParameter> {
        Vec::new()
    }
    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }
    fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }

    fn set_editor_window_resizer(&mut self, _: daw_plugin_host::EditorWindowResizer) {
        self.calls.push("window");
    }

    fn set_editor_window(&mut self, window: SharedEditorWindow) {
        self.editor_window = Some(window);
    }

    fn open_gui(&mut self, _: *mut std::ffi::c_void) -> Result<(u32, u32), PluginError> {
        self.calls.push("open");
        self.opens.ok_or_else(|| {
            ClapError::GuiCreateFailed {
                name: "Recording".to_string(),
            }
            .into()
        })
    }

    fn close_gui(&mut self) {
        self.calls.push("close");
    }
}

/// A dormant instance with an editor whose every vendor call waits inside
/// the plugin, an ordinary dormant instance beside it, and the held
/// instance's editor window recorded.
pub(super) fn state_with_a_held_dormant_editor() -> (Arc<AppState>, crate::state::HeldVendorCalls) {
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
                ClapWrapper::new_engine_owned_command_fixture("Other Dormant", vec![7], false)
                    .into(),
            ),
        );
    }
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert("held".into(), "held-window".into());
    (state, calls)
}

/// What the other dormant instance answered a parameter write and a state
/// read with, or `None` if it did not answer in time.
pub(super) type OtherInstanceAnswer = Option<(Result<(), String>, Result<Vec<u8>, String>)>;

/// While `editor_call` is held inside the dormant plugin, whether the map
/// was free and whether a command on the other dormant instance answered.
/// The held call is released before anything is asserted, so a failure
/// reports instead of leaving the call parked.
pub(super) fn editor_call_held_inside_the_plugin<Answer: Send + 'static>(
    state: &Arc<AppState>,
    calls: crate::state::HeldVendorCalls,
    editor_call: impl FnOnce(&AppState) -> Answer + Send + 'static,
) -> (bool, OtherInstanceAnswer, Answer) {
    let bound = std::time::Duration::from_secs(5);
    let caller_state = Arc::clone(state);
    let held_call = std::thread::spawn(move || editor_call(&caller_state));
    calls
        .entered
        .recv_timeout(bound)
        .expect("the held editor call must reach the plugin");

    let map_was_free = state.plugins.try_lock().is_ok();
    let other_state = Arc::clone(state);
    let (answered, answer) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = answered.send((
            crate::block_on_test(crate::commands::plugins::set_plugin_parameter(
                daw_core::PluginInstanceId("other".to_string()),
                1,
                0.25,
                &other_state,
            )),
            crate::commands::plugins::read_plugin_state_chunk("other", &other_state)
                .map_err(|error| error.to_string()),
        ));
    });
    let other_answer = answer.recv_timeout(bound).ok();

    drop(calls.release);
    let held_answer = held_call.join().expect("the held editor call must return");
    (map_was_free, other_answer, held_answer)
}

pub(super) fn assert_only_the_held_instance_was_held(
    map_was_free: bool,
    other_answer: OtherInstanceAnswer,
) {
    assert!(
        map_was_free,
        "an editor call on a dormant instance must not run under the plugin map lock"
    );
    assert_eq!(
        other_answer,
        Some((Ok(()), Ok(vec![7]))),
        "a command on another dormant instance must not wait for the held editor call"
    );
}

#[derive(Default)]
pub(super) struct DestroyTrackingUiHost {
    destroyed: Mutex<Vec<String>>,
}

impl DestroyTrackingUiHost {
    pub(super) fn destroyed_labels(&self) -> Vec<String> {
        self.destroyed.lock().expect("destroyed labels").clone()
    }
}

impl UiThread for DestroyTrackingUiHost {}

impl PluginWindowHost for DestroyTrackingUiHost {
    fn window_exists(&self, _label: &str) -> bool {
        false
    }

    fn create_editor_window(
        &self,
        _label: &str,
        _title: &str,
        _instance_id: &str,
    ) -> Result<Box<dyn PluginEditorWindow>, PluginWindowError> {
        Err(PluginWindowError::NoWindowServer)
    }

    fn destroy_window(&self, label: &str) {
        self.destroyed
            .lock()
            .expect("destroyed labels")
            .push(label.to_string());
    }

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}
