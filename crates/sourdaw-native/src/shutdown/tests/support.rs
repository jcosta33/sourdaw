use super::*;

/// Records what the stores held at `destroy_window` time.
///
/// Both readings are order guards: the sweep empties the retirement vec and
/// the teardown pass empties the live store, so a cascade that ran either
/// before closing editors would record 0 for it here.
pub(super) struct OrderRecordingHost {
    state: Arc<AppState>,
    pub(super) retired_at_destroy: AtomicUsize,
    pub(super) live_engine_plugins_at_destroy: AtomicUsize,
    pub(super) destroyed: Mutex<Vec<String>>,
}

/// The default: this fake has no thread of its own, so editor calls run on
/// whichever thread the cascade is already on.
impl crate::host::ui_thread::UiThread for OrderRecordingHost {}

impl PluginWindowHost for OrderRecordingHost {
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

    fn destroy_window(&self, label: &str) {
        let retired = self
            .state
            .retired_engine_plugins
            .lock()
            .expect("retirement lock should be available")
            .len();
        self.retired_at_destroy.store(retired, Ordering::SeqCst);
        let live_engine_plugins = self
            .state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .len();
        self.live_engine_plugins_at_destroy
            .store(live_engine_plugins, Ordering::SeqCst);
        self.destroyed
            .lock()
            .expect("destroyed lock should be available")
            .push(label.to_string());
    }

    fn hide_window(&self, _label: &str) {}

    fn show_window(&self, _label: &str) {}
}

pub(super) fn order_recording_host(state: &Arc<AppState>) -> OrderRecordingHost {
    OrderRecordingHost {
        state: Arc::clone(state),
        retired_at_destroy: AtomicUsize::new(usize::MAX),
        live_engine_plugins_at_destroy: AtomicUsize::new(usize::MAX),
        destroyed: Mutex::new(Vec::new()),
    }
}

fn live_runtime(name: &str) -> Arc<SharedHostedPlugin> {
    Arc::new(SharedHostedPlugin::new(
        daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(name, Vec::new(), true)
            .into(),
    ))
}

/// Put a live engine-owned instance in the store and hand back its
/// processing gate.
///
/// The gate is the teardown witness: the fixture starts in the processing
/// state, and nothing but the wrapper's own termination sequence — reached
/// only by dropping the runtime — takes it out of one while no audio thread
/// is running.
pub(super) fn insert_live_engine_plugin(
    state: &AppState,
    instance_id: &str,
) -> Arc<ProcessingGate> {
    let runtime = live_runtime("Live Fixture");
    let processing = runtime.processing_gate();
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available")
        .insert(
            instance_id.to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 41,
                runtime,
                name: "Live Fixture".to_string(),
                parameters: Vec::new(),
                has_gui: true,
                chain_kind: DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
    processing
}

pub(super) fn insert_command_owned_plugin(state: &AppState, instance_id: &str) {
    state
        .plugins
        .lock()
        .expect("plugins lock should be available")
        .insert(
            instance_id.to_string(),
            crate::state::PluginInstanceData::dormant_fixture(
                daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                    "Command Fixture",
                    Vec::new(),
                    false,
                )
                .into(),
            ),
        );
}

/// A second owner of a live instance's runtime, standing in for the
/// scheduler slot or a watcher thread.
pub(super) fn engine_runtime(state: &AppState, instance_id: &str) -> Arc<SharedHostedPlugin> {
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available")
        .get(instance_id)
        .map(|instance| Arc::clone(&instance.runtime))
        .expect("the fixture instance should be in the store")
}

pub(super) fn retirement_vec_holds(state: &AppState, runtime: &Arc<SharedHostedPlugin>) -> bool {
    state
        .retired_engine_plugins
        .lock()
        .expect("retirement lock should be available")
        .iter()
        .any(|retired| Arc::ptr_eq(retired, runtime))
}

pub(super) fn engine_plugin_count(state: &AppState) -> usize {
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available")
        .len()
}

pub(super) fn retire_a_runtime(state: &AppState) {
    state
        .retired_engine_plugins
        .lock()
        .expect("retirement lock should be available")
        .push(Arc::new(
            crate::host::native_bridge::SharedHostedPlugin::new(
                daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
                    "Retired Fixture",
                    Vec::new(),
                    false,
                )
                .into(),
            ),
        ));
}
