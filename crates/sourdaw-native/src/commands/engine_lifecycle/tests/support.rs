//! Shared engine lifecycle fixtures: capture engines, slot state and retired
//! engine-owned plugins.

use std::sync::Arc;

use daw_engine::engine_events::StreamErrorKind;
use daw_engine::scheduler::GraphCommand;
use daw_plugin_host::ClapWrapper;

use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::PluginWindowHost;
use crate::state::{AppState, EnginePluginInstanceData};

use super::super::{retire_native_engine, RetireNativeEngineResult};

/// Put a capture engine in the slot. Filling it first is what keeps the
/// lazy bootstrap in `apply_graph_commands` from opening a real device.
pub(super) fn fill_slot_with_capture_engine(state: &AppState) -> rtrb::Consumer<GraphCommand> {
    let (engine, commands, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    commands
}

/// Tell the engine in the slot its render callback has stopped, the way a
/// lost headset does.
pub(super) fn stall_the_engine_in_the_slot(state: &AppState) {
    state
        .engine
        .lock()
        .expect("the engine slot is readable")
        .as_ref()
        .expect("the slot holds an engine to stall")
        .mark_render_stalled(Some(StreamErrorKind::DeviceChanged));
}

pub(super) fn slot_holds_an_engine(state: &AppState) -> bool {
    state
        .engine
        .lock()
        .expect("the engine slot is readable")
        .is_some()
}

pub(super) fn engine_owned_runtime(name: &str) -> Arc<SharedHostedPlugin> {
    Arc::new(SharedHostedPlugin::new(
        ClapWrapper::new_engine_owned_command_fixture(name, Vec::new(), false).into(),
    ))
}

pub(super) fn insert_engine_owned_plugin(
    state: &AppState,
    instance_id: &str,
    runtime: Arc<SharedHostedPlugin>,
) {
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .insert(
            instance_id.to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 41,
                runtime,
                name: "Retire Fixture".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: daw_engine::timeline::DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
}

pub(super) fn retired_runtime_count(state: &AppState) -> usize {
    state
        .retired_engine_plugins
        .lock()
        .expect("retirement lock")
        .len()
}

pub(super) fn retire(
    state: &AppState,
    crumbs: &CrumbsState,
    windows_host: &dyn PluginWindowHost,
) -> RetireNativeEngineResult {
    block_on_test(retire_native_engine(state, crumbs, windows_host))
}
