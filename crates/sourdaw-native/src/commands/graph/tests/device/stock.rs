use crate::commands::graph::device::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    admit_and_send, batch, map_unbound_batch, sample_pool, strip_with_device,
};
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::InFlightRender;
use daw_engine::offline::OfflineRenderer;
use serde_json::json;

#[test]
fn stock_eq_refuses_an_unknown_patch_parameter_naming_the_device() {
    let refusal = map_unbound_batch(
        &batch(strip_with_device(
            "d-eq",
            "builtin-eq",
            json!({ "other_gain": 3 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("stock EQ rejects names outside its vocabulary");
    assert!(
        refusal.contains("device 'd-eq' has no stock EQ parameter 'other_gain'"),
        "{refusal}"
    );
}

#[test]
fn stock_delay_and_bitcrusher_refuse_unknown_patch_parameters_naming_the_device() {
    for (device_type, foreign_name) in
        [("builtin-delay", "bits"), ("builtin-bitcrusher", "time_ms")]
    {
        let refusal = map_unbound_batch(
            &batch(strip_with_device(
                "d-stock",
                device_type,
                json!({ (foreign_name): 3 }),
            )),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("the stock device rejects keys belonging to another device");
        assert!(
            refusal.contains(&format!(
                "device 'd-stock' has no stock parameter '{foreign_name}'"
            )),
            "{refusal}"
        );
    }
}

#[test]
fn stock_modulation_renders_saved_values_and_a_rolling_depth_write() {
    const RATE: f32 = 48_000.0;
    const BLOCK: usize = 1_200;
    let samples = sample_pool();
    let cases = [
        ("builtin-tremolo", 20, (0.75, 0.75), BLOCK / 2, (0.0, 0.0)),
        ("builtin-autopan", 10, (0.5625, 0.4375), 0, (0.75, 0.25)),
    ];
    for (device_type, rate, first, at, next) in cases {
        let mut commands = strip_with_device(
            "d-mod",
            device_type,
            json!({ "rate_hz": rate, "depth": 0.5, "shape": 1 }),
        );
        commands.as_array_mut().unwrap().extend([
            json!({ "kind": "schedule-clip", "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } }),
            json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
        ]);
        let mut registry = GraphRegistry::default();
        let mut renderer = OfflineRenderer::new(RATE, BLOCK);
        admit_and_send(&mut registry, &mut renderer, commands, &samples).unwrap();
        let (left, right) = renderer.render(BLOCK);
        assert_eq!((left[BLOCK / 2], right[BLOCK / 2]), first, "{device_type}");
        admit_and_send(
            &mut registry,
            &mut renderer,
            json!([{ "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-mod",
                    "values": { "depth": 1 } }]),
            &samples,
        )
        .unwrap();
        let (left, right) = renderer.render(BLOCK);
        assert!((left[at] - next.0).abs() < 1e-5, "{device_type} left");
        assert!((right[at] - next.1).abs() < 1e-5, "{device_type} right");
        assert!(renderer.transport_position().playing, "{device_type}");
    }
}

#[test]
fn stock_gain_refuses_an_unknown_patch_parameter_naming_the_device() {
    let refusal = map_unbound_batch(
        &batch(strip_with_device(
            "d-gain",
            "builtin-gain",
            json!({ "level": 3 }),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("stock Gain rejects names outside its vocabulary");
    assert!(
        refusal.contains("device 'd-gain' has no stock Gain parameter 'level'"),
        "{refusal}"
    );
}

#[test]
fn stock_gain_applies_default_saved_immediate_and_stamped_db_values_offline() {
    use daw_engine::offline::OFFLINE_BLOCK_FRAMES;

    const RATE: f32 = 48_000.0;
    let after_stamp = OFFLINE_BLOCK_FRAMES + 2;
    let ceiling = 0.5 * 10.0_f32.powf(24.0 / 20.0);
    let cases = [
        ("unity default", json!({}), None, 0.5, 0.5),
        (
            "saved ceiling",
            json!({ "gain_db": f64::MAX }),
            None,
            ceiling,
            ceiling,
        ),
        (
            "immediate floor",
            json!({}),
            Some(
                json!({ "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-gain",
                         "values": { "gain_db": -f64::MAX } }),
            ),
            0.0005,
            0.0005,
        ),
        (
            "stamped ceiling at the next render block",
            json!({ "gain_db": -20 }),
            Some(json!({ "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-gain",
                            "parameterId": "gain_db" },
                "write": { "shape": "step", "time": OFFLINE_BLOCK_FRAMES as f64 / f64::from(RATE),
                           "value": f64::MAX }
            })),
            0.05,
            ceiling,
        ),
    ];
    let samples = sample_pool();
    for (route, patch, write, first_block, next_block) in cases {
        let mut commands = strip_with_device("d-gain", "builtin-gain", patch);
        let commands_list = commands.as_array_mut().unwrap();
        commands_list.extend(write);
        commands_list.push(json!({
            "kind": "schedule-clip",
            "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            }
        }));
        let ops = map_offline_batch(
            &batch(commands),
            &samples,
            &mut LevainBankStore::default(),
            RATE,
            &mut HostedInstances::default(),
        )
        .unwrap_or_else(|refusal| panic!("{route} must map offline: {refusal}"));
        let (left, right) = render_offline_ops(
            ops,
            after_stamp,
            OfflineRenderHead::EngineFrameZero,
            RATE,
            None,
            None,
            &InFlightRender::uncancellable(),
        )
        .unwrap();
        assert_eq!(left, right, "{route}");
        assert_eq!(left.len(), after_stamp, "{route}");
        for (frame, sample) in left.into_iter().enumerate() {
            let expected = if frame < OFFLINE_BLOCK_FRAMES {
                first_block
            } else {
                next_block
            };
            assert!(
                (sample - expected).abs() < 1e-6,
                "{route} frame {frame}: {sample} != {expected}"
            );
        }
    }
}

#[test]
fn stock_eq_clamps_saved_immediate_and_stamped_values_before_narrowing() {
    let value = f64::MAX;
    let cases = [
        ("saved patch", json!({ "high_gain": value }), None),
        (
            "immediate write",
            json!({}),
            Some(json!({
                "kind": "set-device-parameters", "trackId": "t1", "deviceId": "d-eq",
                "values": { "high_gain": value }
            })),
        ),
        (
            "stamped write",
            json!({}),
            Some(json!({
                "kind": "write-device-parameter",
                "target": { "kind": "device-parameter", "trackId": "t1", "deviceId": "d-eq",
                            "parameterId": "high_gain" },
                "write": { "shape": "step", "time": 0, "value": value }
            })),
        ),
    ];
    // The descriptor ceiling (+24 dB) applied to the first sample at 8 kHz.
    let a = 10.0_f32.powf(24.0 / 40.0);
    let alpha = (std::f32::consts::TAU * 8_000.0 / 48_000.0).sin() / 2.0;
    let expected = 0.5 * (1.0 + alpha * a) / (1.0 + alpha / a);
    for (route, patch, write) in cases {
        let mut commands = strip_with_device("d-eq", "builtin-eq", patch);
        let commands_list = commands.as_array_mut().unwrap();
        commands_list.extend(write);
        commands_list.push(json!({
            "kind": "schedule-clip",
            "playback": {
                "trackId": "t1", "source": { "sourceId": "source-a" },
                "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 0.1,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            }
        }));
        let mapped = map_unbound_batch(
            &batch(commands),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .unwrap();
        let (left, right) = render_offline_ops(
            mapped.ops,
            1,
            OfflineRenderHead::EngineFrameZero,
            48_000.0,
            None,
            None,
            &InFlightRender::uncancellable(),
        )
        .unwrap();
        assert!((left[0] - expected).abs() < 1e-6, "{route}: {left:?}");
        assert_eq!(left, right, "{route}");
    }
}
