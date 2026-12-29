use crate::commands::graph::device::*;
use crate::commands::graph::registry::*;
use crate::state::AppState;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand};
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use super::batches::{IMMEDIATE_PARAM_EFFECT_ID, MIDI_DEVICE_EFFECT_ID, batch, map_bound_batch, sample_pool, strip_state};


/// A registry holding one contributing track strip carrying one built-in.
pub(in crate::commands::graph::tests) fn registry_with_builtin_device(
    track_id: &str,
    device_id: &str,
    builtin: BuiltinEffectType,
) -> GraphRegistry {
    let mut registry = GraphRegistry::default();
    registry.strips.insert(
        track_id.to_string(),
        StripEntry {
            native_id: 1,
            kind: StripKind::Track,
            vca_multiplier: 1.0,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            contributes_audio: true,
            device_ids: vec![device_id.to_string()],
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    registry.devices.insert(
        device_id.to_string(),
        DeviceEntry {
            native_effect_id: IMMEDIATE_PARAM_EFFECT_ID,
            strip_id: track_id.to_string(),
            origin: DeviceOrigin::Builtin(builtin),
            scoring_telemetry: None,
            fermenter_telemetry: None,
        },
    );
    registry
}


/// A registry holding one track strip carrying one hosted device.
pub(in crate::commands::graph::tests) fn registry_with_hosted_device(track_id: &str, device_id: &str) -> GraphRegistry {
    let mut registry = GraphRegistry::default();
    registry.strips.insert(
        track_id.to_string(),
        StripEntry {
            native_id: 1,
            kind: StripKind::Track,
            vca_multiplier: 1.0,
            soloed: false,
            solo_safe: false,
            vca_id: None,
            contributes_audio: true,
            device_ids: vec![device_id.to_string()],
            clips: Arc::new(Vec::new()),
            send_bus_ids: Vec::new(),
            output: StripOutput::Master,
        },
    );
    registry.devices.insert(
        device_id.to_string(),
        DeviceEntry {
            native_effect_id: MIDI_DEVICE_EFFECT_ID,
            strip_id: track_id.to_string(),
            origin: DeviceOrigin::Hosted,
            scoring_telemetry: None,
            fermenter_telemetry: None,
        },
    );
    registry
}


/// One strip carrying one hosted plugin device, parameterised on the two
/// things the binding law turns on.
pub(in crate::commands::graph::tests) fn hosted_plugin_strip(contributes_audio: bool, bypassed: bool) -> Value {
    json!([{
        "kind": "create-track-strip",
        "trackId": "lead",
        "name": "Lead",
        "state": strip_state(0.8),
        "devices": [
            { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": bypassed,
              "parameterValues": {},
              "externalPluginId": "com.fabfilter.proq", "externalInstanceId": "inst-1" }
        ],
        "honorMuted": true,
        "contributesAudio": contributes_audio
    }])
}


/// One attached hosted plugin instance, at the engine plugin id the load
/// reserved for it, splicing as a plain effect — the category every
/// existing binding test is about.
pub(in crate::commands::graph::tests) fn attached(instance_id: &str, engine_plugin_id: usize) -> HashMap<String, EngineOwnedDevice> {
    attached_as(instance_id, engine_plugin_id, DeviceKind::Effect)
}


/// The same attachment, at a chosen chain-splice kind — for the tests that
/// are specifically about an instrument binding as a generator.
pub(in crate::commands::graph::tests) fn attached_as(
    instance_id: &str,
    engine_plugin_id: usize,
    chain_kind: DeviceKind,
) -> HashMap<String, EngineOwnedDevice> {
    HashMap::from([(
        instance_id.to_string(),
        EngineOwnedDevice {
            engine_plugin_id,
            chain_kind,
        },
    )])
}


pub(in crate::commands::graph::tests) fn inserted_effect_ids(ops: &[GraphCommand]) -> Vec<usize> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::InsertTrackDevice { entry, .. }
            | GraphCommand::InsertBusDevice { entry, .. } => Some(entry.effect_id),
            _ => None,
        })
        .collect()
}


/// A state whose engine holds one hosted instance, as a load records it.
pub(in crate::commands::graph::tests) fn state_attaching(instance_id: &str, engine_plugin_id: usize, kind: DeviceKind) -> AppState {
    let state = AppState::default();
    let runtime: daw_plugin_host::HostedRuntime =
        daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
            "Pro-Q Fixture",
            vec![],
            false,
        )
        .into();
    state.engine_plugins.lock().unwrap().insert(
        instance_id.to_string(),
        crate::state::EnginePluginInstanceData {
            engine_plugin_id,
            runtime: Arc::new(crate::host::native_bridge::SharedHostedPlugin::new(runtime)),
            name: "Pro-Q Fixture".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: kind,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );
    state
}


/// A strip carrying one bound hosted plugin, ready to be written at.
pub(in crate::commands::graph::tests) fn registry_holding_a_bound_hosted_plugin() -> GraphRegistry {
    let mut registry = GraphRegistry::default();
    map_bound_batch(
        &batch(hosted_plugin_strip(true, false)),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .expect("the strip binds");
    registry
}
