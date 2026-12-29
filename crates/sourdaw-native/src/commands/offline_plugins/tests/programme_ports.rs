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
