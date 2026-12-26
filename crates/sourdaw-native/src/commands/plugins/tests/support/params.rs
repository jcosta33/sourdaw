use super::super::super::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::state::EnginePluginInstanceData;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::ClapWrapper;
use std::collections::HashMap;
use std::sync::Arc;

pub(crate) fn plugin_parameter(id: u32, value: f64) -> PluginParameter {
    PluginParameter {
        id,
        name: format!("Param {id}"),
        value,
        default_value: 0.0,
        min_value: 0.0,
        max_value: 1.0,
        unit: None,
        is_automatable: true,
        display_text: None,
        step_count: 0,
        is_list: false,
        is_read_only: false,
    }
}

pub(crate) fn parameter_with_text(id: u32, value: f64, text: &str) -> PluginParameter {
    let mut parameter = plugin_parameter(id, value);
    parameter.display_text = Some(text.to_string());
    parameter
}

pub(crate) fn texts_of(parameters: &[PluginParameter]) -> Vec<Option<&str>> {
    parameters
        .iter()
        .map(|parameter| parameter.display_text.as_deref())
        .collect()
}

/// Replace the record under an instance id with a fresh runtime — exactly
/// as an unload followed by a reload of the same id does — for a caller
/// already inside the map's critical section. The interleaving tests
/// install the replacement under one held lock so no racing command can
/// observe the id absent or half-replaced.
pub(crate) fn reload_engine_owned_record(
    engine_plugins: &mut HashMap<String, EnginePluginInstanceData>,
    instance_id: &str,
    replacement: EnginePluginInstanceData,
) {
    engine_plugins.remove(instance_id);
    engine_plugins.insert(instance_id.to_string(), replacement);
}

/// Build the record [`reload_engine_owned_record`] installs. Kept separate
/// from the swap so the swap is exactly two map operations under the held
/// lock, and so a choreography can place this real construction work
/// deliberately on one side of a gate rather than paying it inside the
/// critical section.
pub(crate) fn reloaded_engine_owned_record(parameter_value: f64) -> EnginePluginInstanceData {
    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Reloaded Fixture", Vec::new(), true);
    wrapper.set_engine_owned_command_fixture_parameters(vec![plugin_parameter(7, parameter_value)]);
    let parameters = wrapper.get_parameters();
    EnginePluginInstanceData {
        engine_plugin_id: 18,
        runtime: Arc::new(SharedHostedPlugin::new(wrapper.into())),
        name: "Reloaded Fixture".to_string(),
        parameters,
        has_gui: true,
        chain_kind: DeviceKind::Effect,
        parameter_events: None,
        load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
    }
}
