//! Test-only fixtures; crate-visible only inside the tests module tree.

use super::*;

pub(crate) fn clap_return_fixture_sign(frame: usize, block: usize) -> f32 {
    if !(block - 1..2 * block + 1).contains(&frame) {
        return 0.0;
    }
    if (frame - (block - 1)) % 113 < 56 {
        1.0
    } else {
        -1.0
    }
}

pub(crate) fn verify_native_clap_aux_return(descriptor_id: &str, return_b_first: bool) {
    use daw_engine::timeline::ClapAuxReturnReadiness;
    use sourdaw_harness_fx::{CLAP_AUX_A_PORT_ID, CLAP_AUX_B_PORT_ID};

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    let fx = InstalledFx::create("clap-aux-return");
    let mut device = fx_device();
    device["externalPluginId"] = json!(descriptor_id);
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let state = AppState::default();
    let hosted = attach(
        &state,
        live_runtime(&fx, Format::Clap, descriptor_id),
        fx.instrument_resolution(Format::Clap, descriptor_id),
        DeviceKind::Generator,
    );
    engine
        .add_hosted_plugin(
            ENGINE_PLUGIN_ID,
            Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
        )
        .expect("register the multi-output instrument");
    *state.engine.lock().expect("engine") = Some(engine);
    let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
        .expect("read the loaded fixture's stereo auxiliary output witnesses");
    assert_eq!(
        ports
            .iter()
            .map(|port| (port.port_id, port.name.as_str()))
            .collect::<Vec<_>>(),
        if return_b_first {
            [
                (CLAP_AUX_B_PORT_ID, "Return B"),
                (CLAP_AUX_A_PORT_ID, "Return A"),
            ]
        } else {
            [
                (CLAP_AUX_A_PORT_ID, "Return A"),
                (CLAP_AUX_B_PORT_ID, "Return B"),
            ]
        }
    );
    let apply = |commands| {
        block_on_test(apply_graph_commands(
            batch(commands),
            &state,
            &CrumbsState::default(),
        ))
        .expect("submit the graph batch")
    };
    let create_bus = |id: &str| {
        json!({ "kind": "create-bus-strip", "busId": id, "name": id,
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false,
                           "vcaMultiplier": 1 }, "devices": [], "honorMuted": true, "contributesAudio": true })
    };
    let note = |frame: usize, is_note_on: bool| {
        json!({ "time": frame as f64 / LIVE_RATE, "note": 60, "velocity": 127,
                "channel": 0, "isNoteOn": is_note_on })
    };
    // A silent upstream bus makes Return ready before the instrument without the aux edge.
    let result = apply(vec![
        create_bus("return"),
        create_bus("upstream"),
        strip("t1", json!([device])),
        json!({ "kind": "set-track-output", "trackId": "upstream",
                "target": { "kind": "track", "trackId": "t1" } }),
        schedule_notes(vec![note(BLOCK - 1, true), note(2 * BLOCK + 1, false)]),
    ]);
    assert_eq!(result["application"], "applied", "{result}");
    output.render(1).expect("settle the stopped topology");
    let connect = |port_id, layout_witness: &str| {
        json!({
            "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": "return",
            "source": { "deviceId": "d-fx", "instanceId": INSTANCE, "layoutWitness": layout_witness, "portId": port_id }
        })
    };
    let layout = &ports[1].layout_witness;
    let assert_applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
    let assert_refused = |result: Value, reason: &str| {
        assert_eq!(result["application"], "not-applied", "{result}");
        assert!(
            result["reason"]
                .as_str()
                .unwrap_or_default()
                .contains(reason),
            "{result}"
        );
    };
    assert_refused(apply(vec![connect(0, layout)]), "stale or unavailable");
    assert_refused(
        apply(vec![connect(CLAP_AUX_A_PORT_ID, "stale")]),
        "stale or unavailable",
    );

    let play =
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false });
    let stop = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
    let reverse = json!({ "kind": "set-track-output", "trackId": "return",
        "target": { "kind": "bus", "busId": "upstream" } });
    let disconnect = json!({ "kind": "disconnect-clap-aux-return" });
    let programme = [0.125, -0.0625];
    let return_a = [0.0625, 0.125];
    let return_b = [-0.09375, 0.03125];

    // A route that already runs back to the instrument prevents adding the aux edge.
    assert_applied(apply(vec![reverse.clone()]));
    output.render(1).expect("settle the reverse edge");
    assert_refused(apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]), "cycle");
    assert_applied(apply(vec![
        json!({ "kind": "set-track-output", "trackId": "return",
        "target": { "kind": "master" } }),
    ]));
    output
        .render(1)
        .expect("restore the Bus's ordinary Master output");

    assert_applied(apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]));
    output.render(1).expect("settle the return command");
    assert_eq!(
        state
            .engine
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .transport_position_snapshot()
            .clap_aux_return_readiness
            .into_iter()
            .flatten()
            .next()
            .map(|(_, readiness)| readiness),
        Some(ClapAuxReturnReadiness::Ready)
    );
    // A later ordinary edge must also account for the installed return.
    assert_refused(apply(vec![reverse]), "cycle");

    let write = |track_id: &str, kind: &str, value: f32| {
        json!({
            "kind": "write-parameter", "target": { "kind": kind, "trackId": track_id },
            "write": { "shape": "step", "time": 0, "value": value }
        })
    };
    let assert_playback = |output: &mut daw_engine::CaptureLifecycleDriver, expected: [f32; 2]| {
        for block in 0..3 {
            output.service_owner_commands();
            let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                .expect("native stereo callback PCM");
            assert_eq!(pcm.len(), BLOCK * 2);
            for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                let frame = block * BLOCK + offset;
                let expected = if (BLOCK - 1..2 * BLOCK + 1).contains(&frame) {
                    let phase = frame - (BLOCK - 1);
                    let sign = if phase % 113 < 56 { 1.0 } else { -1.0 };
                    expected.map(|sample| sample * sign)
                } else {
                    [0.0; 2]
                };
                for (sample, expected) in actual.iter().zip(expected) {
                    assert!(
                        (sample - expected).abs() <= 1e-6,
                        "frame {frame}: {actual:?} differs ({sample} vs {expected})"
                    );
                }
            }
        }
    };
    let verify = |output: &mut daw_engine::CaptureLifecycleDriver, expected: [f32; 2]| {
        assert_playback(output, expected);
        assert_applied(apply(vec![stop.clone()]));
        output.render(1).expect("settle stopped transport");
    };
    assert_applied(apply(vec![play.clone()]));
    assert_refused(apply(vec![disconnect.clone()]), "settled stopped transport");
    verify(&mut output, [0.1875, 0.0625]);

    // For these passes the source fader is at zero, so the stereo Master read
    // independently exposes exactly the Bus's post-control PCM.
    assert_applied(apply(vec![write("t1", "track-fader", 0.0), play.clone()]));
    verify(&mut output, return_a);
    assert_applied(apply(vec![
        write("return", "track-fader", 0.5),
        play.clone(),
    ]));
    verify(&mut output, return_a.map(|sample| sample * 0.5));
    assert_applied(apply(vec![
        write("return", "track-fader", 1.0),
        write("return", "track-pan", 25.0),
        play.clone(),
    ]));
    let split = return_a[0] * std::f32::consts::FRAC_1_SQRT_2;
    verify(&mut output, [split, return_a[1] + split]);

    // Settle the ordinary Bus mute glide while parked, before observing PCM.
    assert_applied(apply(vec![write("return", "track-mute-gate", 0.0)]));
    for _ in 0..8 {
        output.render(BLOCK).expect("settle the mute glide");
    }
    assert_applied(apply(vec![write("t1", "track-fader", 1.0), play.clone()]));
    verify(&mut output, programme);
    assert_applied(apply(vec![
        write("return", "track-mute-gate", 1.0),
        write("return", "track-pan", 0.0),
    ]));
    for _ in 0..8 {
        output.render(BLOCK).expect("settle the unmute glide");
    }

    assert_applied(apply(vec![connect(CLAP_AUX_B_PORT_ID, layout)]));
    output.render(1).expect("settle the alternative row");
    assert_applied(apply(vec![play.clone()]));
    verify(
        &mut output,
        [programme[0] + return_b[0], programme[1] + return_b[1]],
    );
    assert_applied(apply(vec![disconnect]));
    output.render(1).expect("settle the disconnection");
    assert_applied(apply(vec![play.clone()]));
    verify(&mut output, programme);

    assert_applied(apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]));
    output.render(1).expect("settle the restored return");
    let readiness = || {
        state
            .engine
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .transport_position_snapshot()
            .clap_aux_return_readiness
            .into_iter()
            .flatten()
            .next()
            .map(|(_, readiness)| readiness)
    };
    let unserved_before = hosted.unserved_blocks();
    hosted
        .try_with_control(Duration::from_millis(20), |_| {
            assert_no_alloc::assert_no_alloc(|| output.render_pcm(1)).map(|_| ())
        })
        .expect("render one callback while the hosted process claim is contended");
    assert!(hosted.unserved_blocks() > unserved_before);
    assert_eq!(readiness(), Some(ClapAuxReturnReadiness::Ready));
    hosted
        .try_with_control(Duration::from_millis(20), |plugin| match plugin {
            daw_plugin_host::HostedRuntime::Clap(plugin) => {
                plugin.reactivate_for_latency().map(|_| ())
            }
            daw_plugin_host::HostedRuntime::Vst3(_) => panic!("the fixture must be CLAP"),
        })
        .expect("restart the same plugin with its previous port table");
    assert_refused(
        apply(vec![connect(CLAP_AUX_A_PORT_ID, layout)]),
        "stale or unavailable",
    );
    assert_applied(apply(vec![play]));
    assert_playback(&mut output, programme);
    assert_eq!(
        readiness(),
        Some(ClapAuxReturnReadiness::ActivationInvalidated),
        "the rolling callback publishing programme-only PCM must mark the hosted activation invalid"
    );
    let position =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .expect("the normal transport read exposes the callback observation");
    let wire = serde_json::to_value(position).expect("the transport observation serializes");
    assert_eq!(wire["playing"], true);
    assert_eq!(
        wire["clapAuxReturnReadiness"]["return"],
        "activation-invalidated"
    );
}
