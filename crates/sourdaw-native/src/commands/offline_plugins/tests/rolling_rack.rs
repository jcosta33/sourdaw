//! Delay and bitcrusher parity, rolling bus edits and hosted tail splices.

use super::support::*;
use super::*;

fn delay_and_bitcrusher_mixed_rack_matches_export(format: Format) {
    const CALLBACK_FRAMES: usize = 128;
    // The 2.5x decimator grabs at frame 510 and holds through the 512 seam.
    const SOURCE_FRAME: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES - 2;
    const RENDER_FRAMES: usize = 3_072;
    const DELAY_FRAMES: usize = 600;
    const PULSE: [f32; 2] = [0.23, -0.63];

    let fx = InstalledFx::create(&format!("delay-crusher-monitor-{format:?}"));
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback fixture");
    let (state, hosted) = state_with_live_fx(&fx, format);
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the hosted effect");
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .expect("declare the hosted latency");
    *state.engine.lock().expect("engine") = Some(engine);
    state.timeline_samples.lock().expect("samples").insert(
        "stereo-crush".into(),
        TimelineSample {
            left: vec![PULSE[0], 0.0].into(),
            right: vec![PULSE[1], 0.0].into(),
            sample_rate: LIVE_RATE as f32,
        },
    );

    let arrangement = batch(vec![
        strip(
            "wet",
            json!([
                { "id": "d-crusher", "type": "builtin-bitcrusher", "bypassed": false,
                  "parameterValues": { "bits": 2, "rate": 2.5, "mix": 0.75 } },
                { "id": "d-delay", "type": "builtin-delay", "bypassed": false,
                  "parameterValues": { "time_ms": 12.5, "feedback": 0.5, "lowcut_hz": 480,
                                       "highcut_hz": 8000, "mix": 1 } },
                fx_device(),
            ]),
        ),
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": "wet", "source": { "sourceId": "stereo-crush" },
            "startTime": SOURCE_FRAME as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
            "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
            "fade": { "microFadeSeconds": 0 } } }),
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    ]);
    let result = block_on_test(apply_graph_commands(
        arrangement.clone(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("submit the mixed rack through the live graph command");
    assert_eq!(result["application"], "applied", "{result}");

    let mut monitor = Vec::with_capacity(2 * RENDER_FRAMES);
    for _ in 0..RENDER_FRAMES / CALLBACK_FRAMES {
        output.service_owner_commands();
        monitor.extend_from_slice(
            output
                .render_pcm(CALLBACK_FRAMES)
                .expect("read stereo PCM from the live device callback"),
        );
    }
    let print = block_on_test(render_graph_offline_with(
        arrangement,
        OfflineRenderRequest {
            frames: RENDER_FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::EngineFrameZero,
        },
        None,
        Arc::new(RecordingUiThread::start()),
        &state,
        &fx.seams(),
    ))
    .expect("render the same graph through the offline command");
    let (samples, remainder) = print.as_chunks::<4>();
    assert!(remainder.is_empty(), "offline output is f32 PCM");
    let print: Vec<f32> = samples
        .iter()
        .map(|bytes| f32::from_le_bytes(*bytes))
        .collect();
    assert_eq!(monitor.len(), 2 * RENDER_FRAMES);

    // The pulse ends after two frames. At 2.5x the wet crusher holds the
    // first grab for three frames in both paths, across the render boundary.
    let first_echo = SOURCE_FRAME + DELAY_FRAMES;
    let feedback_echo = first_echo + DELAY_FRAMES + LATENCY_FRAMES;
    let assert_sample = |actual: f32, expected: f32, channel: usize, frame: usize| {
        assert!(
            (actual - expected).abs() < 1e-7,
            "channel {channel}, frame {frame}: expected {expected}, got {actual}"
        );
    };
    for (channel, (pulse, shaped)) in PULSE.into_iter().zip([0.25_f32, -0.75]).enumerate() {
        let held = shaped * 0.75;
        let mut first = vec![0.0; RENDER_FRAMES];
        first[first_echo..first_echo + 3].copy_from_slice(&[pulse * 0.25 + held, held, held]);
        let expected = through_the_effect(&first, |_| LIVE_GAIN as f32);
        let observed = monitor.iter().skip(channel).step_by(2);
        for (frame, (actual, expected)) in observed.zip(expected).take(feedback_echo).enumerate() {
            assert_sample(*actual, expected, channel, frame);
        }

        // The first feedback sample has no previous filtered terms. Its
        // amplitude is the first echo times the two filters' b0s and feedback.
        let lowcut = std::f64::consts::TAU * 480.0 / LIVE_RATE;
        let highcut = std::f64::consts::TAU * 8_000.0 / LIVE_RATE;
        let q = std::f64::consts::FRAC_1_SQRT_2;
        let denominator = |w: f64| 2.0 * (1.0 + w.sin() / (2.0 * q));
        let highpass_b0 = (1.0 + lowcut.cos()) / denominator(lowcut);
        let lowpass_b0 = (1.0 - highcut.cos()) / denominator(highcut);
        let returned = f64::from(first[first_echo]) * highpass_b0 * lowpass_b0 * 0.5 * LIVE_GAIN;
        assert_sample(
            monitor[2 * feedback_echo + channel],
            returned as f32,
            channel,
            feedback_echo,
        );
    }
    assert_frames_equal(&print, &monitor);
}

#[test]
fn delay_and_bitcrusher_mixed_rack_matches_export_with_clap_latency_and_tail() {
    delay_and_bitcrusher_mixed_rack_matches_export(Format::Clap);
}

#[test]
fn delay_and_bitcrusher_mixed_rack_matches_export_with_vst3_latency_and_tail() {
    delay_and_bitcrusher_mixed_rack_matches_export(Format::Vst3);
}

fn assert_rolling_bus_edits_preserve_hosted_latency(format: Format) {
    const BLOCK: usize = 1_024;
    const MARKER: usize = 173;
    const PULSE: [f32; 2] = [0.25, -0.125];
    let fx = InstalledFx::create(&format!("rolling-mixed-rack-{format:?}"));
    let (mut engine, mut output) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let (state, hosted) = state_with_live_fx(&fx, format);
    let crumbs = CrumbsState::default();
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .unwrap();
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    state.timeline_samples.lock().unwrap().insert(
        "pulse".into(),
        TimelineSample {
            left: vec![PULSE[0], 0.0].into(),
            right: vec![PULSE[1], 0.0].into(),
            sample_rate: LIVE_RATE as f32,
        },
    );

    let bus = |id| {
        json!({
            "kind": "create-bus-strip", "busId": id, "name": id,
            "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": false
        })
    };
    let to_master = |id| {
        json!({
            "kind": "set-track-output", "trackId": id, "target": { "kind": "track", "trackId": "master" }
        })
    };
    let mut setup = vec![
        strip("wet", json!([fx_device()])),
        strip("dry", json!([])),
        strip("master", json!([])),
        bus("bus"),
        bus("return"),
        json!({ "kind": "set-track-output", "trackId": "wet", "target": { "kind": "bus", "busId": "bus" } }),
        json!({ "kind": "add-send", "trackId": "bus", "busId": "return", "tap": "post-fader", "level": 0.5 }),
        to_master("dry"),
        to_master("bus"),
        to_master("return"),
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    ];
    let stages = std::iter::once((None, 1.5, 1.0)).chain(
        [("bus", 15.0, 1.0), ("return", 6.0, 1.0), ("master", 15.0, 10.0)]
            .into_iter()
            .flat_map(|(track, wet_gain, dry_gain)| [
                (Some(json!({
                    "kind": "insert-device", "trackId": track, "index": 0,
                    "device": { "id": "stock-gain", "type": "builtin-gain", "bypassed": false,
                                "parameterValues": { "gain_db": 20 } }
                })), wet_gain, dry_gain),
                (Some(json!({ "kind": "set-device-bypass", "trackId": track, "deviceId": "stock-gain",
                              "bypassed": true })), 1.5, 1.0),
                (Some(json!({ "kind": "remove-device", "trackId": track, "deviceId": "stock-gain" })), 1.5, 1.0),
            ]),
    ).collect::<Vec<_>>();
    for stage in 0..stages.len() {
        let position = (stage * BLOCK + MARKER) as f64 / LIVE_RATE;
        for track in ["wet", "dry"] {
            setup.push(json!({ "kind": "schedule-clip", "playback": {
                "trackId": track, "source": { "sourceId": "pulse" },
                "startTime": position, "sourceOffsetSeconds": 0, "durationSeconds": 2.0 / LIVE_RATE,
                "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
            } }));
        }
    }
    let apply = |commands| {
        let answer = block_on_test(apply_graph_commands(batch(commands), &state, &crumbs)).unwrap();
        assert_eq!(answer["application"], "applied", "{answer}");
    };
    apply(setup);
    for (index, (edit, wet, dry)) in stages.into_iter().enumerate() {
        if let Some(edit) = edit {
            apply(vec![edit]);
        }
        output.service_owner_commands();
        let pcm = output.render_pcm(BLOCK).unwrap();
        for (frame, sample) in pcm.as_chunks::<2>().0.iter().enumerate() {
            let gain = if frame == MARKER + LATENCY_FRAMES {
                dry + wet * LIVE_GAIN as f32
            } else if frame == MARKER + LATENCY_FRAMES + ECHO_FRAMES {
                0.5 * wet * LIVE_GAIN as f32
            } else {
                0.0
            };
            assert_eq!(
                *sample,
                PULSE.map(|value| value * gain),
                "{format:?} stage {index} frame {frame}"
            );
        }
        let position =
            block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                .unwrap();
        assert!(position.playing, "{format:?} stage {index}");
        assert_eq!(position.playhead_frame, ((index + 1) * BLOCK) as f64);
    }
}

#[test]
fn rolling_bus_edits_preserve_clap_latency_and_tail() {
    assert_rolling_bus_edits_preserve_hosted_latency(Format::Clap);
}

#[test]
fn rolling_bus_edits_preserve_vst3_latency_and_tail() {
    assert_rolling_bus_edits_preserve_hosted_latency(Format::Vst3);
}

fn assert_rolling_hosted_tail_splice(format: Format) {
    const BLOCK: usize = 1_024;
    const STAGES: usize = 12;
    const FRAMES: usize = (STAGES + 1) * BLOCK;
    const WET: [[f32; 2]; 2] = [[0.03125, -0.0625], [-0.125, 0.03125]];
    const DRY: [f32; 2] = [0.015625, 0.0625];

    let edits = ["bus", "return", "master"]
        .into_iter()
        .flat_map(|track| [
            json!({ "kind": "insert-device", "trackId": track, "index": 0,
                "device": { "id": "stock-gain", "type": "builtin-gain", "bypassed": false,
                            "parameterValues": { "gain_db": 20 } } }),
            json!({ "kind": "set-device-bypass", "trackId": track, "deviceId": "stock-gain", "bypassed": true }),
            json!({ "kind": "set-device-bypass", "trackId": track, "deviceId": "stock-gain", "bypassed": false }),
            json!({ "kind": "remove-device", "trackId": track, "deviceId": "stock-gain" }),
        ])
        .collect::<Vec<_>>();

    let render = |with_edits: bool| {
        let fx = InstalledFx::create(&format!("rolling-tail-splice-{format:?}-{with_edits}"));
        let (mut engine, mut output) = daw_engine::capture_lifecycle_fixture(128, false).unwrap();
        let (state, hosted) = state_with_live_fx(&fx, format);
        let crumbs = CrumbsState::default();
        engine
            .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
            .unwrap();
        engine
            .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
            .unwrap();
        *state.engine.lock().unwrap() = Some(engine);
        for (id, pulse) in [("wet-a", WET[0]), ("wet-b", WET[1]), ("dry-marker", DRY)] {
            state.timeline_samples.lock().unwrap().insert(
                id.into(),
                TimelineSample {
                    left: vec![pulse[0], 0.0].into(),
                    right: vec![pulse[1], 0.0].into(),
                    sample_rate: LIVE_RATE as f32,
                },
            );
        }
        let bus = |id| {
            json!({ "kind": "create-bus-strip", "busId": id, "name": id,
            "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": false })
        };
        let to_master = |id| {
            json!({ "kind": "set-track-output", "trackId": id,
            "target": { "kind": "track", "trackId": "master" } })
        };
        let mut setup = vec![
            strip("wet", json!([fx_device()])),
            strip("dry", json!([])),
            strip("master", json!([])),
            bus("bus"),
            bus("return"),
            json!({ "kind": "set-track-output", "trackId": "wet", "target": { "kind": "bus", "busId": "bus" } }),
            json!({ "kind": "add-send", "trackId": "bus", "busId": "return", "tap": "post-fader", "level": 0.5 }),
            to_master("dry"),
            to_master("bus"),
            to_master("return"),
            json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
        ];
        // Both wet markers enter before the edit; their delayed outputs straddle it.
        for stage in 0..STAGES {
            let boundary = (stage + 1) * BLOCK;
            for (track, source, at) in [
                ("wet", "wet-a", boundary - 300),
                ("wet", "wet-b", boundary - 32),
                ("dry", "dry-marker", boundary - 12),
            ] {
                setup.push(json!({ "kind": "schedule-clip", "playback": {
                    "trackId": track, "source": { "sourceId": source },
                    "startTime": at as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                    "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                    "fade": { "microFadeSeconds": 0 }
                } }));
            }
        }
        let apply = |commands| {
            let answer =
                block_on_test(apply_graph_commands(batch(commands), &state, &crumbs)).unwrap();
            assert_eq!(answer["application"], "applied", "{answer}");
        };
        apply(setup);
        let mut pcm = Vec::with_capacity(2 * FRAMES);
        for block in 0..=STAGES {
            if with_edits && block > 0 {
                apply(vec![edits[block - 1].clone()]);
            }
            output.service_owner_commands();
            pcm.extend_from_slice(output.render_pcm(BLOCK).unwrap());
            let position =
                block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                    .unwrap();
            assert!(position.playing, "{format:?} block {block}");
            assert_eq!(position.playhead_frame, ((block + 1) * BLOCK) as f64);
        }
        pcm
    };
    let expected = |with_edits: bool| {
        let mut pcm = vec![0.0_f32; 2 * FRAMES];
        for stage in 0..STAGES {
            let boundary = (stage + 1) * BLOCK;
            let active = with_edits && (stage % 4 == 0 || stage % 4 == 2);
            let previous_active = with_edits && (stage % 4 == 1 || stage % 4 == 3);
            let amplified = [15.0, 6.0, 15.0][stage / 4];
            let wet_gain = if active { amplified } else { 1.5 };
            let previous_gain = if previous_active { amplified } else { 1.5 };
            let dry_gain = if active && stage / 4 == 2 { 10.0 } else { 1.0 };
            for (pulse, at) in [(WET[0], boundary - 300), (WET[1], boundary - 32)] {
                let direct = at + LATENCY_FRAMES;
                let direct_gain = if direct < boundary {
                    previous_gain
                } else {
                    wet_gain
                };
                for (frame, gain) in [
                    (direct, direct_gain),
                    (direct + ECHO_FRAMES, wet_gain * 0.5),
                ] {
                    for channel in 0..2 {
                        pcm[2 * frame + channel] += pulse[channel] * LIVE_GAIN as f32 * gain;
                    }
                }
            }
            for channel in 0..2 {
                pcm[2 * (boundary - 12 + LATENCY_FRAMES) + channel] += DRY[channel] * dry_gain;
            }
        }
        pcm
    };
    for with_edits in [false, true] {
        let actual = render(with_edits);
        let expected = expected(with_edits);
        assert_eq!(actual.len(), expected.len());
        let (actual, actual_remainder) = actual.as_chunks::<2>();
        let (expected, expected_remainder) = expected.as_chunks::<2>();
        assert!(actual_remainder.is_empty());
        assert!(expected_remainder.is_empty());
        for (frame, (actual, expected)) in actual.iter().zip(expected).enumerate() {
            for channel in 0..2 {
                assert_eq!(
                    actual[channel], expected[channel],
                    "{format:?} edits={with_edits} frame={frame} channel={channel}"
                );
            }
        }
    }
}

#[test]
fn rolling_hosted_tail_splice_clap() {
    assert_rolling_hosted_tail_splice(Format::Clap);
}

#[test]
fn rolling_hosted_tail_splice_vst3() {
    assert_rolling_hosted_tail_splice(Format::Vst3);
}
