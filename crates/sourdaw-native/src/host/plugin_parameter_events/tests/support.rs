//! Shared parameter-event test fixtures.

use super::*;

/// Both hints are process-wide, so any test that pushes an event or arms a
/// flush raises one for every test running beside it. Every test below that
/// pushes, arms, or drives a tick takes this first, which serialises against
/// the other hint users and starts from a clean slate, so a hint left raised
/// by whichever test ran before cannot stand in for the one this test is
/// about.
pub(super) fn hint_guard() -> std::sync::MutexGuard<'static, ()> {
    crate::host::hint_test_support::guard()
}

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

pub(super) fn fixture_wrapper() -> ClapWrapper {
    ClapWrapper::new_engine_owned_command_fixture("Drain Fixture", Vec::new(), false)
}

/// One engine-owned instance in a real map, with its own parameter queue
/// reachable the way the drain reaches it. Returns the map, the queue, and
/// the runtime, so a test can push edits or take the instance out of service.
pub(super) fn instance_map(
    wrapper: ClapWrapper,
) -> (
    EnginePlugins,
    Arc<PluginParameterEventQueue>,
    Arc<SharedHostedPlugin>,
) {
    let queue = wrapper.parameter_event_queue();
    let runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
    let mut map = HashMap::new();
    map.insert(
        "inst-1".to_string(),
        EnginePluginInstanceData {
            engine_plugin_id: 11,
            runtime: Arc::clone(&runtime),
            name: "Drain Fixture".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: Some(Arc::clone(&queue)),
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );

    (Arc::new(Mutex::new(map)), queue, runtime)
}

pub(super) fn tick(engine_plugins: &EnginePlugins, sink: &RecordingEventSink) {
    run_tick(
        engine_plugins,
        &CommandPlugins::default(),
        &mut OpenGestures::new(),
        sink,
    );
}
