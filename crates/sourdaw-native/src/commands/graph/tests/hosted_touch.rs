use super::support::{attached, batch, hosted_plugin_strip, sample_pool, send_mapped};
use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::apply_graph_commands;
use crate::commands::graph::device::{AttachedCrumbs, HostedInstances};
use crate::commands::graph::ledger::DeviceParamStamp;
use crate::commands::graph::mapping::map_batch;
use crate::commands::graph::registry::GraphRegistry;
use crate::commands::graph::wire::GraphCommandPayload;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::hosted_parameter_touch;
use crate::commands::levain::LevainBankStore;
use crate::state::AppState;
use daw_engine::offline::OfflineRenderer;
use daw_engine::plugin_slot::NativePlugin;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::DeviceParamTarget;
use daw_engine::transport_map::{TempoMap, TimeSignatureMap, TransportMaps};
use serde_json::{json, Value};

#[test]
fn live_graph_command_future_is_send_without_polling() {
    fn require_send<T: Send>(future: T) {
        drop(future);
    }

    let state = AppState::default();
    let crumbs = CrumbsState::default();
    require_send(apply_graph_commands(Value::Null, &state, &crumbs));
}

struct HostedTouchProbe;

impl NativePlugin for HostedTouchProbe {
    fn process_audio(&mut self, _: &mut [f32], _: &mut [f32], _: usize) {}
    fn parameter_event_generation(&self) -> Option<u64> {
        Some(55)
    }
    fn acquire_parameter_on_audio_thread(&mut self, _: u32, _: f64) -> bool {
        true
    }
    fn write_live_parameter_on_audio_thread(&mut self, _: u32, _: f64) -> bool {
        true
    }
    fn apply_parameter_on_audio_thread(&mut self, _: u32, _: f64, _: u32) -> bool {
        true
    }
    fn name(&self) -> &str {
        "Hosted Touch admission fixture"
    }
    fn as_any(&self) -> &dyn std::any::Any {
        self
    }
    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}

fn hosted() -> HostedInstances {
    let mut hosted = HostedInstances::engine(attached("inst-1", 1_007));
    let instance = hosted
        .instances
        .get_mut("inst-1")
        .expect("fixture instance");
    instance.touch_generation = Some(55);
    instance.touch_parameters = vec![4, 8];
    hosted
}

fn step(parameter: u32) -> Value {
    json!({ "kind": "write-device-parameter", "target": {
        "kind": "device-parameter", "trackId": "lead", "deviceId": "d-plugin", "parameterId": parameter.to_string()
    }, "write": { "shape": "step", "time": 10.0, "value": 0.3 } })
}

fn touch(operation: &str, gesture: u64) -> Value {
    let mut command = json!({ "kind": "hosted-parameter-touch", "target": {
        "kind": "device-parameter", "trackId": "lead", "deviceId": "d-plugin", "parameterId": "4"
    }, "instanceId": "inst-1", "generation": 55, "gesture": gesture, "operation": operation });
    if operation != "release" {
        command["value"] = json!(0.7);
    }
    command
}

fn admit(
    registry: &mut GraphRegistry,
    renderer: &mut OfflineRenderer,
    commands: Value,
) -> Result<(), GraphRefusal> {
    let payload = batch(commands);
    let mut working = registry.clone();
    let mapped = map_batch(
        &payload,
        &mut working,
        &sample_pool(),
        48_000.0,
        &mut hosted(),
        &mut AttachedCrumbs::default(),
        &mut LevainBankStore::default(),
    )?;
    let receipts = hosted_parameter_touch::collect_receipts(
        payload.commands.iter().filter_map(|command| match command {
            GraphCommandPayload::HostedParameterTouch { touch, .. } => Some(touch),
            _ => None,
        }),
        &mapped.ops,
        working.batches_sent(),
        working.engine_incarnation().as_deref(),
    )?;
    working.record_hosted_touch_receipts(&receipts);
    send_mapped(renderer, mapped.ops);
    *registry = working;
    Ok(())
}

fn prepared() -> (GraphRegistry, OfflineRenderer) {
    let mut renderer = OfflineRenderer::new(48_000.0, 256);
    renderer
        .push(GraphCommand::AddPlugin(
            1_007,
            Box::new(HostedTouchProbe),
            None,
        ))
        .unwrap();
    renderer
        .push(GraphCommand::SetTransportMaps(Box::new(TransportMaps {
            tempo: TempoMap::flat(120.0, 48_000.0).unwrap(),
            time_signature: TimeSignatureMap::flat(4, 4).unwrap(),
            sample_rate: 48_000.0,
        })))
        .unwrap();
    renderer
        .push(GraphCommand::SetTransportPlayback {
            is_playing: true,
            song_pos_seconds: 0.0,
        })
        .unwrap();
    let mut registry = GraphRegistry::default();
    admit(
        &mut registry,
        &mut renderer,
        hosted_plugin_strip(true, false),
    )
    .unwrap();
    renderer.render(1);
    (registry, renderer)
}

#[test]
fn callback_acquire_and_release_free_only_the_selected_tail_for_immediate_fresh_admission() {
    let (mut registry, mut renderer) = prepared();
    let fill: Vec<_> = (0..64)
        .map(|index| step(if index % 2 == 0 { 4 } else { 8 }))
        .collect();
    admit(&mut registry, &mut renderer, Value::Array(fill)).unwrap();
    assert_eq!(registry.device_param_pending()[&1_007].len(), 64);
    admit(&mut registry, &mut renderer, json!([touch("acquire", 1)])).unwrap();
    renderer.render(1);
    registry.reconcile_hosted_touch_receipts();
    assert_eq!(registry.device_param_pending()[&1_007].len(), 32);
    assert!(registry.device_param_pending()[&1_007]
        .iter()
        .all(|stamp| stamp.param == DeviceParamTarget::Hosted { id: 8 }));
    let neighbors: Vec<_> = registry.device_param_pending()[&1_007]
        .iter()
        .map(|stamp| (stamp.at_frame, stamp.admitted_batch))
        .collect();
    // A pump already in flight may still fill this held target's queue.
    admit(
        &mut registry,
        &mut renderer,
        Value::Array(vec![step(4); 32]),
    )
    .unwrap();
    admit(&mut registry, &mut renderer, json!([touch("release", 1)])).unwrap();
    renderer.render(1);
    registry.reconcile_hosted_touch_receipts();
    assert_eq!(registry.device_param_pending()[&1_007].len(), 32);
    assert_eq!(
        registry.device_param_pending()[&1_007]
            .iter()
            .map(|stamp| (stamp.at_frame, stamp.admitted_batch))
            .collect::<Vec<_>>(),
        neighbors
    );
    admit(
        &mut registry,
        &mut renderer,
        Value::Array(vec![step(4); 32]),
    )
    .expect("fresh selected projection fits immediately");
    assert_eq!(registry.device_param_pending()[&1_007].len(), 64);
}

#[test]
fn an_older_acquire_observation_cannot_clear_a_newer_admission_fence() {
    let (mut registry, mut renderer) = prepared();
    admit(&mut registry, &mut renderer, json!([step(4), step(8)])).unwrap();
    admit(&mut registry, &mut renderer, json!([touch("acquire", 1)])).unwrap();
    renderer.render(1);
    // Delay observation until a later ordinary pump has been admitted.
    admit(&mut registry, &mut renderer, json!([step(4)])).unwrap();
    let newer_fence = registry.batches_sent();
    registry.reconcile_hosted_touch_receipts();
    let stamps = &registry.device_param_pending()[&1_007];
    assert_eq!(stamps.len(), 2);
    assert!(stamps
        .iter()
        .any(|stamp| stamp.param == DeviceParamTarget::Hosted { id: 4 }
            && stamp.admitted_batch == newer_fence));
    assert!(stamps
        .iter()
        .any(|stamp| stamp.param == DeviceParamTarget::Hosted { id: 8 }));
    assert!(registry.pending_hosted_touch_receipts().is_empty());
}

#[test]
fn a_matching_terminal_reaches_the_callback_after_rescan_removes_the_parameter() {
    let (mut registry, mut renderer) = prepared();
    admit(&mut registry, &mut renderer, json!([touch("acquire", 1)])).unwrap();
    renderer.render(1);
    registry.reconcile_hosted_touch_receipts();
    let mut rescanned = hosted();
    rescanned
        .instances
        .get_mut("inst-1")
        .unwrap()
        .touch_parameters
        .clear();
    let payload = batch(json!([touch("release", 1)]));
    let mapped = map_batch(
        &payload,
        &mut registry,
        &sample_pool(),
        48_000.0,
        &mut rescanned,
        &mut AttachedCrumbs::default(),
        &mut LevainBankStore::default(),
    )
    .unwrap();
    let pending = hosted_parameter_touch::collect_receipts(
        payload.commands.iter().filter_map(|command| match command {
            GraphCommandPayload::HostedParameterTouch { touch, .. } => Some(touch),
            _ => None,
        }),
        &mapped.ops,
        registry.batches_sent(),
        registry.engine_incarnation().as_deref(),
    )
    .unwrap();
    send_mapped(&mut renderer, mapped.ops);
    renderer.render(1);
    assert_eq!(
        pending[0].receipt.read().expect("release callback").refusal,
        None
    );
}

#[test]
fn replacing_the_handle_after_admission_withdraws_receipt_authority_and_preserves_the_new_ledger() {
    let (mut registry, mut renderer) = prepared();
    admit(&mut registry, &mut renderer, json!([touch("acquire", 1)])).unwrap();
    let admitted_incarnation = registry.engine_incarnation();
    let pending = registry.pending_hosted_touch_receipts().to_vec();
    renderer.render(1);
    let mut replies = block_on_test(hosted_parameter_touch::observe_receipts(pending));
    assert_eq!(
        serde_json::to_value(&replies).unwrap()[0]["disposition"],
        "applied"
    );
    registry.reset_for_engine_restart();
    assert_ne!(registry.engine_incarnation(), admitted_incarnation);
    let mut budgets = registry.seed_queue_budgets();
    budgets.device_params.insert(
        1_007,
        vec![DeviceParamStamp {
            param: DeviceParamTarget::Hosted { id: 4 },
            at_frame: 48_000,
            admitted_batch: 1,
            landed_wraps: None,
        }],
    );
    registry.commit_queue_budgets(budgets);
    registry.finish_hosted_touch_receipts(admitted_incarnation.as_deref(), &mut replies);
    assert_eq!(
        serde_json::to_value(&replies).unwrap()[0]["disposition"],
        "unobserved"
    );
    assert_eq!(registry.device_param_pending()[&1_007].len(), 1);
    assert_eq!(registry.device_param_pending()[&1_007][0].admitted_batch, 1);
}
