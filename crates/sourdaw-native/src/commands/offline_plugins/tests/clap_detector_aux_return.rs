use super::support::*;
use super::*;
use daw_engine::timeline::ClapAuxReturnReadiness;
use sourdaw_harness_fx::{
    CLAP_AUX_A_PORT_ID, CLAP_AUX_B_PORT_ID, CLAP_AUX_INSTRUMENT_PLUGIN_ID, CLAP_DETECTOR_PLUGIN_ID,
    CLAP_DETECTOR_PORT_ID,
};

const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
const FRAMES: usize = 3 * BLOCK;
const DETECTOR_INSTANCE: &str = "combined-detector";
const DETECTOR_ENGINE_ID: usize = ENGINE_PLUGIN_ID + 1;
const PROGRAMME: [(usize, [f32; 2]); 3] = [
    (BLOCK - 1, [0.125, -0.0625]),
    (BLOCK + 3, [-0.0625, 0.125]),
    (2 * BLOCK, [0.03125, -0.09375]),
];
const KEY: [(usize, [f32; 2]); 3] = [
    (BLOCK - 1, [-0.03125, 0.0625]),
    (BLOCK + 3, [0.0625, -0.03125]),
    (2 * BLOCK, [-0.015625, 0.03125]),
];

fn sample_at(impulses: &[(usize, [f32; 2])], frame: usize) -> [f32; 2] {
    impulses
        .iter()
        .find_map(|(at, samples)| (*at == frame).then_some(*samples))
        .unwrap_or([0.0; 2])
}

fn bus(id: &str, gain: f32) -> Value {
    json!({ "kind": "create-bus-strip", "busId": id, "name": id,
            "state": { "gain": gain, "pan": 0, "muted": false,
                       "soloGated": false, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": true })
}

fn output_to_bus(track: &str, bus: &str) -> Value {
    json!({ "kind": "set-track-output", "trackId": track,
            "target": { "kind": "bus", "busId": bus } })
}

fn schedule(track: &str) -> Value {
    json!({ "kind": "schedule-clip", "playback": {
        "trackId": track, "source": { "sourceId": track }, "startTime": 0,
        "sourceOffsetSeconds": 0, "durationSeconds": FRAMES as f64 / LIVE_RATE,
        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
    } })
}

fn assert_stereo(actual: [f32; 2], expected: [f32; 2], subject: &str, frame: usize) {
    for channel in 0..2 {
        assert!(
            (actual[channel] - expected[channel]).abs() <= 0.000001,
            "{subject} frame {frame} channel {channel}: {actual:?} != {expected:?}"
        );
    }
}

#[test]
fn native_clap_detector_survives_rolling_auxiliary_a_removal() {
    let fx = InstalledFx::create("combined-clap-detector-aux");
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let state = AppState::default();
    let detector = attach(
        &state,
        live_runtime(&fx, Format::Clap, CLAP_DETECTOR_PLUGIN_ID),
        fx.load_resolution(Format::Clap, CLAP_DETECTOR_PLUGIN_ID),
        DeviceKind::Effect,
    );
    {
        let mut instances = state.engine_plugins.lock().unwrap();
        let mut detector_entry = instances.remove(INSTANCE).expect("detector record");
        detector_entry.engine_plugin_id = DETECTOR_ENGINE_ID;
        instances.insert(DETECTOR_INSTANCE.into(), detector_entry);
    }
    let instrument = attach(
        &state,
        live_runtime(&fx, Format::Clap, CLAP_AUX_INSTRUMENT_PLUGIN_ID),
        fx.instrument_resolution(Format::Clap, CLAP_AUX_INSTRUMENT_PLUGIN_ID),
        DeviceKind::Generator,
    );
    for (id, runtime) in [
        (ENGINE_PLUGIN_ID, instrument),
        (DETECTOR_ENGINE_ID, detector),
    ] {
        engine
            .add_hosted_plugin(id, Box::new(HostedPluginSlot::new(runtime)))
            .expect("register distinct hosted instances");
    }
    *state.engine.lock().unwrap() = Some(engine);

    for (id, impulses) in [("programme", &PROGRAMME), ("key", &KEY)] {
        let mut left = vec![0.0; FRAMES];
        let mut right = vec![0.0; FRAMES];
        for &(frame, [l, r]) in impulses {
            left[frame] = l;
            right[frame] = r;
        }
        state.timeline_samples.lock().unwrap().insert(
            id.into(),
            TimelineSample {
                left: left.into(),
                right: right.into(),
                sample_rate: LIVE_RATE as f32,
            },
        );
    }
    let crumbs = CrumbsState::default();
    let apply = |commands| {
        let result = block_on_test(apply_graph_commands(batch(commands), &state, &crumbs))
            .expect("submit native graph batch");
        assert_eq!(result["application"], "applied", "{result}");
        result
    };
    let mut instrument_device = fx_device();
    instrument_device["externalPluginId"] = json!(CLAP_AUX_INSTRUMENT_PLUGIN_ID);
    let mut detector_device = fx_device();
    detector_device["id"] = json!("d-detector");
    detector_device["externalPluginId"] = json!(
        state.engine_plugins.lock().unwrap()[DETECTOR_INSTANCE]
            .load_resolution
            .entry
            .stable_id
    );
    detector_device["externalInstanceId"] = json!(DETECTOR_INSTANCE);
    let note = |frame: usize, on: bool| {
        json!({ "time": frame as f64 / LIVE_RATE, "note": 60, "velocity": 127,
                "channel": 0, "isNoteOn": on })
    };
    let setup = apply(vec![
        bus("receiving-a", 0.5),
        bus("receiving-b", 1.0),
        bus("key-sink", 0.0),
        strip("t1", json!([instrument_device])),
        strip("programme", json!([detector_device])),
        strip("key", json!([])),
        output_to_bus("programme", "receiving-a"),
        output_to_bus("key", "key-sink"),
        schedule("programme"),
        schedule("key"),
        schedule_notes(vec![note(BLOCK - 1, true), note(2 * BLOCK + 1, false)]),
    ]);
    output.render(1).expect("settle stopped saved graph");
    let stopped_fence = setup["admittedBatch"].as_u64().expect("setup fence");
    let generation = setup["engineIncarnation"].clone();
    apply(vec![json!({
        "kind": "connect-clap-detector", "sourceStripId": "key", "sourceChannel": "right",
        "target": { "deviceId": "d-detector", "instanceId": DETECTOR_INSTANCE,
            "engineIncarnation": generation, "portId": CLAP_DETECTOR_PORT_ID,
            "projectEndpoint": { "trackId": "programme", "descriptorId": CLAP_DETECTOR_PLUGIN_ID,
                                 "stoppedFence": stopped_fence } }
    })]);
    output.render(1).expect("settle saved detector route");
    let ports = crate::commands::plugins::read_clap_aux_outputs(INSTANCE, &state)
        .expect("discover auxiliary instrument outputs");
    let connect = |bus_id: &str, port_id| {
        let port = ports
            .iter()
            .find(|port| port.port_id == port_id)
            .expect("stereo port");
        json!({ "kind": "connect-clap-aux-return", "sourceTrackId": "t1", "busId": bus_id,
            "source": { "deviceId": "d-fx", "instanceId": INSTANCE,
                        "layoutWitness": port.layout_witness, "portId": port_id } })
    };
    let connected_a = apply(vec![connect("receiving-a", CLAP_AUX_A_PORT_ID)]);
    output.render(1).expect("settle return A");
    apply(vec![connect("receiving-b", CLAP_AUX_B_PORT_ID)]);
    output.render(1).expect("settle return B");
    let (a_id, b_id) = {
        let graph = state.graph.lock().unwrap();
        (
            graph.bus_native_id("receiving-a").unwrap(),
            graph.bus_native_id("receiving-b").unwrap(),
        )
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
    let check = |output: &mut daw_engine::CaptureLifecycleDriver, block: usize, returning: bool| {
        output.service_owner_commands();
        let pcm = assert_no_alloc::assert_no_alloc(|| output.render_pcm(BLOCK))
            .expect("render native callback PCM")
            .to_vec();
        assert_eq!(pcm.len(), 2 * BLOCK);
        let (a_left, a_right) = output.bus_input(a_id, BLOCK).expect("receiving A input");
        let (b_left, b_right) = output.bus_input(b_id, BLOCK).expect("receiving B input");
        for (offset, master) in pcm.as_chunks::<2>().0.iter().enumerate() {
            let frame = block * BLOCK + offset;
            let programme = sample_at(&PROGRAMME, frame);
            let key = sample_at(&KEY, frame);
            let detector = [programme[0], programme[1] + 4.0 * key[1]];
            let sign = clap_return_fixture_sign(frame, BLOCK);
            let mut a = detector;
            if returning {
                a[0] += 0.0625 * sign;
                a[1] += 0.125 * sign;
            }
            let b = [-0.09375 * sign, 0.03125 * sign];
            let expected_master = [
                0.5 * a[0] + b[0] + 0.125 * sign,
                0.5 * a[1] + b[1] - 0.0625 * sign,
            ];
            assert_stereo([a_left[offset], a_right[offset]], a, "A bus", frame);
            assert_stereo([b_left[offset], b_right[offset]], b, "B bus", frame);
            assert_stereo(*master, expected_master, "master", frame);
        }
    };
    let play = apply(vec![json!({ "kind": "set-transport", "playing": true,
                               "positionSeconds": 0, "locate": false })]);
    check(&mut output, 0, true);
    let before = snapshot();
    assert!(before.playing);
    assert_eq!(before.playhead_frame, BLOCK as u64);
    assert_eq!(
        before.batches_applied,
        play["admittedBatch"].as_u64().unwrap()
    );
    let removed = apply(vec![json!({
        "kind": "disconnect-live-clap-aux-return", "busId": "receiving-a",
        "engineIncarnation": generation, "connectedBatch": connected_a["admittedBatch"]
    })]);
    let removal_fence = removed["admittedBatch"].as_u64().expect("removal fence");
    assert!(removal_fence > before.batches_applied);
    assert_eq!(snapshot().batches_applied, before.batches_applied);
    check(&mut output, 1, false);
    let after = snapshot();
    assert!(after.playing);
    assert_eq!(after.batches_applied, removal_fence);
    assert_eq!(after.playhead_frame, before.playhead_frame + BLOCK as u64);
    assert_eq!(
        after
            .clap_aux_return_readiness
            .into_iter()
            .flatten()
            .collect::<Vec<_>>(),
        vec![(b_id, ClapAuxReturnReadiness::Ready)]
    );
    check(&mut output, 2, false);
    let final_position = snapshot();
    assert!(final_position.playing);
    assert_eq!(final_position.batches_applied, removal_fence);
    assert_eq!(
        final_position.playhead_frame,
        after.playhead_frame + BLOCK as u64
    );
}
