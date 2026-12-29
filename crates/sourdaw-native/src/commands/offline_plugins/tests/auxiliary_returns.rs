//! CLAP auxiliary returns: programme and selected port, reordered ports, mono
//! layouts and distinct buses in both orders.

use super::support::*;
use super::*;

#[test]
fn native_clap_auxiliary_return_preserves_programme_and_selected_port() {
    verify_native_clap_aux_return(sourdaw_harness_fx::CLAP_AUX_INSTRUMENT_PLUGIN_ID, true);
}

#[test]
fn native_clap_auxiliary_return_follows_the_same_id_with_reordered_ports() {
    verify_native_clap_aux_return(sourdaw_harness_fx::CLAP_AUX_REORDERED_PLUGIN_ID, false);
}

#[test]
fn native_clap_auxiliary_return_accepts_mono_layouts() {
    use daw_engine::timeline::ClapAuxReturnReadiness;
    use sourdaw_harness_fx::{
        CLAP_AUX_B_PORT_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID, CLAP_MONO_AUX_PLUGIN_ID,
        CLAP_MONO_AUX_PORT_ID,
    };
    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    for descriptor_id in [CLAP_MONO_AUX_PLUGIN_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID] {
        let fx = InstalledFx::create("clap-mono-aux-return");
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
        let raw = hosted
            .with_control(Duration::from_secs(2), |runtime| {
                runtime.audio_ports().map(<[_]>::to_vec)
            })
            .expect("active port layout");
        let mono = raw
            .iter()
            .find(|port| port.name.as_deref() == Some("Mono Return"))
            .expect("declared mono");
        assert_eq!(mono.channels, Some(1));
        let stereo = raw
            .iter()
            .find(|port| port.name.as_deref() == Some("Return B"))
            .expect("declared stereo");
        assert_eq!(stereo.channels, Some(2));
        engine
            .add_hosted_plugin(
                ENGINE_PLUGIN_ID,
                Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
            )
            .expect("register instrument");
        *state.engine.lock().expect("engine") = Some(engine);
        let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
            .expect("active stereo witness");
        assert_eq!(ports.len(), 2);
        assert!(ports
            .iter()
            .any(|port| port.port_id == CLAP_MONO_AUX_PORT_ID && port.channel_count == 1));
        assert!(ports
            .iter()
            .any(|port| port.port_id == CLAP_AUX_B_PORT_ID && port.channel_count == 2));
        let witness = &ports
            .iter()
            .find(|port| port.port_id == CLAP_AUX_B_PORT_ID)
            .expect("stereo witness")
            .layout_witness;
        let apply = |commands| {
            block_on_test(apply_graph_commands(
                batch(commands),
                &state,
                &CrumbsState::default(),
            ))
            .expect("submit graph")
        };
        let create_bus = |id: &str| json!({ "kind": "create-bus-strip", "busId": id, "name": id, "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 }, "devices": [], "honorMuted": true, "contributesAudio": true });
        let note = |frame: usize, is_note_on: bool| json!({ "time": frame as f64 / LIVE_RATE, "note": 60, "velocity": 127, "channel": 0, "isNoteOn": is_note_on });
        let applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
        applied(apply(vec![
            create_bus("return"),
            create_bus("upstream"),
            strip("t1", json!([device])),
            json!({ "kind": "set-track-output", "trackId": "upstream", "target": { "kind": "track", "trackId": "t1" } }),
            schedule_notes(vec![note(BLOCK - 1, true), note(2 * BLOCK + 1, false)]),
        ]));
        let bus_id = state.graph.lock().unwrap().bus_native_id("return").unwrap();
        output.render(1).expect("settle stopped graph");
        let connect = || json!({ "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": "return", "source": { "deviceId": "d-fx", "instanceId": INSTANCE, "layoutWitness": witness, "portId": CLAP_MONO_AUX_PORT_ID } });
        applied(apply(vec![connect()]));
        let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
            .expect("updated options");
        assert!(ports
            .iter()
            .any(|port| port.port_id == CLAP_MONO_AUX_PORT_ID && port.name == "Mono Return"));
        output.render(1).expect("settle return");
        let play = json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false });
        let stop = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
        let write = |id: &str, kind: &str, value: f32| json!({ "kind": "write-parameter", "target": { "kind": kind, "trackId": id }, "write": { "shape": "step", "time": 0, "value": value } });
        let verify = |output: &mut daw_engine::CaptureLifecycleDriver,
                      master: [f32; 2],
                      bus: [f32; 2],
                      pan: bool| {
            for block in 0..3 {
                output.service_owner_commands();
                let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                    .expect("callback PCM")
                    .to_vec();
                let (left, right) = output.bus_input(bus_id, BLOCK).expect("rendered bus input");
                for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                    let frame = block * BLOCK + offset;
                    let sign = if (BLOCK - 1..2 * BLOCK + 1).contains(&frame) {
                        if (frame - (BLOCK - 1)) % 113 < 56 {
                            1.0
                        } else {
                            -1.0
                        }
                    } else {
                        0.0
                    };
                    let expected = master.map(|sample| sample * sign);
                    if pan {
                        for channel in 0..2 {
                            assert!(
                                (actual[channel] - expected[channel]).abs() <= 1e-6,
                                "{descriptor_id} master frame {frame}: {actual:?} vs {expected:?}"
                            );
                        }
                    } else {
                        assert_eq!(*actual, expected, "{descriptor_id} master frame {frame}");
                    }
                    assert_eq!(
                        [left[offset], right[offset]],
                        bus.map(|sample| sample * sign),
                        "{descriptor_id} bus frame {frame}"
                    );
                }
            }
            applied(apply(vec![stop.clone()]));
            output.render(1).expect("settle stop");
        };
        let mono = [0.09375, 0.09375];
        let programme = [0.125, -0.0625];
        applied(apply(vec![write("t1", "track-fader", 0.0), play.clone()]));
        verify(&mut output, mono, mono, false);
        applied(apply(vec![write("t1", "track-fader", 1.0), play.clone()]));
        verify(
            &mut output,
            [programme[0] + mono[0], programme[1] + mono[1]],
            mono,
            false,
        );
        applied(apply(vec![
            write("t1", "track-fader", 0.0),
            write("return", "track-fader", 0.5),
            play.clone(),
        ]));
        verify(&mut output, mono.map(|sample| sample * 0.5), mono, false);
        applied(apply(vec![
            write("return", "track-fader", 1.0),
            write("return", "track-pan", 25.0),
            play.clone(),
        ]));
        let split = mono[0] * std::f32::consts::FRAC_1_SQRT_2;
        verify(&mut output, [split, mono[1] + split], mono, true);
        applied(apply(vec![write("return", "track-mute-gate", 0.0)]));
        for _ in 0..8 {
            output.render(BLOCK).expect("settle mute");
        }
        applied(apply(vec![write("t1", "track-fader", 1.0), play.clone()]));
        verify(&mut output, programme, mono, false);
        applied(apply(vec![
            write("return", "track-mute-gate", 1.0),
            write("return", "track-pan", 0.0),
        ]));
        for _ in 0..8 {
            output.render(BLOCK).expect("settle unmute");
        }
        applied(apply(vec![json!({ "kind": "disconnect-clap-aux-return" })]));
        output.render(1).expect("settle disconnect");
        applied(apply(vec![play.clone()]));
        verify(&mut output, programme, [0.0; 2], false);
        applied(apply(vec![connect()]));
        output.render(1).expect("settle restored return");
        hosted
            .try_with_control(Duration::from_millis(20), |plugin| match plugin {
                daw_plugin_host::HostedRuntime::Clap(plugin) => {
                    plugin.reactivate_for_latency().map(|_| ())
                }
                daw_plugin_host::HostedRuntime::Vst3(_) => panic!("expected CLAP"),
            })
            .expect("invalidate activation");
        applied(apply(vec![play]));
        verify(&mut output, programme, [0.0; 2], false);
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
    }
}

#[test]
fn native_clap_auxiliary_returns_keep_distinct_buses_in_both_orders() {
    use sourdaw_harness_fx::{
        CLAP_AUX_B_PORT_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID, CLAP_MONO_AUX_PLUGIN_ID,
        CLAP_MONO_AUX_PORT_ID,
    };
    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const PROGRAMME: [f32; 2] = [0.125, -0.0625];
    const MONO: [f32; 2] = [0.09375, 0.09375];
    const STEREO: [f32; 2] = [-0.09375, 0.03125];
    const SILENCE: [f32; 2] = [0.0; 2];
    const OTHER_INSTANCE: &str = "fx-other";
    const OTHER_DEVICE: &str = "other-fx";
    for descriptor_id in [CLAP_MONO_AUX_PLUGIN_ID, CLAP_MONO_AUX_LAST_PLUGIN_ID] {
        for bus_order in [["return-a", "return-b"], ["return-b", "return-a"]] {
            let fx = InstalledFx::create("clap-paired-returns");
            let mut device = fx_device();
            device["externalPluginId"] = json!(descriptor_id);
            let mut other_device = device.clone();
            other_device["id"] = json!(OTHER_DEVICE);
            other_device["externalInstanceId"] = json!(OTHER_INSTANCE);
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
                .expect("register instrument");
            let other = Arc::new(SharedHostedPlugin::new(live_runtime(
                &fx,
                Format::Clap,
                descriptor_id,
            )));
            state.engine_plugins.lock().expect("engine plugins").insert(
                OTHER_INSTANCE.to_owned(),
                EnginePluginInstanceData {
                    engine_plugin_id: ENGINE_PLUGIN_ID + 1,
                    runtime: Arc::clone(&other),
                    name: "Second CLAP fixture".to_owned(),
                    parameters: Vec::new(),
                    has_gui: false,
                    chain_kind: DeviceKind::Generator,
                    parameter_events: None,
                    load_resolution: fx.instrument_resolution(Format::Clap, descriptor_id),
                },
            );
            engine
                .add_hosted_plugin(ENGINE_PLUGIN_ID + 1, Box::new(HostedPluginSlot::new(other)))
                .expect("register the distinct instrument");
            *state.engine.lock().expect("engine") = Some(engine);
            let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
                .expect("active layout witnesses");
            let expected_ports = if descriptor_id == CLAP_MONO_AUX_PLUGIN_ID {
                [CLAP_MONO_AUX_PORT_ID, CLAP_AUX_B_PORT_ID]
            } else {
                [CLAP_AUX_B_PORT_ID, CLAP_MONO_AUX_PORT_ID]
            };
            assert_eq!(
                ports.iter().map(|port| port.port_id).collect::<Vec<_>>(),
                expected_ports
            );
            let witness = &ports[0].layout_witness;
            assert_eq!(&ports[1].layout_witness, witness);
            let apply = |commands| {
                block_on_test(apply_graph_commands(
                    batch(commands),
                    &state,
                    &CrumbsState::default(),
                ))
                .expect("submit graph")
            };
            let create_bus = |id: &str| {
                json!({ "kind": "create-bus-strip", "busId": id, "name": id,
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [], "honorMuted": true, "contributesAudio": true })
            };
            let note = |frame: usize, is_note_on: bool| {
                json!({ "time": frame as f64 / LIVE_RATE,
                "note": 60, "velocity": 127, "channel": 0, "isNoteOn": is_note_on })
            };
            let applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
            let refused =
                |result: Value| assert_eq!(result["application"], "not-applied", "{result}");
            applied(apply(vec![
                create_bus(bus_order[0]),
                create_bus(bus_order[1]),
                create_bus("spare"),
                create_bus("upstream"),
                strip("t1", json!([device])),
                strip("other", json!([other_device])),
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
                    .expect("Bus ID")
            });
            output.render(1).expect("settle stopped graph");

            let connect = |bus_id: &str, port_id, layout: &str| {
                json!({
                    "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": bus_id,
                    "source": { "deviceId": "d-fx", "instanceId": INSTANCE, "layoutWitness": layout, "portId": port_id }
                })
            };
            let play = json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false });
            let stop = json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
            let write = |id: &str, kind: &str, value: f32| {
                json!({
                    "kind": "write-parameter", "target": { "kind": kind, "trackId": id },
                    "write": { "shape": "step", "time": 0, "value": value }
                })
            };
            let verify = |output: &mut daw_engine::CaptureLifecycleDriver,
                          master: [f32; 2],
                          buses: [[f32; 2]; 2]| {
                for block in 0..3 {
                    output.service_owner_commands();
                    let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                        .expect("stereo callback PCM")
                        .to_vec();
                    for (bus_id, expected) in bus_ids.into_iter().zip(buses) {
                        let (left, right) = output.bus_input(bus_id, BLOCK).expect("Bus input");
                        for offset in 0..BLOCK {
                            let frame = block * BLOCK + offset;
                            let sign = clap_return_fixture_sign(frame, BLOCK);
                            assert_eq!(
                                [left[offset], right[offset]],
                                expected.map(|sample| sample * sign),
                                "{descriptor_id} {bus_order:?} Bus {bus_id} frame {frame}"
                            );
                        }
                    }
                    for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                        let frame = block * BLOCK + offset;
                        let sign = clap_return_fixture_sign(frame, BLOCK);
                        assert_eq!(
                            *actual,
                            master.map(|sample| sample * sign),
                            "{descriptor_id} {bus_order:?} Master frame {frame}"
                        );
                    }
                }
                applied(apply(vec![stop.clone()]));
                output.render(1).expect("settle stop");
            };

            applied(apply(vec![play.clone()]));
            verify(&mut output, PROGRAMME, [SILENCE; 2]);
            applied(apply(vec![connect(
                "return-a",
                CLAP_MONO_AUX_PORT_ID,
                witness,
            )]));
            output.render(1).expect("settle Bus A");

            let other_stereo =
                crate::commands::plugins::read_clap_aux_outputs(OTHER_INSTANCE, &state)
                    .expect("read the second instrument's active outputs")
                    .into_iter()
                    .find(|port| port.port_id == CLAP_AUX_B_PORT_ID && port.channel_count == 2)
                    .expect("declared stereo port on the second instrument");
            let other_result = apply(vec![json!({
                "kind": "connect-clap-aux-return", "sourceTrackId": "other", "busId": "return-b",
                "source": {
                    "deviceId": OTHER_DEVICE, "instanceId": OTHER_INSTANCE,
                    "layoutWitness": other_stereo.layout_witness, "portId": other_stereo.port_id
                }
            })]);
            assert_eq!(other_result["application"], "not-applied", "{other_result}");
            assert_eq!(
                other_result["reason"],
                "commands[0]: Connect both auxiliary returns to outputs on the same activated CLAP instrument"
            );

            let second_connection = apply(vec![connect("return-b", CLAP_AUX_B_PORT_ID, witness)]);
            let incarnation = second_connection["engineIncarnation"]
                .as_str()
                .expect("the applied return names its engine")
                .to_owned();
            applied(second_connection);
            output.render(1).expect("settle Bus B");
            applied(apply(vec![play.clone()]));
            verify(&mut output, [0.125, 0.0625], [MONO, STEREO]);

            let scope_required =
                "Disconnect a CLAP auxiliary return by Bus and current engine incarnation";
            for (disconnect, reason) in [
                (
                    json!({ "kind": "disconnect-clap-aux-return" }),
                    scope_required,
                ),
                (
                    json!({ "kind": "disconnect-clap-aux-return", "busId": "return-a" }),
                    scope_required,
                ),
                (
                    json!({ "kind": "disconnect-clap-aux-return", "engineIncarnation": incarnation }),
                    scope_required,
                ),
                (
                    json!({ "kind": "disconnect-clap-aux-return", "busId": "return-a",
                            "engineIncarnation": "stale-incarnation" }),
                    "stale or unavailable",
                ),
            ] {
                let result = apply(vec![disconnect]);
                assert_eq!(result["application"], "not-applied", "{result}");
                assert!(
                    result["reason"]
                        .as_str()
                        .unwrap_or_default()
                        .contains(reason),
                    "{result}"
                );
                applied(apply(vec![play.clone()]));
                verify(&mut output, [0.125, 0.0625], [MONO, STEREO]);
            }

            refused(apply(vec![connect("return-b", 0, witness)]));
            refused(apply(vec![connect(
                "return-a",
                CLAP_AUX_B_PORT_ID,
                witness,
            )]));
            refused(apply(vec![connect(
                "spare",
                CLAP_MONO_AUX_PORT_ID,
                witness,
            )]));
            refused(apply(vec![connect(
                "return-a",
                CLAP_MONO_AUX_PORT_ID,
                "stale",
            )]));
            applied(apply(vec![
                write("t1", "track-fader", 0.0),
                write("return-b", "track-fader", 0.0),
                play.clone(),
            ]));
            verify(&mut output, MONO, [MONO, STEREO]);
            applied(apply(vec![
                write("return-a", "track-fader", 0.0),
                write("return-b", "track-fader", 0.5),
                play.clone(),
            ]));
            verify(
                &mut output,
                STEREO.map(|sample| sample * 0.5),
                [MONO, STEREO],
            );

            applied(apply(vec![json!({
                "kind": "disconnect-clap-aux-return", "busId": "return-a",
                "engineIncarnation": incarnation
            })]));
            output.render(1).expect("settle scoped disconnect");
            applied(apply(vec![
                write("return-b", "track-fader", 1.0),
                play.clone(),
            ]));
            verify(&mut output, STEREO, [SILENCE, STEREO]);

            applied(apply(vec![connect(
                "return-a",
                CLAP_MONO_AUX_PORT_ID,
                witness,
            )]));
            output.render(1).expect("settle restored Bus A");
            hosted
                .try_with_control(Duration::from_millis(20), |plugin| match plugin {
                    daw_plugin_host::HostedRuntime::Clap(plugin) => {
                        plugin.reactivate_for_latency().map(|_| ())
                    }
                    daw_plugin_host::HostedRuntime::Vst3(_) => panic!("expected CLAP"),
                })
                .expect("invalidate the shared activation");
            applied(apply(vec![write("t1", "track-fader", 1.0), play]));
            verify(&mut output, PROGRAMME, [SILENCE; 2]);
            let position =
                block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
                    .expect("settled return readiness payload");
            let readiness = serde_json::to_value(position).expect("transport wire payload");
            assert_eq!(
                readiness["clapAuxReturnReadiness"],
                json!({
                    "return-a": "activation-invalidated", "return-b": "activation-invalidated"
                })
            );
        }
    }
}
