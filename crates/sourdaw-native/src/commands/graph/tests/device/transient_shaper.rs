use crate::commands::graph::device::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::{
    builtin_param_writes, inserted_chain_kinds, render_builtin_clip,
};
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, sample_pool, strip_with_device,
};
use crate::commands::levain::LevainBankStore;
use daw_engine::scheduler::{BuiltinEffectType, GraphCommand, PluginCore};
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use std::collections::HashMap;

#[test]
fn transient_shaper_serde_mapper_registers_an_effect_and_renders_the_shared_scalar() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device(
            "d-shaper",
            "transient-shaper",
            json!({"attackGain":1.5,"sustainGain":0.25}),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .unwrap();
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddDetachedEffect(_, PluginCore::TransientShaper(_), None)
    )));
    assert_eq!(inserted_chain_kinds(&mapped.ops), vec![DeviceKind::Effect]);
    assert!(builtin_param_writes(&mapped.ops).is_empty());
    let material = vec![0.5; 48_000];
    let unity = render_builtin_clip("transient-shaper", "d-shaper", json!({}), material.clone());
    let shaped = render_builtin_clip(
        "transient-shaper",
        "d-shaper",
        json!({"attackGain":1.5,"sustainGain":0.25}),
        material,
    );
    let mut oracle = daw_dsp::toaster::transient::TransientShaper::new(48_000.0);
    oracle.set_attack(1.5);
    oracle.set_sustain(0.25);
    for (dry, frame) in unity
        .as_chunks::<2>()
        .0
        .iter()
        .zip(shaped.as_chunks::<2>().0.iter())
    {
        assert_eq!(dry, &[0.5, 0.5]);
        let expected = oracle.process(0.5);
        assert_eq!(frame, &[expected, expected]);
    }
    assert_ne!(unity, shaped);
}

#[test]
fn transient_shaper_f64_clamps_before_narrowing_on_all_wire_routes() {
    for value in [f64::MAX, -f64::MAX] {
        let expected = if value > 0.0 { 2.0 } else { 0.0 };
        for device_type in ["transient-shaper", "TRANSIENT-SHAPER"] {
            let rendered = render_builtin_clip(
                device_type,
                "d-shaper",
                json!({"attackGain":value,"sustainGain":value}),
                vec![0.5; 48_000],
            );
            assert!(rendered.iter().all(|sample| *sample == expected * 0.5));
        }
        let values = HashMap::from([("attackGain".to_string(), value)]);
        assert_eq!(
            immediate_device_parameters(BuiltinEffectType::TransientShaper, &values, "d-shaper")
                .unwrap()[0]
                .1,
            expected
        );
        let mut registry = GraphRegistry::default();
        map_unbound_batch(
            &batch(strip_with_device("d-shaper", "transient-shaper", json!({}))),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .unwrap();
        let mapped = map_unbound_batch(&batch(json!([{
            "kind":"write-device-parameter",
            "target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},
            "write":{"shape":"step","value":value,"time":0}
        }])), &mut registry, &sample_pool(), 48_000.0).unwrap();
        assert!(mapped.ops.iter().any(|op| matches!(op, GraphCommand::AutomateDeviceParam {value,..} if *value == f64::from(expected))));
    }
    for name in ["_resetEpoch", "unknown", "attack_gain"] {
        assert!(builtin_parameter(BuiltinEffectType::TransientShaper, name, "d-shaper").is_err());
        assert!(map_unbound_batch(
            &batch(strip_with_device(
                "d-shaper",
                "transient-shaper",
                json!({(name):1})
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0
        )
        .is_err());
    }
}

#[test]
fn transient_shaper_serde_immediate_steps_hold_and_bypass_render_actual_audio() {
    let source = sample_pool();
    let mut commands = strip_with_device("d-shaper", "transient-shaper", json!({}))
        .as_array()
        .unwrap()
        .clone();
    commands.extend([
        json!({"kind":"set-device-bypass","trackId":"t1","deviceId":"d-shaper","bypassed":true}),
        json!({"kind":"set-device-parameters","trackId":"t1","deviceId":"d-shaper","values":{"attackGain":1.5,"sustainGain":0.25}}),
        json!({"kind":"set-device-bypass","trackId":"t1","deviceId":"d-shaper","bypassed":false}),
        json!({"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},"write":{"shape":"step","value":2,"time":700.0/48000.0}}),
        json!({"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},"write":{"shape":"step","value":0.5,"time":1300.0/48000.0}}),
        json!({"kind":"write-device-parameter","target":{"kind":"device-parameter","trackId":"t1","deviceId":"d-shaper","parameterId":"attackGain"},"write":{"shape":"hold","time":1200.0/48000.0}}),
        json!({"kind":"schedule-clip","playback":{"trackId":"t1","source":{"sourceId":"source-a"},"startTime":0,"sourceOffsetSeconds":0,"durationSeconds":0.1,"playbackRate":1,"gain":1,"fade":{"microFadeSeconds":0}}}),
    ]);
    let rendered = render_offline_batch(
        &batch(json!(commands)),
        &source,
        &mut LevainBankStore::default(),
        4800,
        48000.0,
    )
    .unwrap();
    let mut scalar = daw_dsp::toaster::transient::TransientShaper::new(48000.0);
    scalar.set_sustain(0.25);
    for (frame, pair) in rendered.as_chunks::<2>().0.iter().enumerate() {
        scalar.set_attack(if frame < 512 { 1.5 } else { 2.0 });
        let expected = scalar.process(0.5);
        assert_eq!(
            pair,
            &[expected, expected],
            "native offline block-step frame {frame}"
        );
    }
}
