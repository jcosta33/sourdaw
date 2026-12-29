use crate::commands::graph::device::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::InFlightRender;
use crate::state::{TimelineSample, TimelineSamplePool};
use daw_engine::midi::note_store::MidiNoteStore;
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{DeviceKind, TimelineRtDiagnosticsSnapshot};
use serde_json::json;
use crate::commands::graph::tests::support::{RunningHostedEffect, admit_and_send, attached, batch, hosted_plugin_strip, map_bound_batch, send_mapped, state_attaching, strip_state};


struct HardClipPlugin;


impl daw_engine::plugin_slot::NativePlugin for HardClipPlugin {
    fn process_audio(&mut self, left: &mut [f32], right: &mut [f32], frames: usize) {
        for sample in left[..frames].iter_mut().chain(&mut right[..frames]) {
            *sample = sample.clamp(-0.45, 0.45);
        }
    }

    fn name(&self) -> &str {
        "Hard Clip Fixture"
    }

    fn as_any(&self) -> &dyn std::any::Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn std::any::Any {
        self
    }
}


#[test]
fn stock_gain_splices_into_a_rolling_send_return_without_interrupting_the_hosted_effect() {
    // The direct copy stays dry and the send carries half the signal.
    assert_rolling_stock_gain("return", |gain| 1.0 + 0.5 * gain);
}


#[test]
fn stock_gain_splices_into_the_rolling_project_master_without_interrupting_the_hosted_effect() {
    // Both copies pass through the Master rack.
    assert_rolling_stock_gain("master", |gain| 1.5 * gain);
}


fn assert_rolling_stock_gain(strip_id: &str, mix_gain: impl Fn(f32) -> f32) {
    const RATE: f32 = 48_000.0;
    const BLOCK: usize = 8;
    const FRAMES: usize = 5 * BLOCK;
    const HOSTED_ID: usize = 1_007;

    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "phase".to_string(),
        TimelineSample {
            left: (1..=FRAMES)
                .map(|frame| frame as f32 / 8192.0)
                .collect::<Vec<_>>()
                .into(),
            right: (0..FRAMES)
                .map(|frame| -((2 * frame + 1) as f32) / 8192.0)
                .collect::<Vec<_>>()
                .into(),
            sample_rate: RATE,
        },
    );
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(RATE, 128);
    // Replace only the external plugin at its existing engine registration
    // seam. Mapping and the running scheduler still own its placement.
    renderer
        .push(GraphCommand::AddHostedPlugin(
            HOSTED_ID,
            Box::new(RunningHostedEffect::default()),
            MidiNoteStore::new(),
        ))
        .unwrap();
    let mut setup = hosted_plugin_strip(true, false);
    setup[0]["state"] = strip_state(1.0);
    let commands = setup.as_array_mut().unwrap();
    commands.insert(
        0,
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    );
    commands.extend([
        json!({ "kind": "create-track-strip", "trackId": "master", "name": "Master",
                "state": strip_state(1.0), "devices": [], "honorMuted": true,
                "contributesAudio": false }),
        json!({ "kind": "create-bus-strip", "busId": "routed", "name": "Routed",
                "state": strip_state(1.0), "devices": [], "honorMuted": true,
                "contributesAudio": false }),
        json!({ "kind": "create-bus-strip", "busId": "return", "name": "Return",
                "state": strip_state(1.0), "devices": [], "honorMuted": true,
                "contributesAudio": false }),
        json!({ "kind": "set-track-output", "trackId": "lead",
                "target": { "kind": "bus", "busId": "routed" } }),
        json!({ "kind": "set-track-output", "trackId": "routed",
                "target": { "kind": "track", "trackId": "master" } }),
        json!({ "kind": "add-send", "trackId": "routed", "busId": "return",
                "tap": "post-fader", "level": 0.5 }),
        json!({ "kind": "set-track-output", "trackId": "return",
                "target": { "kind": "track", "trackId": "master" } }),
        json!({ "kind": "set-track-output", "trackId": "master", "target": { "kind": "master" } }),
        json!({ "kind": "schedule-clip", "playback": {
                    "trackId": "lead", "source": { "sourceId": "phase" },
                    "startTime": 0, "sourceOffsetSeconds": 0,
                    "durationSeconds": FRAMES as f64 / f64::from(RATE),
                    "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
                } }),
    ]);
    let mapped = map_bound_batch(
        &batch(setup),
        &mut registry,
        &samples,
        RATE,
        &attached("inst-1", HOSTED_ID),
    )
    .expect("the clip, attached effect and send route must map before the edit");
    send_mapped(&mut renderer, mapped.ops);

    let stages = [
        ("before", None, 1.0),
        (
            "insert",
            Some(
                json!({ "kind": "insert-device", "trackId": strip_id, "index": 0,
                "device": { "id": "gain", "type": "builtin-gain", "bypassed": false,
                            "parameterValues": { "gain_db": 20 } } }),
            ),
            10.0,
        ),
        (
            "bypass",
            Some(json!({ "kind": "set-device-bypass", "trackId": strip_id,
                         "deviceId": "gain", "bypassed": true })),
            1.0,
        ),
        (
            "enable before removing",
            Some(json!({ "kind": "set-device-bypass", "trackId": strip_id,
                         "deviceId": "gain", "bypassed": false })),
            10.0,
        ),
        (
            "remove",
            Some(json!({ "kind": "remove-device", "trackId": strip_id, "deviceId": "gain" })),
            1.0,
        ),
    ];
    for (index, (stage, command, gain)) in stages.into_iter().enumerate() {
        if let Some(command) = command {
            admit_and_send(&mut registry, &mut renderer, json!([command]), &samples)
                .unwrap_or_else(|reason| panic!("{stage} must map: {reason}"));
        }
        let (left, right) = renderer.render(BLOCK);
        let position = renderer.transport_position();
        assert!(position.playing, "{stage}");
        assert_eq!(
            position.playhead_frame,
            ((index + 1) * BLOCK) as u64,
            "{stage}"
        );
        assert_eq!(renderer.master_summing_depth(), 0, "{stage}");
        let mix = mix_gain(gain);
        for offset in 0..BLOCK {
            let frame = (index * BLOCK + offset) as f32;
            assert_eq!(
                left[offset],
                (2.0 * frame + 18.0) / 8192.0 * mix,
                "{stage} left frame {frame}"
            );
            assert_eq!(
                right[offset],
                -(5.0 * frame + 8.0) / 8192.0 * mix,
                "{stage} right frame {frame}"
            );
        }
    }
    assert_eq!(
        renderer.timeline_diagnostics(),
        TimelineRtDiagnosticsSnapshot::default()
    );
}


#[test]
fn stock_filter_saved_and_rolling_writes_change_pcm_after_an_attached_effect() {
    const RATE: f32 = 48_000.0;
    const BLOCK: usize = 4;
    const HOSTED_ID: usize = 1_007;
    let time = |frame: usize| frame as f64 / f64::from(RATE);

    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "pattern".to_string(),
        TimelineSample {
            left: vec![
                0.625, 0.0, 0.0, 0.0, 0.25, 0.0, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.25, 0.0, 0.0,
            ]
            .into(),
            right: vec![
                -0.25, 0.125, 0.0, 0.0, 0.0, 0.0, 0.0, -0.25, 0.125, 0.0, 0.0, 0.0, 0.125, 0.0,
                0.25, 0.0,
            ]
            .into(),
            sample_rate: RATE,
        },
    );
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(RATE, 128);
    renderer
        .push(GraphCommand::AddHostedPlugin(
            HOSTED_ID,
            Box::new(HardClipPlugin),
            MidiNoteStore::new(),
        ))
        .unwrap();
    let mut setup = hosted_plugin_strip(true, false);
    setup[0]["state"] = strip_state(1.0);
    setup[0]["devices"].as_array_mut().unwrap().push(json!({
        "id": "filter", "type": "builtin-filter", "bypassed": false,
        "parameterValues": { "cutoff_hz": 6000, "resonance": f64::MAX, "filter_type": 0.5 }
    }));
    setup.as_array_mut().unwrap().extend([
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": "lead", "source": { "sourceId": "pattern" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": time(4 * BLOCK),
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
        } }),
    ]);
    let mapped = map_bound_batch(
        &batch(setup),
        &mut registry,
        &samples,
        RATE,
        &attached("inst-1", HOSTED_ID),
    )
    .expect("the saved Filter and attached effect must map as one rack");
    assert_eq!(mapped.reports[0].device_ids, ["d-plugin", "filter"]);
    send_mapped(&mut renderer, mapped.ops);

    // Independent Web Audio recurrence on the clipped inputs: saved
    // 6 kHz highpass (+20 dB), immediate 16 kHz bandpass (Q=20), then
    // cutoff at frame 9 and resonance at frame 14. Built-in writes land
    // at the head of the render span that reaches the stamp.
    let expected_left = [
        0.370_982_8,
        -0.235_232_41,
        -0.295_972_23,
        -0.185_107_7,
        0.469_910_74,
        -0.282_690_32,
        -0.178_592_58,
        0.445_516_74,
        0.616_634_9,
        0.176_933_18,
        -0.426_852_35,
        -0.587_240_7,
        -0.376_860_3,
        -0.234_499_96,
        -0.279_447_85,
        -0.402_034_37,
    ];
    let expected_right = [
        -0.206_101_55,
        0.233_735_46,
        0.099_086_68,
        0.020_623_103,
        -0.115_073_085,
        0.092_885_46,
        0.019_278_826,
        -0.113_116_86,
        -0.126_532_45,
        -0.010_230_485,
        0.108_506_89,
        0.116_004_31,
        0.191_104_62,
        0.108_330_2,
        0.241_269_81,
        0.112_947_23,
    ];
    let step = |parameter: &str, frame: usize, value: f64| {
        json!({ "kind": "write-device-parameter",
            "target": { "kind": "device-parameter", "trackId": "lead", "deviceId": "filter",
                        "parameterId": parameter },
            "write": { "shape": "step", "time": time(frame), "value": value }
        })
    };
    let stages = [
        None,
        Some(json!([
            {
                "kind": "set-device-parameters", "trackId": "lead", "deviceId": "filter",
                "values": { "cutoff_hz": 16_000, "filter_type": 1.5 }
            },
            step("cutoff_hz", 9, 8_000.0),
            step("resonance", 14, -f64::MAX)
        ])),
        None,
        None,
    ];
    for (block, commands) in stages.into_iter().enumerate() {
        if let Some(commands) = commands {
            admit_and_send(&mut registry, &mut renderer, commands, &samples).unwrap();
        }
        let (left, right) = renderer.render(BLOCK);
        assert_eq!(
            renderer.transport_position().playhead_frame,
            ((block + 1) * BLOCK) as u64
        );
        for (offset, (left, right)) in left.into_iter().zip(right).enumerate() {
            let frame = block * BLOCK + offset;
            assert!(
                (left - expected_left[frame]).abs() < 1e-6,
                "left frame {frame}: {left}"
            );
            assert!(
                (right - expected_right[frame]).abs() < 1e-6,
                "right frame {frame}: {right}"
            );
        }
    }
    assert_eq!(
        renderer.timeline_diagnostics(),
        TimelineRtDiagnosticsSnapshot::default()
    );
    let refusal = admit_and_send(
        &mut registry,
        &mut renderer,
        json!([step("filter_type", 16, 0.0)]),
        &samples,
    )
    .expect_err("Filter Type is not automatable");
    assert!(refusal.contains("filter_type"), "{refusal}");
}


#[test]
fn offline_stock_eq_and_hosted_effect_render_in_rack_order() {
    const HOSTED_ID: usize = 1_007;
    let state = state_attaching("inst-1", HOSTED_ID, DeviceKind::Effect);
    let mut samples = TimelineSamplePool::default();
    samples.insert(
        "impulse".to_string(),
        TimelineSample {
            left: vec![0.5, 0.0].into(),
            right: vec![-0.25, 0.0].into(),
            sample_rate: 48_000.0,
        },
    );
    let render = |eq_first: bool, bypassed: bool| {
        let mut commands = hosted_plugin_strip(true, false);
        commands[0]["state"] = strip_state(1.0);
        commands[0]["devices"].as_array_mut().unwrap().insert(
            usize::from(!eq_first),
            json!({
                "id": "d-eq", "type": "builtin-eq", "bypassed": bypassed,
                "parameterValues": { "high_gain": 12 }
            }),
        );
        commands.as_array_mut().unwrap().push(json!({
            "kind": "schedule-clip",
            "playback": {
                "trackId": "lead",
                "source": { "sourceId": "impulse" },
                "startTime": 0,
                "sourceOffsetSeconds": 0,
                "durationSeconds": 2.0 / 48_000.0,
                "playbackRate": 1,
                "gain": 1,
                "fade": { "microFadeSeconds": 0 }
            }
        }));
        let mut hosted = HostedInstances::offline(&state).unwrap();
        let mut ops = map_offline_batch(
            &batch(commands),
            &samples,
            &mut LevainBankStore::default(),
            48_000.0,
            &mut hosted,
        )
        .expect("the attached plugin and stock EQ map together");
        assert_eq!(hosted.bound().len(), 1);
        assert_eq!(hosted.bound()[0].engine_plugin_id, HOSTED_ID);

        // Substitute a deterministic nonlinear plugin at the scheduler's
        // existing hosted registration seam, after real offline mapping.
        ops.insert(
            0,
            GraphCommand::AddHostedPlugin(
                HOSTED_ID,
                Box::new(HardClipPlugin),
                MidiNoteStore::new(),
            ),
        );
        render_offline_ops(
            ops,
            2,
            OfflineRenderHead::MasterCompensationTrimmed,
            48_000.0,
            None,
            &InFlightRender::uncancellable(),
        )
        .unwrap()
    };

    let (eq_first_left, eq_first_right) = render(true, false);
    let (hosted_first_left, hosted_first_right) = render(false, false);
    let (bypassed_left, bypassed_right) = render(false, true);

    // First coefficient of an 8 kHz, Q=1 peaking filter with +12 dB gain.
    let a = 10.0_f32.powf(12.0 / 40.0);
    let alpha = (std::f32::consts::TAU * 8_000.0 / 48_000.0).sin() / 2.0;
    let b0 = (1.0 + alpha * a) / (1.0 + alpha / a);
    assert_eq!(eq_first_left[0], 0.45, "the later plugin clips the boost");
    assert!((hosted_first_left[0] - 0.45 * b0).abs() < 1e-6);
    assert!((eq_first_right[0] - -0.25 * b0).abs() < 1e-6);
    assert_eq!(hosted_first_right, eq_first_right);
    assert_eq!(bypassed_left, vec![0.45, 0.0]);
    assert_eq!(bypassed_right, vec![-0.25, 0.0]);
}
