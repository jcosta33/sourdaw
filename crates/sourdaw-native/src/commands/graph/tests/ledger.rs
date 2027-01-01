#[path = "ledger/loop.rs"]
mod release_loop;

mod release;

use crate::commands::graph::device::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    admit_and_send, attached, batch, device_hold, knead_insert, map_bound_batch, map_unbound_batch,
    pan_step, registry_holding_a_bound_hosted_plugin, sample_pool, strip_with_device, track_strip,
};
use crate::commands::graph::wire::*;
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{
    AutomationEvent, AutomationTarget, AutomationWrite, DeviceParam, DeviceParamTarget, RampShape,
    AUTOMATION_QUEUE_CAPACITY, DEVICE_PARAM_QUEUE_CAPACITY,
};
use serde_json::json;
use serde_json::Value;

/// The RT-side automation queue holds eight pending writes per parameter
/// and drops the ninth with only a counter. The batch must refuse whole
/// instead: a ninth step on one parameter names the batch unrenderable.
#[test]
fn a_batch_with_nine_step_writes_on_one_parameter_refuses_whole() {
    let mut commands = vec![track_strip("t1")];
    for index in 0..=AUTOMATION_QUEUE_CAPACITY {
        commands.push(pan_step("t1", 0.1, 1.0 + index as f64));
    }
    let refusal = map_unbound_batch(
        &batch(Value::Array(commands)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("the ninth pending write on one parameter must refuse the batch");

    assert!(
        refusal.contains("automation-queue-capacity"),
        "the refusal must name the queue, got: {refusal}"
    );
    // The command past the capacity is the one named — creation is
    // commands[0], the writes follow.
    assert!(refusal.contains(&format!("commands[{}]", AUTOMATION_QUEUE_CAPACITY + 1)));
}

#[test]
fn a_batch_filling_one_parameters_queue_exactly_maps() {
    let mut commands = vec![track_strip("t1")];
    for index in 0..AUTOMATION_QUEUE_CAPACITY {
        commands.push(pan_step("t1", 0.1, 1.0 + index as f64));
    }

    map_unbound_batch(
        &batch(Value::Array(commands)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("exactly the queue's capacity must map");
}

/// The ledger is per parameter, not per batch: full queues on two strips,
/// on two parameters of one strip, and on a device queue beside them must
/// not pool into one count — and the write past the device window must
/// refuse on its own queue's law.
#[test]
fn queue_budgets_do_not_conflate_distinct_parameters_strips_or_devices() {
    let mut commands = vec![
        track_strip("t1"),
        track_strip("t2"),
        json!({ "kind": "insert-device", "trackId": "t1", "index": 0,
                "device": { "id": "d1", "type": "knead", "bypassed": false,
                            "parameterValues": {} } }),
    ];
    for index in 0..AUTOMATION_QUEUE_CAPACITY {
        let time = 1.0 + index as f64;
        commands.push(pan_step("t1", 0.1, time));
        commands.push(pan_step("t2", 0.1, time));
        // The fader carries the creation write (a replace holding one
        // slot), so capacity minus one steps still fit.
        if index + 1 < AUTOMATION_QUEUE_CAPACITY {
            commands.push(json!({ "kind": "write-parameter",
                "target": { "kind": "track-fader", "trackId": "t1" },
                "write": { "shape": "step", "value": 0.5, "time": time } }));
        }
    }
    for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
        commands.push(json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                        "parameterId": "shift_semitones" },
            "write": { "shape": "step", "value": 1.0, "time": 1.0 + index as f64 } }));
    }

    map_unbound_batch(
        &batch(Value::Array(commands.clone())),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("full-but-not-overflowing queues on distinct targets must map");

    commands.push(json!({ "kind": "write-device-parameter",
        "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                    "parameterId": "shift_semitones" },
        "write": { "shape": "step", "value": 1.0, "time": 99.0 } }));
    let refusal = map_unbound_batch(
        &batch(Value::Array(commands)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("the pending device write past the window must refuse the batch");
    assert!(refusal.contains("device-param-queue-capacity"));
}

/// The queue ledger survives the batch: what one accepted batch leaves
/// queued on a parameter counts against the next batch's budget — the
/// engine's queue is one queue, however many batches filled it — and a
/// locate releases exactly what the engine's own seek law drops.
#[test]
fn the_queue_ledger_carries_across_batches_and_a_locate_releases_it() {
    let mut registry = GraphRegistry::default();
    let mut fill = vec![track_strip("t1")];
    for index in 0..AUTOMATION_QUEUE_CAPACITY {
        fill.push(pan_step("t1", 0.1, 1.0 + index as f64));
    }
    map_unbound_batch(
        &batch(Value::Array(fill)),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("filling the queue in one batch maps");

    // The next batch sees the queue the last one filled — modelled
    // against an empty engine it would map, and the engine would drop it
    // render-side with only a counter.
    let mut working = registry.clone();
    let refusal = map_unbound_batch(
        &batch(json!([pan_step("t1", 0.2, 99.0)])),
        &mut working,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("the ninth cross-batch write on one parameter must refuse");
    assert!(
        refusal.contains("automation-queue-capacity"),
        "the refusal must name the queue, got: {refusal}"
    );

    // A locate drops every queued write stamped at or past its target
    // (`RampedParam::cancel_from`); the ledger mirrors it, so the write
    // behind the locate fits again.
    map_unbound_batch(
        &batch(json!([
            { "kind": "set-transport", "playing": true, "positionSeconds": 0.0 },
            pan_step("t1", 0.2, 1.0)
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("the locate releases the ledger for the write behind it");
}

fn device_step(track: &str, device: &str, value: f64, time: f64) -> Value {
    json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": track, "deviceId": device,
                        "parameterId": "shift_semitones" },
            "write": { "shape": "step", "value": value, "time": time } })
}

#[test]
fn device_hold_native_ledger_cancels_only_its_parameter_and_rolls_back_refusal() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 256);
    let mut fill = vec![track_strip("t1"), knead_insert("t1", "d1")];
    for index in 0..DEVICE_PARAM_QUEUE_CAPACITY {
        fill.push(json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                "parameterId": if index % 2 == 0 { "shift_semitones" } else { "retune_speed_ms" } },
            "write": { "shape": "step", "time": 1.0, "value": 0.25 } }));
    }
    admit_and_send(&mut registry, &mut renderer, Value::Array(fill), &samples).unwrap();
    let hold = device_hold("t1", "d1", "shift_semitones", 1.0);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([hold.clone()]),
        &samples,
    )
    .unwrap();
    let effect = registry.device("d1").unwrap().native_effect_id();
    assert_eq!(registry.device_param_pending()[&effect].len(), 32);
    assert!(registry.device_param_pending()[&effect]
        .iter()
        .all(|stamp| stamp.param == DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs)));
    let step = device_step("t1", "d1", 0.6, 1.0);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([step.clone()]),
        &samples,
    )
    .unwrap();
    let mut overflow = vec![hold.clone()];
    overflow.extend(std::iter::repeat_n(step.clone(), 33));
    let before = registry.batches_sent();
    assert!(admit_and_send(
        &mut registry,
        &mut renderer,
        Value::Array(overflow),
        &samples
    )
    .unwrap_err()
    .contains("device-param-queue-capacity"));
    assert_eq!(registry.batches_sent(), before);
    assert_eq!(registry.device_param_pending()[&effect].len(), 33);
    assert!(registry.device_param_pending()[&effect]
        .iter()
        .any(|stamp| stamp.param == DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones)));
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([hold.clone()]),
        &samples,
    )
    .unwrap();
    let b_step = json!({ "kind": "write-device-parameter",
        "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                    "parameterId": "retune_speed_ms" },
        "write": { "shape": "step", "time": 2.0, "value": 0.25 } });
    admit_and_send(
        &mut registry,
        &mut renderer,
        Value::Array(vec![b_step; 32]),
        &samples,
    )
    .unwrap();
    admit_and_send(&mut registry, &mut renderer, json!([hold]), &samples).unwrap();
    assert_eq!(
        registry.device_param_pending()[&effect].len(),
        64,
        "A Hold cannot release B headroom"
    );
    assert!(
        admit_and_send(&mut registry, &mut renderer, json!([step]), &samples)
            .unwrap_err()
            .contains("device-param-queue-capacity")
    );
    assert!(
        serde_json::from_value::<GraphBatchPayload>(json!({ "schemaVersion": 1,
            "commands": [{ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                            "parameterId": "shift_semitones" },
                "write": { "shape": "ramp-to", "value": 1, "startTime": 0, "landTime": 1 }
            }]
        }))
        .is_err()
    );
}

#[test]
fn device_hold_future_time_and_invalid_identity_preserve_the_whole_batch() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 128);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            track_strip("t1"), knead_insert("t1", "d1"),
            device_step("t1", "d1", 1.0, 0.5),
            device_step("t1", "d1", 2.0, 1.0),
            { "kind": "write-device-parameter",
              "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d1",
                          "parameterId": "retune_speed_ms" },
              "write": { "shape": "step", "time": 1, "value": 3 } }
        ]),
        &samples,
    )
    .unwrap();
    let effect = registry.device("d1").unwrap().native_effect_id();
    let hold = device_hold("t1", "d1", "shift_semitones", 0.75);
    for (track, device, parameter, time) in [
        ("wrong", "d1", "shift_semitones", 0.75),
        ("t1", "missing", "shift_semitones", 0.75),
        ("t1", "d1", "unknown", 0.75),
        ("t1", "d1", "shift_semitones", -1.0),
        ("t1", "d1", "shift_semitones", 1e20),
    ] {
        let before = registry.batches_sent();
        assert!(admit_and_send(
            &mut registry,
            &mut renderer,
            json!([hold.clone(), device_hold(track, device, parameter, time)]),
            &samples,
        )
        .is_err());
        assert_eq!(registry.device_param_pending()[&effect].len(), 3);
        assert_eq!(registry.batches_sent(), before);
    }
    admit_and_send(&mut registry, &mut renderer, json!([hold]), &samples).unwrap();
    let retained = &registry.device_param_pending()[&effect];
    assert_eq!(retained.len(), 2);
    assert_eq!(
        retained[0].param,
        DeviceParamTarget::Builtin(DeviceParam::ShiftSemitones)
    );
    assert_eq!(retained[0].at_frame, 24_000);
    assert_eq!(
        retained[1].param,
        DeviceParamTarget::Builtin(DeviceParam::RetuneSpeedMs)
    );
    assert_eq!(retained[1].at_frame, 48_000);
    for multiplier in [-1.0, f64::MAX] {
        assert!(admit_and_send(
            &mut registry,
            &mut renderer,
            json!([{ "kind": "set-strip-vca-multiplier", "trackId": "t1",
                     "multiplier": multiplier }]),
            &samples,
        )
        .is_err());
        assert_eq!(registry.strip("t1").unwrap().vca_multiplier(), 1.0);
    }
}

#[test]
fn device_hold_resolves_hosted_aliases_to_the_same_u32_queue_identity() {
    let mut registry = registry_holding_a_bound_hosted_plugin();
    let mapped = map_bound_batch(
        &batch(json!([
            { "kind": "write-device-parameter",
              "target": { "kind": "device-parameter", "trackId": "lead",
                          "deviceId": "d-plugin", "parameterId": "042" },
              "write": { "shape": "step", "time": 0.5, "value": 0.1 } },
            { "kind": "write-device-parameter",
              "target": { "kind": "device-parameter", "trackId": "lead",
                          "deviceId": "d-plugin", "parameterId": "42" },
              "write": { "shape": "step", "time": 1, "value": 0.2 } },
            { "kind": "write-device-parameter",
              "target": { "kind": "device-parameter", "trackId": "lead",
                          "deviceId": "d-plugin", "parameterId": "43" },
              "write": { "shape": "step", "time": 1, "value": 0.3 } },
            device_hold("lead", "d-plugin", "42", 0.75)
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached("inst-1", 1_007),
    )
    .unwrap();
    assert!(matches!(
        mapped.ops.last(),
        Some(GraphCommand::HoldDeviceParam {
            effect_id: 1_007,
            param: DeviceParamTarget::Hosted { id: 42 },
            at_frame: 36_000
        })
    ));
    let retained = &registry.device_param_pending()[&1_007];
    assert_eq!(retained.len(), 2);
    assert_eq!(retained[0].param, DeviceParamTarget::Hosted { id: 42 });
    assert_eq!(retained[0].at_frame, 24_000);
    assert_eq!(retained[1].param, DeviceParamTarget::Hosted { id: 43 });
    for parameter in ["knead", "4294967296"] {
        assert!(map_bound_batch(
            &batch(json!([device_hold("lead", "d-plugin", parameter, 0.0)])),
            &mut registry.clone(),
            &sample_pool(),
            48_000.0,
            &attached("inst-1", 1_007),
        )
        .is_err());
    }
}

#[test]
fn proof_registry_step_and_hold_share_exact_targets_and_queue_cancellation() {
    use daw_engine::timeline::{DeviceParamEvent, DeviceParamQueue};

    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(strip_with_device("d-proof", "proof", json!({}))),
        &mut registry,
        &samples,
        48_000.0,
    )
    .unwrap();
    let effect_id = registry.device("d-proof").unwrap().native_effect_id();
    let frequency = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
        builtin_named_parameter("eq_band0_freq", "d-proof").unwrap(),
    ));
    let ceiling = DeviceParamTarget::Builtin(DeviceParam::BuiltinNamed(
        builtin_named_parameter("lim_ceiling", "d-proof").unwrap(),
    ));
    let steps = batch(json!([
        {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"eq_band0_freq"},"write":{"shape":"step","value":400,"time":0.25}},
        {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"eq_band0_freq"},"write":{"shape":"step","value":800,"time":0.5}},
        {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"lim_ceiling"},"write":{"shape":"step","value":-6,"time":0.75}}
    ]));
    let mapped = map_unbound_batch(&steps, &mut registry, &samples, 48_000.0).unwrap();
    let writes = mapped
        .ops
        .iter()
        .map(|op| match op {
            GraphCommand::AutomateDeviceParam {
                effect_id: mapped_effect,
                param,
                value,
                at_frame,
            } => {
                assert_eq!(*mapped_effect, effect_id);
                (*param, *value, *at_frame)
            }
            _ => panic!("Proof Step must map to an exact scheduled parameter"),
        })
        .collect::<Vec<_>>();
    assert_eq!(
        writes,
        vec![
            (frequency, 400.0, 12_000),
            (frequency, 800.0, 24_000),
            (ceiling, -6.0, 36_000),
        ]
    );
    let mut engine_queue = DeviceParamQueue::new();
    for (param, value, at_frame) in writes {
        assert!(engine_queue.schedule(DeviceParamEvent {
            param,
            value,
            at_frame,
        }));
    }
    assert_eq!(
        registry.device_param_pending()[&effect_id]
            .iter()
            .map(|stamp| (stamp.param, stamp.at_frame))
            .collect::<Vec<_>>(),
        vec![(frequency, 12_000), (frequency, 24_000), (ceiling, 36_000)]
    );

    // Hold carries no value: cancel its tail while retaining earlier
    // frequency and later ceiling, then admit the replacement separately.
    let hold = device_hold("t1", "d-proof", "eq_band0_freq", 0.5);
    let mapped = map_unbound_batch(
        &batch(json!([
            hold,
            {"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-proof","parameterId":"eq_band0_freq"},"write":{"shape":"step","value":1000,"time":0.625}}
        ])),
        &mut registry,
        &samples,
        48_000.0,
    )
    .unwrap();
    assert!(matches!(
        mapped.ops.as_slice(),
        [GraphCommand::HoldDeviceParam { effect_id: held_effect, param: held_param, at_frame: 24_000 },
         GraphCommand::AutomateDeviceParam { effect_id: written_effect, param: written_param, value: 1000.0, at_frame: 30_000 }]
            if *held_effect == effect_id && *written_effect == effect_id
                && *held_param == frequency && *written_param == frequency
    ));
    for op in &mapped.ops {
        match op {
            GraphCommand::HoldDeviceParam {
                param, at_frame, ..
            } => {
                engine_queue.hold(*param, *at_frame);
            }
            GraphCommand::AutomateDeviceParam {
                param,
                value,
                at_frame,
                ..
            } => {
                assert!(engine_queue.schedule(DeviceParamEvent {
                    param: *param,
                    value: *value,
                    at_frame: *at_frame,
                }));
            }
            _ => panic!("expected the mapped Proof Hold or replacement Step"),
        }
    }
    let mut due = Vec::new();
    while let Some(event) = engine_queue.pop_due(36_000) {
        due.push((event.param, event.value, event.at_frame));
    }
    assert_eq!(
        due,
        vec![
            (frequency, 400.0, 12_000),
            (frequency, 1000.0, 30_000),
            (ceiling, -6.0, 36_000),
        ],
        "the mapped Hold must cancel the same tail in the real engine queue"
    );
    let retained = registry.device_param_pending()[&effect_id]
        .iter()
        .map(|stamp| (stamp.param, stamp.at_frame))
        .collect::<Vec<_>>();
    assert_eq!(
        retained,
        vec![(frequency, 12_000), (ceiling, 36_000), (frequency, 30_000)]
    );

    for (parameter, time) in [
        ("unknown_proof", 0.5),
        ("eq_band0_freq", -1.0),
        ("eq_band0_freq", 1e20),
    ] {
        let before = registry.batches_sent();
        let refused = batch(json!([
            device_hold("t1", "d-proof", "eq_band0_freq", 0.0),
            device_hold("t1", "d-proof", parameter, time)
        ]));
        assert!(map_unbound_batch(&refused, &mut registry, &samples, 48_000.0).is_err());
        assert_eq!(registry.batches_sent(), before);
        assert_eq!(
            registry.device_param_pending()[&effect_id]
                .iter()
                .map(|stamp| (stamp.param, stamp.at_frame))
                .collect::<Vec<_>>(),
            retained,
            "a later invalid Hold must not publish the earlier cancellation"
        );
    }
}

#[test]
fn admitted_ramp_witness_survives_queue_release_until_topology_reset() {
    use daw_engine::scheduler::GraphProgressSnapshot;

    let mut registry = GraphRegistry::default();
    let mut budgets = registry.seed_queue_budgets();
    budgets
        .charge_automation(
            AutomationTarget::TrackGain(1),
            &AutomationWrite::Append(AutomationEvent {
                at_frame: 0,
                duration_frames: 0,
                value: 0.5,
                shape: RampShape::Step,
            }),
        )
        .unwrap();
    assert!(!budgets.has_admitted_ramp);
    budgets
        .charge_automation(
            AutomationTarget::TrackGain(1),
            &AutomationWrite::Append(AutomationEvent {
                at_frame: 10,
                duration_frames: 100,
                value: 0.25,
                shape: RampShape::Linear,
            }),
        )
        .unwrap();
    assert!(budgets.has_admitted_ramp);
    registry.commit_queue_budgets(budgets);
    registry.release_landed(GraphProgressSnapshot {
        batches_applied: 1,
        playhead_frame: 11,
        ..GraphProgressSnapshot::default()
    });
    assert!(registry.automation_pending().is_empty());
    assert!(registry.has_admitted_ramp());
    registry.take_topology_down();
    assert!(!registry.has_admitted_ramp());
}
