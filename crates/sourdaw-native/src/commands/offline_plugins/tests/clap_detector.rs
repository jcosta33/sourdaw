//! A CLAP detector keeping stereo PCM across live and offline blocks.

use super::support::*;
use super::*;

#[test]
fn native_clap_detector_preserves_stereo_pcm_across_live_and_offline_blocks() {
    assert_clap_detector_layout(false, INSTANCE, ENGINE_PLUGIN_ID);
    assert_clap_detector_layout(true, "reopened-clap-detector", ENGINE_PLUGIN_ID + 1);
}

fn assert_clap_detector_layout(reordered: bool, instance_id: &str, engine_plugin_id: usize) {
    use sourdaw_harness_fx::{
        CLAP_ALTERNATE_DETECTOR_PORT_ID, CLAP_DETECTOR_PLUGIN_ID, CLAP_DETECTOR_PORT_ID,
    };

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const FRAMES: usize = 3 * BLOCK;
    let fx = InstalledFx::create("detector-route");
    if reordered {
        let marker = format!("{}.reorder-detectors", fx.clap_path.display());
        std::fs::write(marker, []).expect("select the alternate declaration order on load");
    }
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let (state, hosted) = state_with_live_class(&fx, Format::Clap, CLAP_DETECTOR_PLUGIN_ID);
    let declared_channel = hosted
        .try_with_control(std::time::Duration::from_millis(20), |plugin| {
            plugin
                .resolve_clap_detector_input(CLAP_DETECTOR_PORT_ID)
                .map(|binding| binding.channel)
                .ok_or("the declaration omits the selected mono CLAP input")
        })
        .expect("read the actual live CLAP port layout");
    assert_eq!(declared_channel, if reordered { 2 } else { 3 });
    if instance_id != INSTANCE {
        let mut instances = state.engine_plugins.lock().unwrap();
        let mut fresh = instances.remove(INSTANCE).expect("fixture load");
        fresh.engine_plugin_id = engine_plugin_id;
        instances.insert(instance_id.to_string(), fresh);
    }
    engine
        .add_hosted_plugin(engine_plugin_id, Box::new(HostedPluginSlot::new(hosted)))
        .expect("register the detector fixture");
    *state.engine.lock().expect("engine") = Some(engine);
    let generation = state.graph.lock().unwrap().engine_incarnation().unwrap();
    let endpoint = json!({
        "deviceId": "d-fx", "instanceId": instance_id, "enginePluginId": engine_plugin_id,
        "engineIncarnation": generation, "portId": CLAP_DETECTOR_PORT_ID,
    });

    let programme = [
        (BLOCK - 1, [0.5, -0.125]),
        (BLOCK, [-0.25, 0.375]),
        (2 * BLOCK + 9, [-0.125, 0.5]),
    ];
    let key = [
        (BLOCK - 1, [0.1875, -0.125]),
        (BLOCK, [-0.25, 0.0625]),
        (2 * BLOCK + 9, [0.25, -0.03125]),
    ];
    for (name, impulses) in [("programme", programme.as_slice()), ("key", key.as_slice())] {
        let mut left = vec![0.0; FRAMES];
        let mut right = vec![0.0; FRAMES];
        for &(frame, [l, r]) in impulses {
            left[frame] = l;
            right[frame] = r;
        }
        state.timeline_samples.lock().unwrap().insert(
            name.into(),
            TimelineSample {
                left: left.into(),
                right: right.into(),
                sample_rate: LIVE_RATE as f32,
            },
        );
    }
    let schedule = |name: &str| {
        json!({ "kind": "schedule-clip", "playback": {
        "trackId": name, "source": { "sourceId": name }, "startTime": 0, "sourceOffsetSeconds": 0,
        "durationSeconds": FRAMES as f64 / LIVE_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 } } })
    };
    let mut effect = fx_device();
    effect["externalPluginId"] = json!(
        state.engine_plugins.lock().unwrap()[instance_id]
            .load_resolution
            .entry
            .stable_id
    );
    effect["externalInstanceId"] = json!(instance_id);
    let connect = json!({ "kind": "connect-clap-detector", "sourceStripId": "key",
                           "sourceChannel": "right", "target": endpoint });
    let mut arrangement = vec![
        strip("programme", json!([effect])),
        json!({ "kind": "create-bus-strip", "busId": "key-bus", "name": "Key",
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false,
                           "vcaMultiplier": 1 }, "devices": [], "honorMuted": true, "contributesAudio": true }),
        strip("key", json!([])),
        json!({ "kind": "set-track-output", "trackId": "key",
                "target": { "kind": "bus", "busId": "key-bus" } }),
        schedule("programme"),
        schedule("key"),
    ];
    let apply = |commands| {
        block_on_test(apply_graph_commands(
            batch(commands),
            &state,
            &CrumbsState::default(),
        ))
        .expect("submit the graph batch")
    };
    let result = apply(arrangement.clone());
    assert_eq!(result["application"], "applied", "{result}");

    let saved_connect = |descriptor_id: &str,
                         port_id: u32,
                         source_channel: &str,
                         stopped_fence: u64| {
        json!({
            "kind": "connect-clap-detector",
            "sourceStripId": "key",
            "sourceChannel": source_channel,
            "target": {
                "deviceId": "d-fx",
                "instanceId": instance_id,
                "engineIncarnation": generation,
                "portId": port_id,
                "projectEndpoint": { "trackId": "programme", "descriptorId": descriptor_id, "stoppedFence": stopped_fence },
            },
        })
    };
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
    let first_fence = result["admittedBatch"].as_u64().expect("setup fence");
    let admitted = saved_connect(
        CLAP_DETECTOR_PLUGIN_ID,
        CLAP_DETECTOR_PORT_ID,
        "right",
        first_fence,
    );
    assert_refused(apply(vec![admitted.clone()]), "settled stopped transport");
    output.render(1).expect("settle the stopped setup fence");

    // A vetted registry entry can agree with the saved class while describing
    // a different class from the already loaded instance on this exact fence.
    let wrong_class = "wrong.clap.plugin";
    let swap_registry_class = |class: String| {
        let mut instances = state.engine_plugins.lock().unwrap();
        let entry = &mut instances
            .get_mut(instance_id)
            .unwrap()
            .load_resolution
            .entry;
        std::mem::replace(&mut entry.descriptor_id, class)
    };
    let fixture_class = swap_registry_class(wrong_class.to_owned());
    let wrong_runtime_class = apply(vec![saved_connect(
        wrong_class,
        CLAP_DETECTOR_PORT_ID,
        "right",
        first_fence,
    )]);
    swap_registry_class(fixture_class);
    assert_refused(wrong_runtime_class, "identity is stale");

    assert_refused(
        apply(vec![saved_connect(
            "wrong.clap.plugin",
            CLAP_DETECTOR_PORT_ID,
            "right",
            first_fence,
        )]),
        "identity is stale",
    );
    assert_refused(
        apply(vec![saved_connect(
            CLAP_DETECTOR_PLUGIN_ID,
            CLAP_DETECTOR_PORT_ID,
            "right",
            first_fence - 1,
        )]),
        "settled stopped transport",
    );
    let mut wrong_track = admitted.clone();
    wrong_track["target"]["projectEndpoint"]["trackId"] = json!("key");
    assert_refused(apply(vec![wrong_track]), "identity is stale");
    let mut missing_port = admitted.clone();
    missing_port["target"]["portId"] = json!(98);
    assert_refused(apply(vec![missing_port]), "unique mono auxiliary input");

    let mut main_port = admitted.clone();
    main_port["target"]["portId"] = json!(0);
    assert_refused(apply(vec![main_port]), "unique mono auxiliary input");
    let mut stale_target = connect.clone();
    stale_target["target"]["engineIncarnation"] = json!("retired");
    assert_refused(apply(vec![stale_target]), "identity is stale");

    let result = apply(vec![admitted]);
    assert_eq!(result["application"], "applied", "{result}");
    output
        .render(1)
        .expect("settle the connected detector fence");
    arrangement.push(connect.clone());
    assert_refused(apply(vec![connect.clone()]), "already connected");
    assert_refused(
        apply(vec![json!({
            "kind": "set-track-input-monitoring", "trackId": "key", "enabled": true
        })]),
        "without capture monitoring",
    );
    assert_refused(
        apply(vec![json!({
            "kind": "insert-device", "trackId": "key", "index": 0,
            "device": { "id": "limiter", "name": "Crust", "type": "crust",
                        "bypassed": false, "parameterValues": {} },
        })]),
        "cannot align",
    );

    let mut aliased_device = arrangement[0]["devices"][0].clone();
    aliased_device["id"] = json!("fx-alias");
    let mut aliased_target = endpoint.clone();
    aliased_target["deviceId"] = json!("fx-alias");
    assert_refused(
        apply(vec![
            strip("aliased-target", json!([aliased_device])),
            json!({ "kind": "remove-device", "trackId": "programme", "deviceId": "d-fx" }),
            json!({ "kind": "connect-clap-detector", "sourceStripId": "key-bus",
                    "sourceChannel": "right", "target": aliased_target }),
        ]),
        "already placed on a strip",
    );

    let cycle = apply(vec![
        json!({ "kind": "set-track-output", "trackId": "programme",
        "target": { "kind": "track", "trackId": "key" } }),
    ]);
    assert_refused(cycle, "cycle");

    let play = json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0,
                       "locate": false });
    let disconnect = json!({ "kind": "disconnect-clap-detector", "target": endpoint });
    let result = apply(vec![play.clone()]);
    assert_eq!(result["application"], "applied", "{result}");

    assert_refused(apply(vec![disconnect.clone()]), "settled stopped transport");

    let mut dry = vec![[0.0, 0.0]; FRAMES];
    for (frame, [l, r]) in programme {
        dry[frame] = [l, r];
    }
    let mut wet = dry.clone();
    for (frame, [l, r]) in key {
        dry[frame][0] += l;
        dry[frame][1] += r;
        wet[frame][0] += l;
        wet[frame][1] += r + 4.0 * r;
    }
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);

    let print = block_on_test(render_graph_offline_with(
        batch(arrangement),
        OfflineRenderRequest {
            frames: FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::EngineFrameZero,
        },
        None,
        Arc::new(RecordingUiThread::start()),
        &state,
        &fx.seams(),
    ))
    .expect("render the same detector graph with its own offline CLAP instance");
    let (samples, remainder) = print.as_chunks::<4>();
    assert!(remainder.is_empty());
    assert_eq!(samples.len(), FRAMES * 2);
    for (index, (actual, expected)) in samples.iter().zip(wet.iter().flatten()).enumerate() {
        assert_eq!(
            f32::from_le_bytes(*actual),
            *expected,
            "offline sample {index}"
        );
    }

    let result = apply(vec![json!({ "kind": "set-transport", "playing": false,
                                    "positionSeconds": 0 })]);
    assert_eq!(result["application"], "applied", "{result}");
    // Settling just one frame leaves the previous callback's detector marker
    // outside this span. The first disconnected block must still read silence.
    output
        .render(1)
        .expect("settle the stopped transport fence");
    let position = state
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .transport_position_snapshot();
    assert!(!position.playing);
    let fenced = state.graph.lock().unwrap().fenced_batches();
    assert_eq!(position.batches_applied, fenced);
    let result = apply(vec![disconnect.clone(), play.clone()]);
    assert_eq!(result["application"], "applied", "{result}");
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);

    for (port, channel, output_channel, gain) in [
        (CLAP_ALTERNATE_DETECTOR_PORT_ID, "right", 0, 2.0),
        (CLAP_DETECTOR_PORT_ID, "left", 1, 4.0),
    ] {
        let parked = apply(vec![json!({ "kind": "set-transport", "playing": false,
                                         "positionSeconds": 0 })]);
        let fence = parked["admittedBatch"].as_u64().expect("park fence");
        output.render(1).expect("settle the park fence");
        let result = apply(vec![saved_connect(
            CLAP_DETECTOR_PLUGIN_ID,
            port,
            channel,
            fence,
        )]);
        assert_eq!(result["application"], "applied", "{result}");
        let result = apply(vec![play.clone()]);
        assert_eq!(result["application"], "applied", "{result}");
        let mut expected = dry.clone();
        for (frame, [left, right]) in key {
            let selected = if channel == "left" { left } else { right };
            expected[frame][output_channel] += gain * selected;
        }
        assert_detector_callback_pcm::<BLOCK>(&mut output, &expected);

        let parked = apply(vec![json!({ "kind": "set-transport", "playing": false,
                                         "positionSeconds": 0 })]);
        let fence = parked["admittedBatch"].as_u64().expect("park fence");
        output
            .render(1)
            .expect("settle the park fence for disconnect");
        let installed_class = swap_registry_class(wrong_class.to_owned());
        let wrong_runtime_disconnect = apply(vec![json!({
            "kind": "disconnect-clap-detector",
            "target": saved_connect(wrong_class, port, channel, fence)["target"].clone(),
        })]);
        swap_registry_class(installed_class);
        assert_refused(wrong_runtime_disconnect, "identity is stale");

        let target = saved_connect(CLAP_DETECTOR_PLUGIN_ID, port, channel, fence)["target"].clone();
        let result = apply(vec![
            json!({ "kind": "disconnect-clap-detector", "target": target }),
        ]);
        assert_eq!(result["application"], "applied", "{result}");
    }

    output
        .render(1)
        .expect("settle the stopped saved detector disconnect");
    let result = apply(vec![connect.clone()]);
    assert_eq!(result["application"], "applied", "{result}");
    let result = apply(vec![play.clone()]);
    assert_eq!(result["application"], "applied", "{result}");
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);

    let result = apply(vec![json!({ "kind": "set-transport", "playing": false,
                                    "positionSeconds": 0 })]);
    assert_eq!(result["application"], "applied", "{result}");
    output
        .render(1)
        .expect("settle the stopped engine-owned detector fence");
    let result = apply(vec![disconnect.clone()]);
    assert_eq!(result["application"], "applied", "{result}");
}
