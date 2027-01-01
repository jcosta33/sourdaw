use super::support::*;
use super::*;
use daw_engine::timeline::ClapAuxReturnReadiness;
use sourdaw_harness_fx::{CLAP_AUX_A_PORT_ID, CLAP_AUX_B_PORT_ID, CLAP_AUX_INSTRUMENT_PLUGIN_ID};

const BLOCK: usize = 512;
const ON: usize = BLOCK - 1;
const PULSE: [f32; 2] = [0.25, -0.125];
const SPARE: [f32; 2] = [-0.25, 0.0625];
const PROGRAMME: [f32; 2] = [0.125, -0.0625];
const RETURN_A: [f32; 2] = [0.0625, 0.125];
const RETURN_B: [f32; 2] = [-0.09375, 0.03125];

fn create_bus(id: &str, gain: f32) -> Value {
    json!({ "kind": "create-bus-strip", "busId": id, "name": id,
            "state": { "gain": gain, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": true })
}

fn to_bus(track: &str, bus: &str) -> Value {
    json!({ "kind": "set-track-output", "trackId": track,
            "target": { "kind": "bus", "busId": bus } })
}

fn note_at(frame: usize, is_note_on: bool) -> Value {
    json!({ "time": frame as f64 / LIVE_RATE, "note": 60, "velocity": 127,
            "channel": 0, "isNoteOn": is_note_on })
}

fn clip_at(track: &str, source: &str, frame: usize) -> Value {
    json!({ "kind": "schedule-clip", "playback": {
        "trackId": track, "source": { "sourceId": source },
        "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
        "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 }
    } })
}

fn transport(playing: bool) -> Value {
    json!({ "kind": "set-transport", "playing": playing, "positionSeconds": 0 })
}

fn pulse_at(frame: usize, onset: usize, samples: [f32; 2]) -> [f32; 2] {
    if frame == onset {
        samples
    } else {
        [0.0; 2]
    }
}

fn ordinary_input(frame: usize, arrival: usize) -> [f32; 2] {
    if arrival == 0 {
        return pulse_at(frame, ON, PULSE);
    }
    let leading = pulse_at(
        frame,
        ON + arrival,
        PULSE.map(|sample| sample * LIVE_GAIN as f32),
    );
    let echo = pulse_at(
        frame,
        ON + arrival + ECHO_FRAMES,
        PULSE.map(|sample| sample * LIVE_GAIN as f32 * 0.5),
    );
    [leading[0] + echo[0], leading[1] + echo[1]]
}

#[derive(Clone, Copy)]
enum SpareInput {
    Marker,
    ZeroDepthReturn,
    LatentSend,
}

#[derive(Clone, Copy)]
struct Playback {
    name: &'static str,
    arrival: usize,
    wet: bool,
    returning: bool,
    spare: SpareInput,
}

impl Playback {
    fn receiving_bus(&self, frame: usize) -> [f32; 2] {
        let aux = if self.returning {
            let sign = frame
                .checked_sub(self.arrival)
                .map_or(0.0, |at| clap_return_fixture_sign(at, BLOCK));
            RETURN_A.map(|sample| sample * sign)
        } else {
            [0.0; 2]
        };
        let wet = if self.wet {
            ordinary_input(frame, self.arrival)
        } else {
            [0.0; 2]
        };
        [aux[0] + wet[0], aux[1] + wet[1]]
    }

    fn spare_bus(&self, frame: usize) -> [f32; 2] {
        match self.spare {
            SpareInput::Marker => pulse_at(frame, ON - 1, SPARE),
            SpareInput::ZeroDepthReturn => {
                let marker = pulse_at(frame, ON - 1, SPARE);
                let aux = RETURN_B.map(|sample| sample * clap_return_fixture_sign(frame, BLOCK));
                [marker[0] + aux[0], marker[1] + aux[1]]
            }
            SpareInput::LatentSend => {
                let marker = pulse_at(frame, ON - 1 + self.arrival, SPARE);
                let wet = ordinary_input(frame, self.arrival);
                [marker[0] + wet[0] * 0.5, marker[1] + wet[1] * 0.5]
            }
        }
    }

    fn master(&self, frame: usize, receiving: [f32; 2]) -> [f32; 2] {
        let mix_frame = frame.checked_sub(self.arrival);
        let sign = mix_frame.map_or(0.0, |at| clap_return_fixture_sign(at, BLOCK));
        let spare = match self.spare {
            SpareInput::LatentSend => self.spare_bus(frame),
            _ => mix_frame.map_or([0.0; 2], |at| self.spare_bus(at)),
        };
        [
            receiving[0] * 0.5 + spare[0] + PROGRAMME[0] * sign,
            receiving[1] * 0.5 + spare[1] + PROGRAMME[1] * sign,
        ]
    }
}

fn verify_rolling_disconnect(
    state: &AppState,
    crumbs: &CrumbsState,
    output: &mut daw_engine::CaptureLifecycleDriver,
    admitted: &Value,
    sibling_admission: &Value,
    arrival: usize,
) {
    let submit = |commands| {
        block_on_test(apply_graph_commands(batch(commands), state, crumbs))
            .expect("submit graph command")
    };
    let snapshot = || {
        state
            .engine
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .transport_position_snapshot()
    };
    let (receiving_id, spare_id) = {
        let graph = state.graph.lock().unwrap();
        (
            graph.bus_native_id("receiving").unwrap(),
            graph.bus_native_id("spare").unwrap(),
        )
    };
    let admitted_batch = admitted["admittedBatch"].as_u64().expect("connect fence");
    let removal = json!({
        "kind": "disconnect-live-clap-aux-return",
        "busId": "receiving",
        "engineIncarnation": admitted["engineIncarnation"],
        "connectedBatch": admitted_batch,
    });
    let cut_block = if arrival == 0 { 1 } else { 2 };
    let co_input = cut_block * BLOCK + 3;
    let with_return = Playback {
        name: "rolling before disconnect",
        arrival,
        wet: true,
        returning: true,
        spare: SpareInput::ZeroDepthReturn,
    };
    let detached = Playback {
        name: "rolling after disconnect",
        returning: false,
        ..with_return
    };
    let check =
        |output: &mut daw_engine::CaptureLifecycleDriver, block: usize, playback: Playback| {
            output.service_owner_commands();
            let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                .expect("callback PCM")
                .to_vec();
            let (left, right) = output.bus_input(receiving_id, BLOCK).expect("selected Bus");
            let (spare_left, spare_right) = output.bus_input(spare_id, BLOCK).expect("sibling Bus");
            for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                let frame = block * BLOCK + offset;
                let mut expected = playback.receiving_bus(frame);
                if let Some(input_frame) = frame.checked_sub(co_input - ON) {
                    let extra = ordinary_input(input_frame, arrival);
                    expected = [expected[0] + extra[0], expected[1] + extra[1]];
                }
                assert_eq!(
                    [left[offset], right[offset]],
                    expected,
                    "{} selected Bus at frame {frame}",
                    playback.name
                );
                assert_eq!(
                    [spare_left[offset], spare_right[offset]],
                    playback.spare_bus(frame),
                    "{} sibling at frame {frame}",
                    playback.name
                );
                assert_eq!(
                    *actual,
                    playback.master(frame, expected),
                    "{} programme at frame {frame}",
                    playback.name
                );
            }
        };

    let play = submit(vec![clip_at("wet", "pulse", co_input), transport(true)]);
    assert_eq!(play["application"], "applied", "{play}");
    let unsettled = submit(vec![removal.clone()]);
    assert_eq!(unsettled["application"], "not-applied", "{unsettled}");
    assert!(unsettled["reason"]
        .as_str()
        .unwrap()
        .contains("still settling"));
    for block in 0..cut_block {
        check(output, block, with_return);
    }
    let before = snapshot();
    assert!(before.playing);
    assert_eq!(
        before.batches_applied,
        play["admittedBatch"].as_u64().unwrap()
    );

    let mut stale = removal.clone();
    stale["connectedBatch"] = json!(admitted_batch - 1);
    let sibling_connect = sibling_admission["admittedBatch"]
        .as_u64()
        .expect("sibling connect fence");
    // Direct playback connects the sibling after A. In the delayed fixture,
    // where B connects first, the already witnessed Play fence is newer.
    let newer_fence = if sibling_connect > admitted_batch {
        sibling_connect
    } else {
        before.batches_applied
    };
    assert!(newer_fence > admitted_batch);
    let mut newer = removal.clone();
    newer["connectedBatch"] = json!(newer_fence);
    let wrong_newer = submit(vec![newer]);
    assert_eq!(wrong_newer["application"], "not-applied", "{wrong_newer}");
    assert!(wrong_newer["reason"]
        .as_str()
        .unwrap()
        .contains("stale or unavailable"));
    let mut ambiguous = removal.clone();
    ambiguous["otherBus"] = json!("spare");
    let mut incomplete = removal.clone();
    incomplete.as_object_mut().unwrap().remove("connectedBatch");
    for refused in [
        submit(vec![stale]),
        submit(vec![ambiguous]),
        submit(vec![incomplete]),
        submit(vec![removal.clone(), transport(false)]),
        submit(vec![
            json!({ "kind": "disconnect-clap-aux-return", "busId": "receiving",
            "engineIncarnation": admitted["engineIncarnation"] }),
        ]),
    ] {
        assert_eq!(refused["application"], "not-applied", "{refused}");
    }
    let accepted = submit(vec![removal]);
    assert_eq!(accepted["application"], "applied", "{accepted}");
    let fence = accepted["admittedBatch"]
        .as_u64()
        .expect("disconnect fence");
    assert_eq!(snapshot().batches_applied, before.batches_applied);
    check(output, cut_block, detached);
    let after = snapshot();
    assert!(after.playing);
    assert_eq!(after.batches_applied, fence);
    assert_eq!(after.playhead_frame, before.playhead_frame + BLOCK as u64);
    assert_eq!(
        after
            .clap_aux_return_readiness
            .into_iter()
            .flatten()
            .collect::<Vec<_>>(),
        vec![(spare_id, ClapAuxReturnReadiness::Ready)]
    );
    check(output, cut_block + 1, detached);

    let park = submit(vec![
        transport(false),
        json!({ "kind": "clear-clips", "trackId": "wet" }),
        clip_at("wet", "pulse", ON),
    ]);
    assert_eq!(park["application"], "applied", "{park}");
    output.render(1).expect("settle stop");
}

#[test]
fn native_clap_auxiliary_return_aligns_at_bus_input_across_callbacks() {
    let fx = InstalledFx::create("clap-return-alignment");
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let state = AppState::default();
    let descriptor = CLAP_AUX_INSTRUMENT_PLUGIN_ID;
    let instrument = attach(
        &state,
        live_runtime(&fx, Format::Clap, descriptor),
        fx.instrument_resolution(Format::Clap, descriptor),
        DeviceKind::Generator,
    );
    engine
        .add_hosted_plugin(
            ENGINE_PLUGIN_ID,
            Box::new(HostedPluginSlot::new(Arc::clone(&instrument))),
        )
        .expect("register instrument");
    let effect = attach_second_live_fx(&fx, &state);
    let runtime = Arc::clone(&state.engine_plugins.lock().unwrap()[SECOND_INSTANCE].runtime);
    let latency = runtime
        .with_control(Duration::from_secs(2), |runtime| {
            Ok::<_, std::convert::Infallible>(HostedPluginRuntime::latency_samples(runtime))
        })
        .expect("read the activated insert's latency") as usize;
    assert_eq!(latency, LATENCY_FRAMES);
    assert_eq!(latency, 64);
    engine
        .add_hosted_plugin(
            ENGINE_PLUGIN_ID + 7,
            Box::new(HostedPluginSlot::new(runtime)),
        )
        .expect("register ordinary insert");
    engine
        .set_effect_latency(ENGINE_PLUGIN_ID + 7, latency)
        .expect("publish the activated insert's declared latency");
    *state.engine.lock().unwrap() = Some(engine);

    for (id, [left, right]) in [("pulse", PULSE), ("marker", SPARE)] {
        state.timeline_samples.lock().unwrap().insert(
            id.into(),
            TimelineSample {
                left: vec![left, 0.0].into(),
                right: vec![right, 0.0].into(),
                sample_rate: LIVE_RATE as f32,
            },
        );
    }
    let crumbs = CrumbsState::default();
    let apply = |commands| {
        let result = block_on_test(apply_graph_commands(batch(commands), &state, &crumbs))
            .expect("submit the graph batch");
        assert_eq!(result["application"], "applied", "{result}");
        result
    };
    let mut device = fx_device();
    device["externalPluginId"] = json!(descriptor);
    apply(vec![
        create_bus("receiving", 0.5),
        create_bus("spare", 1.0),
        strip("t1", json!([device])),
        strip("wet", json!([])),
        strip("marker", json!([])),
        to_bus("wet", "receiving"),
        to_bus("marker", "spare"),
        clip_at("wet", "pulse", ON),
        clip_at("marker", "marker", ON - 1),
        schedule_notes(vec![note_at(ON, true), note_at(2 * BLOCK + 1, false)]),
    ]);
    output.render(1).expect("settle stopped graph");
    let (receiving_id, spare_id) = {
        let graph = state.graph.lock().unwrap();
        (
            graph.bus_native_id("receiving").expect("receiving bus"),
            graph.bus_native_id("spare").expect("spare bus"),
        )
    };
    let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
        .expect("discover the loaded stereo auxiliary output");
    let connect = |bus: &str, port_id| {
        let port = ports
            .iter()
            .find(|port| port.port_id == port_id)
            .expect("return witness");
        json!({ "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": bus,
                "source": { "deviceId": "d-fx", "instanceId": INSTANCE,
                            "layoutWitness": port.layout_witness, "portId": port_id } })
    };
    let return_a = || connect("receiving", CLAP_AUX_A_PORT_ID);
    let return_b = || connect("spare", CLAP_AUX_B_PORT_ID);

    let verify = |output: &mut daw_engine::CaptureLifecycleDriver, playback: Playback| {
        apply(vec![transport(true)]);
        for block in 0..3 {
            output.service_owner_commands();
            let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
                .expect("callback PCM")
                .to_vec();
            let (left, right) = output
                .bus_input(receiving_id, BLOCK)
                .expect("receiving input");
            let (spare_left, spare_right) = output.bus_input(spare_id, BLOCK).expect("spare input");
            for (offset, actual) in pcm.as_chunks::<2>().0.iter().enumerate() {
                let frame = block * BLOCK + offset;
                let expected = playback.receiving_bus(frame);
                assert_eq!(
                    [left[offset], right[offset]],
                    expected,
                    "{} receiving Bus frame {frame}",
                    playback.name
                );
                assert_eq!(
                    [spare_left[offset], spare_right[offset]],
                    playback.spare_bus(frame),
                    "{} spare Bus frame {frame}",
                    playback.name
                );
                assert_eq!(
                    *actual,
                    playback.master(frame, expected),
                    "{} Master frame {frame}",
                    playback.name
                );
            }
        }
        let snapshot = state
            .engine
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .transport_position_snapshot();
        let readiness = |bus_id| {
            snapshot
                .clap_aux_return_readiness
                .into_iter()
                .flatten()
                .find_map(|(id, readiness)| (id == bus_id).then_some(readiness))
        };
        assert_eq!(
            readiness(receiving_id),
            playback.returning.then_some(ClapAuxReturnReadiness::Ready),
            "{} receiving return readiness",
            playback.name
        );
        assert_eq!(
            readiness(spare_id),
            match playback.spare {
                SpareInput::Marker => None,
                SpareInput::ZeroDepthReturn => Some(ClapAuxReturnReadiness::Ready),
                SpareInput::LatentSend => Some(ClapAuxReturnReadiness::NeedsLatencyAlignment),
            },
            "{} spare return readiness",
            playback.name
        );
        apply(vec![transport(false)]);
        output.render(1).expect("settle stop");
    };

    let zero = Playback {
        name: "zero-depth sum",
        arrival: 0,
        wet: true,
        returning: true,
        spare: SpareInput::Marker,
    };
    let aligned = Playback {
        name: "aligned sum",
        arrival: LATENCY_FRAMES,
        ..zero
    };
    let first_connection = apply(vec![return_a()]);
    let incarnation = first_connection["engineIncarnation"]
        .as_str()
        .expect("connect identifies the engine")
        .to_owned();
    let disconnect = || {
        json!({ "kind": "disconnect-clap-aux-return",
        "busId": "receiving", "engineIncarnation": incarnation })
    };
    output.render(1).expect("settle zero-depth return");
    verify(&mut output, zero);

    let sibling = apply(vec![return_b()]);
    output.render(1).expect("settle the zero-depth sibling");
    verify_rolling_disconnect(&state, &crumbs, &mut output, &first_connection, &sibling, 0);
    apply(vec![json!({
        "kind": "disconnect-clap-aux-return", "busId": "spare",
        "engineIncarnation": incarnation
    })]);
    output
        .render(1)
        .expect("clear the sibling before the stopped controls");
    apply(vec![return_a()]);
    output
        .render(1)
        .expect("reselect A for the stopped control");

    apply(vec![disconnect()]);
    output.render(1).expect("settle the zero-depth detach");
    apply(vec![
        json!({ "kind": "insert-device", "trackId": "wet", "index": 0, "device": effect }),
    ]);
    output
        .render(1)
        .expect("settle the latent co-input while stopped");
    apply(vec![return_a()]);
    output.render(1).expect("settle the newly selected return");
    verify(&mut output, aligned);

    apply(vec![json!({ "kind": "clear-clips", "trackId": "wet" })]);
    output
        .render(1)
        .expect("keep the insert placed without an ordinary clip");
    verify(
        &mut output,
        Playback {
            name: "return alone at the same Bus depth",
            wet: false,
            ..aligned
        },
    );

    // Leave one frame of Return A pending from the last sample in the first callback.
    apply(vec![clip_at("wet", "pulse", ON), transport(true)]);
    output.render(BLOCK).expect("queue the return onset");
    apply(vec![transport(false)]);
    output.render(1).expect("settle stop before detaching");
    apply(vec![disconnect()]);
    output
        .render(1)
        .expect("detach with return samples still pending");
    apply(vec![return_a()]);
    output
        .render(1)
        .expect("settle the same port after reconnect");

    // Ordinary insert history drains on its original clock. The reconnected
    // return must contribute nothing from the block before the detach.
    for block in 0..2 {
        assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
            .expect("render after a parked detach and reconnect");
        let (left, right) = output
            .bus_input(receiving_id, BLOCK)
            .expect("reconnected Bus input");
        for offset in 0..BLOCK {
            let frame = BLOCK + 3 + block * BLOCK + offset;
            assert_eq!(
                [left[offset], right[offset]],
                ordinary_input(frame, LATENCY_FRAMES),
                "reconnected return leaked the previous route at frame {frame}"
            );
        }
    }
    verify(
        &mut output,
        Playback {
            name: "return after reconnect",
            ..aligned
        },
    );
    apply(vec![disconnect()]);
    output.render(1).expect("settle disconnection");
    verify(
        &mut output,
        Playback {
            name: "ordinary input after disconnect",
            returning: false,
            ..aligned
        },
    );

    // Install B in the first return slot. When it later needs the same hold,
    // slot order must leave the already aligned A available.
    let sibling = apply(vec![return_b()]);
    output.render(1).expect("settle the spare Bus return");
    let admitted = apply(vec![return_a()]);
    output.render(1).expect("settle the second return");
    verify_rolling_disconnect(&state, &crumbs, &mut output, &admitted, &sibling, 64);
    apply(vec![return_a()]);
    output.render(1).expect("settle the reselected return");
    verify(
        &mut output,
        Playback {
            name: "aligned return and zero-depth sibling",
            spare: SpareInput::ZeroDepthReturn,
            ..aligned
        },
    );
    apply(vec![
        json!({ "kind": "add-send", "trackId": "wet", "busId": "spare",
                       "tap": "post-fader", "level": 0.5 }),
    ]);
    output
        .render(1)
        .expect("settle the spare Bus's new ordinary arrival");
    verify(
        &mut output,
        Playback {
            name: "second delayed return withheld without disturbing the first",
            spare: SpareInput::LatentSend,
            ..aligned
        },
    );

    apply(vec![transport(true)]);
    output
        .render(BLOCK)
        .expect("queue the last frame's Return A at the seam");
    instrument
        .try_with_control(Duration::from_millis(20), |plugin| match plugin {
            daw_plugin_host::HostedRuntime::Clap(plugin) => {
                plugin.reactivate_for_latency().map(|_| ())
            }
            daw_plugin_host::HostedRuntime::Vst3(_) => panic!("expected CLAP"),
        })
        .expect("invalidate the exact activation while Return A is held");
    assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
        .expect("callback after activation invalidation");
    let (left, right) = output
        .bus_input(receiving_id, BLOCK)
        .expect("receiving input after invalidation");
    for offset in 0..BLOCK {
        let frame = BLOCK + offset;
        assert_eq!(
            [left[offset], right[offset]],
            ordinary_input(frame, LATENCY_FRAMES),
            "invalidated Return A leaked buffered audio at frame {frame}"
        );
    }
    let snapshot =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .expect("published transport readiness");
    assert_eq!(
        serde_json::to_value(snapshot).unwrap()["clapAuxReturnReadiness"],
        json!({ "receiving": "activation-invalidated", "spare": "activation-invalidated" })
    );
}
