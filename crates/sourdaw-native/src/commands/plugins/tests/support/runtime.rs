use super::params::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::state::AppState;
use crate::state::EnginePluginInstanceData;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::ClapWrapper;
use std::sync::Arc;
use std::sync::Mutex;

pub(crate) fn insert_engine_owned_fixture(
    state: &AppState,
    instance_id: &str,
    state_bytes: Vec<u8>,
) {
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Engine Owned Fixture", state_bytes, true);
    wrapper.set_engine_owned_command_fixture_parameters(vec![plugin_parameter(7, 0.25)]);
    insert_engine_owned_wrapper(state, instance_id, wrapper);
}

pub(crate) fn insert_engine_owned_wrapper(
    state: &AppState,
    instance_id: &str,
    wrapper: ClapWrapper,
) {
    let parameters = wrapper.get_parameters();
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
            parameters,
            has_gui: true,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );
}

pub(crate) fn engine_fixture_runtime(
    state: &AppState,
    instance_id: &str,
) -> Arc<SharedHostedPlugin> {
    let engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    Arc::clone(
        &engine_plugins
            .get(instance_id)
            .expect("engine fixture should exist")
            .runtime,
    )
}

/// Panic on another thread while it holds `lock`, which poisons it.
pub(crate) fn poison<Value: Send>(lock: &Mutex<Value>) {
    std::thread::scope(|scope| {
        let poisoner = scope.spawn(|| {
            let _guard = lock.lock().expect("the lock is free to poison");
            panic!("poisoning the lock on purpose");
        });
        assert!(poisoner.join().is_err());
    });
    assert!(lock.is_poisoned());
}
