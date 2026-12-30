//! A track output reaching the hosted programme ports on the native callback.

use super::support::*;
use super::*;

// Load each binary through the hosted runtime that owns the device slot,
// then exercise the cross-strip connection on the native output callback.
#[test]
fn a_track_output_reaches_the_hosted_programme_ports_on_the_native_callback() {
    use daw_plugin_host::traits::{
        AudioPortConnection, AudioPortDirection, AudioPortIdentity, AudioPortRole,
    };

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const RENDERED: usize = 8 * BLOCK;
    let sources = [
        ("first", BLOCK - 1, [0.75, -0.25]),
        ("second", 2 * BLOCK + 17, [-0.375, 0.625]),
    ];
    for format in [Format::Clap, Format::Vst3] {
        let fx = InstalledFx::create(&format!("routed-programme-{format:?}"));
        let (mut engine, mut output) =
            daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
        let (state, hosted) = state_with_live_fx(&fx, format);
        let ports = hosted
            .with_control(Duration::from_secs(2), |runtime| {
                runtime.audio_ports().map(<[_]>::to_vec)
            })
            .expect("the instance has an active port layout");
        assert_eq!(ports.len(), 2, "{format:?}");
        for (direction, clap_name) in [
            (AudioPortDirection::Input, "Input"),
            (AudioPortDirection::Output, "Output"),
        ] {
            let port = ports
                .iter()
                .find(|port| port.direction == direction)
                .unwrap();
            assert_eq!(port.role, Some(AudioPortRole::Main), "{format:?}");
            assert_eq!(port.channels, Some(2), "{format:?}");
            let identity = port.availability.as_ref().expect("usable programme port");
            assert_eq!(
                port.connection,
                AudioPortConnection::Programme,
                "{format:?}"
            );
            match format {
                Format::Clap => {
                    assert_eq!(port.name.as_deref(), Some(clap_name));
                    assert_eq!(*identity, AudioPortIdentity::Clap(0));
                }
                Format::Vst3 => {
                    assert_eq!(port.name.as_deref(), Some("Main"));
                    assert!(matches!(identity, AudioPortIdentity::Vst3Live(_)));
                }
            }
        }

        engine
            .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
            .expect("register the inspected instance as a hosted slot");
        *state.engine.lock().expect("engine") = Some(engine);
        let mut commands = vec![strip("return", json!([fx_device()]))];
        let mut dry = vec![[0.0; 2]; RENDERED];
        for (track, frame, [left, right]) in sources {
            state.timeline_samples.lock().expect("samples").insert(
                track.into(),
                TimelineSample {
                    left: vec![left, 0.0].into(),
                    right: vec![right, 0.0].into(),
                    sample_rate: LIVE_RATE as f32,
                },
            );
            commands.extend([
                strip(track, json!([])),
                json!({ "kind": "set-track-output", "trackId": track,
                        "target": { "kind": "track", "trackId": "return" } }),
                json!({ "kind": "schedule-clip", "playback": {
                    "trackId": track, "source": { "sourceId": track },
                    "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                    "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                    "fade": { "microFadeSeconds": 0 } } }),
            ]);
            dry[frame] = [left, right];
        }
        commands.push(json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }));
        let result = block_on_test(apply_graph_commands(
            batch(commands),
            &state,
            &CrumbsState::default(),
        ))
        .expect("submit the route to the native graph");
        assert_eq!(result["application"], "applied", "{result}");

        let expected = [0, 1].map(|channel| {
            let signal: Vec<_> = dry.iter().map(|stereo| stereo[channel]).collect();
            through_the_effect(&signal, |_| LIVE_GAIN as f32)
        });
        for first_frame in (0..RENDERED).step_by(BLOCK) {
            output.service_owner_commands();
            let pcm = output
                .render_pcm(BLOCK)
                .expect("native stereo callback PCM");
            assert_eq!(pcm.len(), BLOCK * 2);
            let (frames, _) = pcm.as_chunks::<2>();
            for (offset, samples) in frames.iter().enumerate() {
                let frame = first_frame + offset;
                assert_eq!(
                    *samples,
                    [expected[0][frame], expected[1][frame]],
                    "{format:?} frame {frame}",
                );
            }
        }
    }
}

#[test]
fn rolling_hosted_bus_reroutes_only_the_selected_feeder() {
    const BLOCK: usize = 512;
    const FRAMES: usize = 2 * BLOCK;
    let pulses = [
        ("a", [0.75, -0.25], [100, 650]),
        ("b", [-0.375, 0.625], [412, 700]),
        ("dry", [0.125, -0.5], [230, 800]),
    ];
    for format in [Format::Clap, Format::Vst3] {
        let fx = InstalledFx::create(&format!("reroute-feeder-{format:?}"));
        let (mut engine, mut output) =
            daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
        let (state, hosted) = state_with_live_fx(&fx, format);
        engine
            .add_hosted_plugin(ENGINE_PLUGIN_ID, Box::new(HostedPluginSlot::new(hosted)))
            .expect("register hosted effect");
        engine
            .set_effect_latency(ENGINE_PLUGIN_ID, LATENCY_FRAMES)
            .expect("effect latency");
        *state.engine.lock().expect("engine") = Some(engine);
        let crumbs = CrumbsState::default();
        let mut commands = vec![
            json!({ "kind": "create-bus-strip", "busId": "bus", "name": "bus",
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [fx_device()], "honorMuted": true, "contributesAudio": true }),
            strip("master", json!([])),
            json!({ "kind": "set-track-output", "trackId": "bus", "target": { "kind": "track", "trackId": "master" } }),
        ];
        let mut wet = vec![[0.0_f32; 2]; FRAMES];
        let mut direct = vec![[0.0_f32; 2]; FRAMES];
        for (track, samples, positions) in pulses {
            state.timeline_samples.lock().expect("samples").insert(
                track.into(),
                TimelineSample {
                    left: vec![samples[0], 0.0].into(),
                    right: vec![samples[1], 0.0].into(),
                    sample_rate: LIVE_RATE as f32,
                },
            );
            commands.push(strip(track, json!([])));
            let target = if track == "dry" {
                json!({ "kind": "track", "trackId": "master" })
            } else {
                json!({ "kind": "bus", "busId": "bus" })
            };
            commands
                .push(json!({ "kind": "set-track-output", "trackId": track, "target": target }));
            for frame in positions {
                commands.push(json!({ "kind": "schedule-clip", "playback": {
                    "trackId": track, "source": { "sourceId": track },
                    "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                    "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                    "fade": { "microFadeSeconds": 0 } } }));
                if track == "dry" || (track == "b" && frame >= BLOCK) {
                    direct[frame + LATENCY_FRAMES] = samples;
                } else {
                    wet[frame] = samples;
                }
            }
        }
        commands.push(json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }));
        let setup =
            block_on_test(apply_graph_commands(batch(commands), &state, &crumbs)).expect("setup");
        assert_eq!(setup["application"], "applied", "{setup}");
        let expected = [0, 1].map(|channel| {
            let input: Vec<_> = wet.iter().map(|frame| frame[channel]).collect();
            through_the_effect(&input, |_| LIVE_GAIN as f32)
        });
        let snapshot = || {
            state
                .engine
                .lock()
                .unwrap()
                .as_mut()
                .unwrap()
                .transport_position_snapshot()
        };
        for block in 0..2 {
            let fence = if block == 1 {
                let before = snapshot();
                assert!(before.playing);
                assert_eq!(before.playhead_frame, BLOCK as u64);
                let edit = block_on_test(apply_graph_commands(
                    batch(vec![json!({
                        "kind": "set-track-output", "trackId": "b",
                        "target": { "kind": "track", "trackId": "master" }
                    })]),
                    &state,
                    &crumbs,
                ))
                .expect("reroute B");
                assert_eq!(edit["application"], "applied", "{edit}");
                let fence = edit["admittedBatch"].as_u64().expect("reroute fence");
                assert!(fence > before.batches_applied);
                assert_eq!(snapshot().batches_applied, before.batches_applied);
                Some(fence)
            } else {
                None
            };
            output.service_owner_commands();
            let pcm = output
                .render_pcm(BLOCK)
                .expect("native stereo callback PCM");
            assert_eq!(pcm.len(), 2 * BLOCK);
            for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                let frame = block * BLOCK + offset;
                assert_eq!(
                    *actual,
                    [
                        expected[0][frame] + direct[frame][0],
                        expected[1][frame] + direct[frame][1]
                    ],
                    "{format:?} frame {frame}"
                );
            }
            if block == 0 {
                assert_eq!(
                    snapshot().batches_applied,
                    setup["admittedBatch"].as_u64().unwrap()
                );
            }
            if let Some(fence) = fence {
                let after = snapshot();
                assert!(after.playing);
                assert_eq!(after.batches_applied, fence);
                assert_eq!(after.playhead_frame, FRAMES as u64);
            }
        }
    }
}
