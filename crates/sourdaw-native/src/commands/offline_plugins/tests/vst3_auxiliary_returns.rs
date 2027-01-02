//! VST3 auxiliary returns: discovery, name-based resolution across reordered
//! layouts, bus fader/pan/mute isolation, rolling and stopped disconnects, and
//! reactivation invalidation.

use super::support::*;
use super::*;

#[test]
fn native_vst3_auxiliary_returns_isolate_buses_and_survive_reordered_layouts() {
    use crate::commands::graph::apply_live_batch;
    use crate::host::ui_thread::call_on_ui_thread;
    use daw_engine::timeline::ClapAuxReturnReadiness;
    use sourdaw_harness_fx::{VST3_AUX_INSTRUMENT_CLASS_ID, VST3_AUX_REORDERED_CLASS_ID};

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const PROGRAMME: [f32; 2] = [0.125, -0.0625];
    const MONO: [f32; 2] = [0.09375, 0.09375];
    const STEREO: [f32; 2] = [-0.09375, 0.03125];
    const SILENCE: [f32; 2] = [0.0; 2];

    for class_id in [VST3_AUX_INSTRUMENT_CLASS_ID, VST3_AUX_REORDERED_CLASS_ID] {
        let ui = Arc::new(RecordingUiThread::start());
        let fx = InstalledFx::create("vst3-aux-returns");
        let descriptor_id = format_class_id(&class_id);
        let bundle = fx.vst3_bundle.clone();
        let class = descriptor_id.clone();
        let mut wrapper = call_on_ui_thread(ui.as_ref(), move || {
            Vst3Wrapper::new(&bundle, &class, LIVE_RATE)
        })
        .expect("construct VST3 instrument on UI thread")
        .expect("instantiate VST3 aux instrument");
        let silence = [0.0f32; 64];
        let (mut init_l, mut init_r) = ([0.0f32; 64], [0.0f32; 64]);
        {
            let inputs: [&[f32]; 2] = [&silence, &silence];
            let mut outputs: [&mut [f32]; 2] = [&mut init_l, &mut init_r];
            HostedPluginRuntime::process_with_parameter_updates(
                &mut wrapper,
                &inputs,
                &mut outputs,
                64,
                &[HostParameterUpdate {
                    param_id: GAIN_PARAM_ID,
                    value: LIVE_GAIN,
                    sample_offset: 0,
                }],
            );
        }

        let mut device = fx_device();
        device["externalPluginId"] = json!(descriptor_id);
        let (mut engine, mut output) =
            daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
        let state = AppState::default();
        let hosted = attach(
            &state,
            wrapper.into(),
            fx.instrument_resolution(Format::Vst3, &descriptor_id),
            DeviceKind::Generator,
        );
        engine
            .add_hosted_plugin(
                ENGINE_PLUGIN_ID,
                Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
            )
            .expect("register VST3 aux instrument");
        *state.engine.lock().expect("engine") = Some(engine);

        let ports = crate::commands::plugins::read_vst3_aux_outputs(INSTANCE, &state)
            .expect("read VST3 aux outputs");
        let expected_names = if class_id == VST3_AUX_INSTRUMENT_CLASS_ID {
            [("Mono Return", 1), ("Return B", 2)]
        } else {
            [("Return B", 2), ("Mono Return", 1)]
        };
        assert_eq!(
            ports
                .iter()
                .map(|port| (port.port_name.as_str(), port.channel_count))
                .collect::<Vec<_>>(),
            expected_names
        );
        let witness = &ports[0].layout_witness;
        assert_eq!(&ports[1].layout_witness, witness);

        let crumbs = CrumbsState::default();
        let apply = |commands| {
            block_on_test(apply_live_batch(
                batch(commands),
                &state,
                &crumbs,
                Some(ui.as_ref()),
            ))
            .expect("submit live batch")
        };
        let create_bus = |id: &str| {
            json!({
                "kind": "create-bus-strip", "busId": id, "name": id,
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [], "honorMuted": true, "contributesAudio": true
            })
        };
        let note = |frame: usize, is_note_on: bool| {
            json!({
                "time": frame as f64 / LIVE_RATE,
                "note": 60, "velocity": 127, "channel": 0, "isNoteOn": is_note_on
            })
        };
        let applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
        let refused = |result: Value| assert_eq!(result["application"], "not-applied", "{result}");

        applied(apply(vec![
            create_bus("return-a"),
            create_bus("return-b"),
            create_bus("spare"),
            create_bus("upstream"),
            strip("t1", json!([device])),
            json!({ "kind": "set-track-output", "trackId": "upstream",
                    "target": { "kind": "track", "trackId": "t1" } }),
            schedule_notes(vec![note(BLOCK - 1, true), note(2 * BLOCK + 1, false)]),
        ]));
        let bus_ids = ["return-a", "return-b"].map(|id| {
            state
                .graph
                .lock()
                .unwrap()
                .bus_native_id(id)
                .expect("bus native id")
        });
        output.render(1).expect("settle stopped topology");

        let connect = |bus_id: &str, port_name: &str, layout: &str| {
            json!({
                "kind": "connect-vst3-aux-return",
                "sourceTrackId": "t1",
                "busId": bus_id,
                "source": {
                    "deviceId": "d-fx",
                    "instanceId": INSTANCE,
                    "portName": port_name,
                    "layoutWitness": layout
                }
            })
        };
        let play = json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false });
        let stop = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
        let write = |id: &str, kind: &str, value: f32| {
            json!({
                "kind": "write-parameter",
                "target": { "kind": kind, "trackId": id },
                "write": { "shape": "step", "time": 0, "value": value }
            })
        };

        let verify = |output: &mut daw_engine::CaptureLifecycleDriver,
                      master: [f32; 2],
                      buses: [[f32; 2]; 2],
                      pan: bool| {
            for block in 0..3 {
                output.service_owner_commands();
                let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                    .expect("callback PCM")
                    .to_vec();
                for (bus_id, expected) in bus_ids.into_iter().zip(buses) {
                    let (left, right) = output.bus_input(bus_id, BLOCK).expect("bus input");
                    for offset in 0..BLOCK {
                        let frame = block * BLOCK + offset;
                        let sign = clap_return_fixture_sign(frame, BLOCK);
                        assert_eq!(
                            [left[offset], right[offset]],
                            expected.map(|sample| sample * sign),
                            "{descriptor_id} Bus {bus_id} frame {frame}"
                        );
                    }
                }
                for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                    let frame = block * BLOCK + offset;
                    let sign = clap_return_fixture_sign(frame, BLOCK);
                    let expected = master.map(|sample| sample * sign);
                    if pan {
                        for ch in 0..2 {
                            assert!(
                                (actual[ch] - expected[ch]).abs() <= 1e-6,
                                "{descriptor_id} master frame {frame}: {actual:?} vs {expected:?}"
                            );
                        }
                    } else {
                        assert_eq!(*actual, expected, "{descriptor_id} master frame {frame}");
                    }
                }
            }
            applied(apply(vec![stop.clone()]));
            output.render(1).expect("settle stop");
        };

        // Invalid names, non-standalone batches, cycles, and stale witnesses are refused before altering state.
        refused(apply(vec![connect("return-a", "", witness)]));
        refused(apply(vec![connect("return-a", "Main", witness)]));
        refused(apply(vec![connect("return-a", "Missing", witness)]));
        refused(apply(vec![connect("return-a", "Mono Return", "stale")]));
        let non_standalone = apply(vec![
            connect("return-a", "Mono Return", witness),
            write("return-a", "track-fader", 1.0),
        ]);
        refused(non_standalone.clone());
        assert!(
            non_standalone["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("after the native topology has settled"),
            "{non_standalone}"
        );

        applied(apply(vec![json!({
            "kind": "set-track-output",
            "trackId": "return-a",
            "target": { "kind": "bus", "busId": "upstream" }
        })]));
        output.render(1).expect("settle reverse edge");
        let cycle = apply(vec![connect("return-a", "Mono Return", witness)]);
        refused(cycle.clone());
        assert!(
            cycle["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("cycle"),
            "{cycle}"
        );
        applied(apply(vec![json!({
            "kind": "set-track-output",
            "trackId": "return-a",
            "target": { "kind": "master" }
        })]));
        output.render(1).expect("restore return-a master output");

        let conn_a = apply(vec![connect("return-a", "Mono Return", witness)]);
        applied(conn_a.clone());
        output.render(1).expect("settle return-a");

        let conn_b = apply(vec![connect("return-b", "Return B", witness)]);
        let incarnation = conn_b["engineIncarnation"]
            .as_str()
            .expect("engineIncarnation")
            .to_owned();
        applied(conn_b.clone());
        output.render(1).expect("settle return-b");

        // Rolling disconnect is refused while stopped.
        let stopped_live_disconnect = apply(vec![json!({
            "kind": "disconnect-live-vst3-aux-return",
            "busId": "return-a",
            "engineIncarnation": incarnation,
            "connectedBatch": conn_a["admittedBatch"]
        })]);
        refused(stopped_live_disconnect.clone());
        assert!(
            stopped_live_disconnect["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("Try disconnecting"),
            "{stopped_live_disconnect}"
        );

        // Duplicate port and 3rd bus capacity refusals.
        refused(apply(vec![connect("spare", "Mono Return", witness)]));
        refused(apply(vec![connect("return-a", "Return B", witness)]));

        // Main + Mono Return + Return B sum cleanly on Master and stay isolated on Buses.
        applied(apply(vec![play.clone()]));
        verify(
            &mut output,
            [
                PROGRAMME[0] + MONO[0] + STEREO[0],
                PROGRAMME[1] + MONO[1] + STEREO[1],
            ],
            [MONO, STEREO],
            false,
        );

        // Fader, pan, and mute isolation across Main and Return buses.
        applied(apply(vec![
            write("t1", "track-fader", 0.0),
            write("return-b", "track-fader", 0.0),
            play.clone(),
        ]));
        verify(&mut output, MONO, [MONO, STEREO], false);

        applied(apply(vec![
            write("return-a", "track-fader", 0.5),
            write("return-b", "track-fader", 0.0),
            play.clone(),
        ]));
        verify(
            &mut output,
            MONO.map(|sample| sample * 0.5),
            [MONO, STEREO],
            false,
        );

        applied(apply(vec![
            write("return-a", "track-fader", 1.0),
            write("return-a", "track-pan", 25.0),
            play.clone(),
        ]));
        let split = MONO[0] * std::f32::consts::FRAC_1_SQRT_2;
        verify(&mut output, [split, MONO[1] + split], [MONO, STEREO], true);

        applied(apply(vec![write("return-a", "track-mute-gate", 0.0)]));
        for _ in 0..8 {
            output.render(BLOCK).expect("settle mute");
        }
        applied(apply(vec![
            write("t1", "track-fader", 1.0),
            write("return-b", "track-fader", 1.0),
            play.clone(),
        ]));
        verify(
            &mut output,
            [PROGRAMME[0] + STEREO[0], PROGRAMME[1] + STEREO[1]],
            [MONO, STEREO],
            false,
        );
        applied(apply(vec![
            write("return-a", "track-mute-gate", 1.0),
            write("return-a", "track-pan", 0.0),
        ]));
        for _ in 0..8 {
            output.render(BLOCK).expect("settle unmute");
        }

        // Rolling disconnect while playing removes return-a while leaving return-b active.
        applied(apply(vec![play.clone()]));
        output.service_owner_commands();
        let _ = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
            .expect("render rolling block 0");
        let while_playing = apply(vec![connect("spare", "Mono Return", witness)]);
        refused(while_playing.clone());
        assert!(
            while_playing["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("settled stopped transport"),
            "{while_playing}"
        );
        let wrong_batch = apply(vec![json!({
            "kind": "disconnect-live-vst3-aux-return",
            "busId": "return-a",
            "engineIncarnation": incarnation,
            "connectedBatch": conn_a["admittedBatch"].as_u64().unwrap() + 999
        })]);
        refused(wrong_batch.clone());
        assert!(
            wrong_batch["reason"]
                .as_str()
                .unwrap_or_default()
                .contains("stale or unavailable"),
            "{wrong_batch}"
        );
        let rolling_remove = apply(vec![json!({
            "kind": "disconnect-live-vst3-aux-return",
            "busId": "return-a",
            "engineIncarnation": incarnation,
            "connectedBatch": conn_a["admittedBatch"]
        })]);
        applied(rolling_remove);
        output.service_owner_commands();
        let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
            .expect("render rolling block 1")
            .to_vec();
        let (a_l, a_r) = output.bus_input(bus_ids[0], BLOCK).expect("bus a input");
        let (b_l, b_r) = output.bus_input(bus_ids[1], BLOCK).expect("bus b input");
        for offset in 0..BLOCK {
            let frame = BLOCK + offset;
            let sign = clap_return_fixture_sign(frame, BLOCK);
            assert_eq!([a_l[offset], a_r[offset]], SILENCE);
            assert_eq!(
                [b_l[offset], b_r[offset]],
                STEREO.map(|sample| sample * sign)
            );
            let master = &pcm[offset * 2..offset * 2 + 2];
            assert_eq!(
                master,
                &[
                    (PROGRAMME[0] + STEREO[0]) * sign,
                    (PROGRAMME[1] + STEREO[1]) * sign
                ]
            );
        }
        applied(apply(vec![stop.clone()]));
        output.render(1).expect("settle stop after rolling remove");

        // Stopped disconnect removes return-b.
        applied(apply(vec![json!({
            "kind": "disconnect-vst3-aux-return",
            "busId": "return-b",
            "engineIncarnation": incarnation
        })]));
        output.render(1).expect("settle stopped disconnect");
        applied(apply(vec![play.clone()]));
        verify(&mut output, PROGRAMME, [SILENCE, SILENCE], false);

        // Reconnect, then reactivate_for_latency invalidates active returns.
        applied(apply(vec![connect("return-a", "Mono Return", witness)]));
        output.render(1).expect("settle reconnected return");
        hosted
            .with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), |plugin| match plugin {
                daw_plugin_host::HostedRuntime::Vst3(plugin) => {
                    plugin.reactivate_for_latency().map(|_| ())
                }
                daw_plugin_host::HostedRuntime::Clap(_) => panic!("expected VST3"),
            })
            .expect("reactivate on UI thread")
            .expect("reactivate succeeds");

        refused(apply(vec![connect("return-a", "Mono Return", witness)]));
        applied(apply(vec![play]));
        verify(&mut output, PROGRAMME, [SILENCE, SILENCE], false);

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
            Some(ClapAuxReturnReadiness::ActivationInvalidated)
        );
        let position =
            block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                .expect("transport readiness payload");
        let wire = serde_json::to_value(position).expect("serialize transport position");
        assert_eq!(
            wire["clapAuxReturnReadiness"]["return-a"],
            "activation-invalidated"
        );

        drop(state);
        drop(output);
        assert_eq!(Arc::strong_count(&hosted), 1);
        call_on_ui_thread(ui.as_ref(), move || drop(hosted))
            .expect("release VST3 fixture on UI thread");
    }
}
