use super::support::*;
use super::*;

const CALLBACK_FRAMES: usize = 128;
const PRINT_FRAMES: usize = 3_072;
const SERIAL_LATENCY: usize = 128;
const LIVE_FRAMES: usize = PRINT_FRAMES + SERIAL_LATENCY;
const SECOND_PLUGIN_ID: usize = ENGINE_PLUGIN_ID + 1;
const SECOND_INSTANCE_ID: &str = "serial-fx-second";
const WET_PULSE: [f32; 2] = [0.5, -0.25];
const DRY_PULSE: [f32; 2] = [-0.125, 0.0625];
const WET_MARKERS: [usize; 3] = [621, 1_873, 3_059];
const DRY_MARKERS: [usize; 3] = [709, 1_587, 3_051];

fn expected_serial_pcm(frames: usize, head: usize) -> Vec<f32> {
    let mut expected = vec![0.0; 2 * frames];
    let gain = LIVE_GAIN as f32 * LIVE_GAIN as f32;
    // Convolving two independent echoes adds both middle taps.
    for source in WET_MARKERS {
        for (echo, level) in [(0, 1.0), (ECHO_FRAMES, 1.0), (2 * ECHO_FRAMES, 0.25)] {
            let Some(frame) = (source + SERIAL_LATENCY + echo).checked_sub(head) else {
                continue;
            };
            if frame >= frames {
                continue;
            }

            for (channel, sample) in WET_PULSE.into_iter().enumerate() {
                expected[2 * frame + channel] += sample * gain * level;
            }
        }
    }
    for source in DRY_MARKERS {
        let Some(frame) = (source + SERIAL_LATENCY).checked_sub(head) else {
            continue;
        };
        if frame >= frames {
            continue;
        }

        expected[2 * frame..2 * frame + 2].copy_from_slice(&DRY_PULSE);
    }
    expected
}

fn serial_hosted_inserts_sum_latency_in_callback_and_export(format: Format) {
    assert_eq!(2 * LATENCY_FRAMES, SERIAL_LATENCY);
    let fx = InstalledFx::create(&format!("serial-hosted-latency-{format:?}"));
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback fixture");
    let (state, first) = state_with_live_fx(&fx, format);
    let descriptor = processing_class(format);
    let second_runtime = live_runtime(&fx, format, &descriptor);
    let second = Arc::new(SharedHostedPlugin::new(second_runtime));
    assert!(!Arc::ptr_eq(&first, &second));
    state.engine_plugins.lock().expect("engine plugins").insert(
        SECOND_INSTANCE_ID.into(),
        EnginePluginInstanceData {
            engine_plugin_id: SECOND_PLUGIN_ID,
            runtime: Arc::clone(&second),
            name: "Sourdaw Harness Fx".into(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: fx.load_resolution(format, &descriptor),
        },
    );
    for (id, runtime) in [(ENGINE_PLUGIN_ID, first), (SECOND_PLUGIN_ID, second)] {
        engine
            .add_hosted_plugin(id, Box::new(HostedPluginSlot::new(runtime)))
            .expect("register each independent hosted effect");
        engine
            .set_effect_latency(id, LATENCY_FRAMES)
            .expect("declare each hosted effect's fixed latency");
    }
    *state.engine.lock().expect("engine") = Some(engine);
    for (id, pulse) in [("serial-wet", WET_PULSE), ("serial-dry", DRY_PULSE)] {
        state.timeline_samples.lock().expect("samples").insert(
            id.into(),
            TimelineSample {
                left: vec![pulse[0], 0.0].into(),
                right: vec![pulse[1], 0.0].into(),
                sample_rate: LIVE_RATE as f32,
            },
        );
    }

    let second_device = json!({
        "id": "d-serial-second", "name": "Harness Fx", "type": "plugin", "bypassed": false,
        "parameterValues": {}, "externalPluginId": "com.sourdaw.harness-fx",
        "externalInstanceId": SECOND_INSTANCE_ID
    });
    let mut commands = vec![
        strip("wet", json!([fx_device(), second_device])),
        strip("dry", json!([])),
    ];
    for (track, source, markers) in [
        ("wet", "serial-wet", WET_MARKERS),
        ("dry", "serial-dry", DRY_MARKERS),
    ] {
        for frame in markers {
            commands.push(json!({ "kind": "schedule-clip", "playback": {
                "trackId": track, "source": { "sourceId": source },
                "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                "fade": { "microFadeSeconds": 0 }
            } }));
        }
    }
    commands.push(json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }));
    let arrangement = batch(commands);
    let result = block_on_test(apply_graph_commands(
        arrangement.clone(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("submit the serial hosted rack and dry sibling");
    assert_eq!(result["application"], "applied", "{result}");

    let mut monitor = Vec::with_capacity(2 * LIVE_FRAMES);
    for _ in 0..LIVE_FRAMES / CALLBACK_FRAMES {
        output.service_owner_commands();
        monitor.extend_from_slice(
            output
                .render_pcm(CALLBACK_FRAMES)
                .expect("read real callback stereo PCM"),
        );
    }
    assert_eq!(monitor.len(), 2 * LIVE_FRAMES);
    assert_frames_equal(&monitor, &expected_serial_pcm(LIVE_FRAMES, 0));
    for marker in [WET_MARKERS[0], DRY_MARKERS[0]] {
        assert_eq!(monitor[2 * marker], 0.0, "no zero-latency marker");
        assert_eq!(
            monitor[2 * (marker + LATENCY_FRAMES)],
            0.0,
            "no single-insert or maximum-latency marker"
        );
    }
    assert_eq!(
        &monitor[2 * (DRY_MARKERS[0] + SERIAL_LATENCY)..][..2],
        &DRY_PULSE
    );

    let render_print = |head| {
        let bytes = block_on_test(render_graph_offline_with(
            arrangement.clone(),
            OfflineRenderRequest {
                frames: PRINT_FRAMES as u32,
                sample_rate: LIVE_RATE,
                head,
            },
            None,
            Arc::new(RecordingUiThread::start()),
            &state,
            &fx.seams(),
        ))
        .expect("print the serial hosted rack and dry sibling");
        let (samples, remainder) = bytes.as_chunks::<4>();
        assert!(remainder.is_empty(), "offline output is f32 PCM");
        let pcm: Vec<f32> = samples
            .iter()
            .map(|bytes| f32::from_le_bytes(*bytes))
            .collect();
        assert_eq!(pcm.len(), 2 * PRINT_FRAMES, "requested stereo length");
        pcm
    };
    let raw = render_print(OfflineRenderHead::EngineFrameZero);
    assert_frames_equal(&raw, &expected_serial_pcm(PRINT_FRAMES, 0));
    assert_frames_equal(&raw, &monitor[..2 * PRINT_FRAMES]);

    let trimmed = render_print(OfflineRenderHead::MasterCompensationTrimmed);
    assert_frames_equal(&trimmed, &expected_serial_pcm(PRINT_FRAMES, SERIAL_LATENCY));
    assert_frames_equal(&trimmed, &monitor[2 * SERIAL_LATENCY..]);
    for marker in DRY_MARKERS {
        assert_eq!(&trimmed[2 * marker..][..2], &DRY_PULSE);
    }
    assert_eq!(
        &trimmed[2 * WET_MARKERS[2]..][..2],
        &WET_PULSE.map(|sample| sample * LIVE_GAIN as f32 * LIVE_GAIN as f32),
        "the final wet marker remains inside the requested trimmed length"
    );
}

#[test]
fn serial_clap_inserts_sum_latency_in_callback_and_export() {
    serial_hosted_inserts_sum_latency_in_callback_and_export(Format::Clap);
}

#[test]
fn serial_vst3_inserts_sum_latency_in_callback_and_export() {
    serial_hosted_inserts_sum_latency_in_callback_and_export(Format::Vst3);
}
