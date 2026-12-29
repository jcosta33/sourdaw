//! Mixed built-in and hosted racks: device output parity with export, the
//! stereo crusher input and monitored rack order.

use super::support::*;
use super::*;

fn mixed_rack_device_output_matches_export(format: Format) {
    const BLOCK_FRAMES: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const WET_MARKER: usize = BLOCK_FRAMES + 23;
    const DRY_MARKER: usize = 2 * BLOCK_FRAMES + 17;
    const RENDER_FRAMES: usize = 8 * BLOCK_FRAMES;

    let fx = InstalledFx::create(&format!("mixed-rack-monitor-{format:?}"));
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback fixture");
    // Drop the command producer in AppState before the fixture reclaims its ring.
    let (state, hosted) = state_with_live_fx(&fx, format);
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the actual hosted effect");
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .expect("declare the hosted effect's latency");
    *state.engine.lock().expect("engine") = Some(engine);
    state.timeline_samples.lock().expect("samples").insert(
        "stereo".into(),
        TimelineSample {
            left: vec![0.75_f32, 0.0].into(),
            right: vec![-0.25_f32, 0.0].into(),
            sample_rate: LIVE_RATE as f32,
        },
    );

    let schedule_impulse = |track: &str, frame: usize| {
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": track, "source": { "sourceId": "stereo" },
            "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
            "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
            "fade": { "microFadeSeconds": 0 } } })
    };
    let arrangement = batch(vec![
        strip(
            "wet",
            json!([
                { "id": "d-gain", "type": "builtin-gain", "bypassed": false,
                  "parameterValues": { "gain_db": -20 } },
                { "id": "d-filter", "type": "builtin-filter", "bypassed": false,
                  "parameterValues": { "cutoff_hz": 12000 } },
                fx_device(),
            ]),
        ),
        strip("dry", json!([])),
        schedule_impulse("wet", WET_MARKER),
        schedule_impulse("dry", DRY_MARKER),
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
    for _ in 0..RENDER_FRAMES / BLOCK_FRAMES {
        output.service_owner_commands();
        monitor.extend_from_slice(
            output
                .render_pcm(BLOCK_FRAMES)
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
    // At one quarter of the sample rate the lowpass has zero one-sample
    // feedback. Its impulse response then decays on the even and odd frames
    // independently. Use that special case as an independent audible oracle.
    let alpha = 0.5 / 10.0_f64.powf(1.0 / 20.0);
    let feedforward = 0.5 / (1.0 + alpha);
    let feedback = (alpha - 1.0) / (1.0 + alpha);
    for (channel, pulse) in [0.75_f32, -0.25].into_iter().enumerate() {
        let gained = f64::from(pulse * 0.1);
        let mut filtered = vec![0.0; RENDER_FRAMES];
        let mut current = gained * feedforward;
        let mut next = 2.0 * current;
        filtered[WET_MARKER] = current as f32;
        filtered[WET_MARKER + 1] = next as f32;
        current += feedback * current;
        for frame in filtered.iter_mut().skip(WET_MARKER + 2) {
            *frame = current as f32;
            (current, next) = (next * feedback, current);
        }
        let mut expected = through_the_effect(&filtered, |_| LIVE_GAIN as f32);
        expected[DRY_MARKER + LATENCY_FRAMES] += pulse;
        for (frame, (actual, expected)) in monitor
            .iter()
            .skip(channel)
            .step_by(2)
            .zip(expected)
            .enumerate()
        {
            assert!(
                (*actual - expected).abs() <= 1e-7,
                "channel {channel}, frame {frame}: expected {expected}, got {actual}"
            );
        }
    }
    assert_frames_equal(&print, &monitor);
}

#[test]
fn mixed_rack_device_output_matches_export_with_clap_latency_and_tail() {
    mixed_rack_device_output_matches_export(Format::Clap);
}

#[test]
fn mixed_rack_device_output_matches_export_with_vst3_latency_and_tail() {
    mixed_rack_device_output_matches_export(Format::Vst3);
}

fn monitored_crusher_receives_stereo_input() {
    const BLOCK: usize = 512;
    const MARKER: usize = 128;
    let (engine, mut output) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let result = block_on_test(apply_graph_commands(
        batch(vec![
            strip(
                "wet",
                json!([
                    { "id": "crusher", "type": "builtin-bitcrusher", "bypassed": false,
                      "parameterValues": { "bits": 2, "rate": 1, "mix": 1 } },
                ]),
            ),
            json!({ "kind": "set-track-input-monitoring", "trackId": "wet", "enabled": true }),
            json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
        ]),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(result["application"], "applied", "{result}");
    output.service_owner_commands();
    let mut input = vec![0.0; 2 * BLOCK];
    for _ in 0..4 {
        output.deliver_input(&input, 2).unwrap();
    }
    assert!(output
        .render_pcm(BLOCK)
        .unwrap()
        .iter()
        .all(|sample| *sample == 0.0));
    input[2 * MARKER..2 * MARKER + 2].copy_from_slice(&[0.23, -0.63]);
    output.deliver_input(&input, 2).unwrap();
    let mut expected = vec![0.0; 2 * BLOCK];
    expected[2 * MARKER..2 * MARKER + 2].copy_from_slice(&[0.25, -0.75]);
    assert_frames_equal(output.render_pcm(BLOCK).unwrap(), &expected);
}

fn monitored_mixed_rack_preserves_order_and_hosted_tail(format: Format) {
    const BLOCK: usize = 512;
    const MARKER: usize = 128;
    monitored_crusher_receives_stereo_input();
    let fx = InstalledFx::create(&format!("monitored-mixed-rack-{format:?}"));
    let (mut engine, mut output) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let (state, hosted) = state_with_live_fx(&fx, format);
    engine
        .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the hosted effect");
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
        .expect("declare the hosted latency");
    *state.engine.lock().unwrap() = Some(engine);
    let crumbs = CrumbsState::default();
    let graph = batch(vec![
        strip(
            "wet",
            json!([
                { "id": "crusher", "type": "builtin-bitcrusher", "bypassed": false,
                  "parameterValues": { "bits": 2, "rate": 1, "mix": 1 } },
                fx_device(),
            ]),
        ),
        json!({ "kind": "set-track-input-monitoring", "trackId": "wet", "enabled": true }),
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
    ]);
    let result = block_on_test(apply_graph_commands(graph, &state, &crumbs)).unwrap();
    assert_eq!(result["application"], "applied", "{result}");
    output.service_owner_commands();
    let silence = vec![0.0; 2 * BLOCK];
    for _ in 0..4 {
        output.deliver_input(&silence, 2).unwrap();
    }
    assert!(output
        .render_pcm(BLOCK)
        .unwrap()
        .iter()
        .all(|sample| *sample == 0.0));
    let position =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .unwrap();
    assert_eq!(position.input_monitor_ready, Some(true));
    let mut input = vec![0.0; 2 * BLOCK];
    input[2 * MARKER..2 * MARKER + 2].copy_from_slice(&[0.23, -0.63]);
    let mut expected = vec![0.0; 4 * BLOCK];
    for (frame, scale) in [
        (MARKER + LATENCY_FRAMES, 1.0),
        (MARKER + LATENCY_FRAMES + ECHO_FRAMES, 0.5),
    ] {
        expected[2 * frame..2 * frame + 2].copy_from_slice(&[0.0625 * scale, -0.1875 * scale]);
    }
    for _ in 0..2 {
        output.deliver_input(&input, 2).unwrap();
        let mut pcm = output.render_pcm(BLOCK).unwrap().to_vec();
        output.deliver_input(&silence, 2).unwrap();
        pcm.extend_from_slice(output.render_pcm(BLOCK).unwrap());
        let markers: Vec<_> = pcm
            .iter()
            .enumerate()
            .filter(|(_, sample)| **sample != 0.0)
            .collect();
        assert!(
            pcm == expected,
            "observed nonzero interleaved samples {markers:?}"
        );
    }
    let position =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .unwrap();
    assert_eq!(position.input_monitor_ready, Some(true));
    assert_eq!(position.playhead_frame, (5 * BLOCK) as f64);
    let result = block_on_test(apply_graph_commands(
        batch(vec![
            json!({ "kind": "set-track-input-monitoring", "trackId": "wet", "enabled": false }),
        ]),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(result["application"], "applied", "{result}");
    output.service_owner_commands();
    assert!(matches!(
        output.deliver_input(&input, 2),
        Err(daw_engine::audio_thread::CaptureFixtureError::InputNotOpen)
    ));
    assert!(output
        .render_pcm(BLOCK)
        .unwrap()
        .iter()
        .all(|sample| *sample == 0.0));
}

#[test]
fn monitored_mixed_rack_preserves_clap_order_and_hosted_tail() {
    monitored_mixed_rack_preserves_order_and_hosted_tail(Format::Clap);
}

#[test]
fn monitored_mixed_rack_preserves_vst3_order_and_hosted_tail() {
    monitored_mixed_rack_preserves_order_and_hosted_tail(Format::Vst3);
}

#[test]
fn stock_gain_bypassed_while_stopped_resumes_with_dry_stereo_output() {
    const BLOCK: usize = 1_024;
    const MARKER: usize = 173;
    const PULSE: [f32; 2] = [0.03125, -0.0625];

    for bypass in [false, true] {
        let (engine, mut output) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
        let state = AppState::default();
        *state.engine.lock().unwrap() = Some(engine);
        state.timeline_samples.lock().unwrap().insert(
            "pulse".into(),
            TimelineSample {
                left: vec![PULSE[0], 0.0].into(),
                right: vec![PULSE[1], 0.0].into(),
                sample_rate: LIVE_RATE as f32,
            },
        );

        let setup = |bypassed| {
            let mut commands = vec![
                strip(
                    "track",
                    json!([{ "id": "gain", "type": "builtin-gain",
                    "bypassed": bypassed, "parameterValues": { "gain_db": 20 } }]),
                ),
                json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }),
            ];
            for frame in [MARKER, BLOCK + MARKER] {
                commands.push(json!({ "kind": "schedule-clip", "playback": {
                    "trackId": "track", "source": { "sourceId": "pulse" },
                    "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                    "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                    "fade": { "microFadeSeconds": 0 } } }));
            }
            batch(commands)
        };
        let crumbs = CrumbsState::default();
        let apply = |commands| {
            let result = block_on_test(apply_graph_commands(commands, &state, &crumbs)).unwrap();
            assert_eq!(result["application"], "applied", "{result}");
        };
        let position = || {
            block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                .unwrap()
        };

        apply(setup(false));
        output.service_owner_commands();
        let first = output.render_pcm(BLOCK).unwrap();
        let mut expected = vec![0.0; 2 * BLOCK];
        expected[2 * MARKER..2 * MARKER + 2].copy_from_slice(&PULSE.map(|sample| sample * 10.0));
        assert_frames_equal(first, &expected);
        assert!(position().playing);
        assert_eq!(position().playhead_frame, BLOCK as f64);

        let transport = |playing| {
            json!({ "kind": "set-transport", "playing": playing,
            "positionSeconds": BLOCK as f64 / LIVE_RATE, "locate": false })
        };
        apply(batch(vec![transport(false)]));
        output.service_owner_commands();
        assert!(output
            .render_pcm(BLOCK)
            .unwrap()
            .iter()
            .all(|sample| *sample == 0.0));
        assert!(!position().playing);
        assert_eq!(position().playhead_frame, BLOCK as f64);

        if bypass {
            apply(batch(vec![
                json!({ "kind": "set-device-bypass", "trackId": "track",
                "deviceId": "gain", "bypassed": true }),
            ]));
        }
        output.service_owner_commands();
        assert!(output
            .render_pcm(BLOCK)
            .unwrap()
            .iter()
            .all(|sample| *sample == 0.0));
        assert!(!position().playing);
        assert_eq!(position().playhead_frame, BLOCK as f64);

        apply(batch(vec![transport(true)]));
        output.service_owner_commands();
        let resumed = output.render_pcm(BLOCK).unwrap().to_vec();
        assert!(position().playing);
        assert_eq!(position().playhead_frame, (2 * BLOCK) as f64);
        let gain = if bypass { 1.0 } else { 10.0 };
        expected[2 * MARKER..2 * MARKER + 2].copy_from_slice(&PULSE.map(|sample| sample * gain));
        assert_frames_equal(&resumed, &expected);

        let print = block_on_test(crate::commands::graph::render_graph_offline(
            setup(bypass),
            (2 * BLOCK) as u32,
            LIVE_RATE,
            None,
            None,
            Arc::new(RecordingUiThread::start()),
            &state,
        ))
        .unwrap();
        let (samples, remainder) = print.as_chunks::<4>();
        assert!(remainder.is_empty());
        let print: Vec<f32> = samples
            .iter()
            .map(|bytes| f32::from_le_bytes(*bytes))
            .collect();
        assert_eq!(print.len(), 4 * BLOCK);
        assert_frames_equal(&resumed, &print[2 * BLOCK..]);
    }
}
