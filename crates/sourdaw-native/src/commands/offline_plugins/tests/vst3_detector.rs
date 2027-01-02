//! A VST3 detector routing one live auxiliary return across callback and
//! restart.

use super::support::*;
use super::*;

#[test]
fn native_vst3_detector_routes_one_live_aux_across_callback_and_restart() {
    use crate::commands::graph::apply_live_batch;
    use crate::commands::timeline_sample_lifecycle::{
        register_timeline_material, timeline_sample_lifecycle,
    };
    use crate::host::ui_thread::call_on_ui_thread;
    use daw_plugin_host::traits::{AudioPortConnection, AudioPortDirection, AudioPortIdentity};
    use sourdaw_harness_fx::{
        LOG_ACTIVATE, LOG_BUS_INFO, LOG_DEACTIVATE, LOG_DETECTOR_ARRANGEMENT_READ,
        LOG_DETECTOR_A_ACTIVATE, LOG_DETECTOR_B_ACTIVATE, REFUSE_DETECTOR_PARAM_ID,
        SURROUND_OUTPUT_PARAM_ID, VST3_DETECTOR_CLASS_ID, WIDEN_OUTPUT_PARAM_ID,
    };

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const FRAMES: usize = 3 * BLOCK;
    let ui = Arc::new(RecordingUiThread::start());
    let fx = InstalledFx::create("vst3-detector-route");
    let descriptor = format_class_id(&VST3_DETECTOR_CLASS_ID);
    let bundle = fx.vst3_bundle.clone();
    let class = descriptor.clone();
    let wrapper = call_on_ui_thread(ui.as_ref(), move || {
        Vst3Wrapper::new(&bundle, &class, LIVE_RATE)
    })
    .expect("construct the effect on its UI thread")
    .expect("instantiate the stereo VST3 detector fixture");
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let state = AppState::default();
    let hosted = attach(
        &state,
        wrapper.into(),
        fx.load_resolution(Format::Vst3, &descriptor),
        DeviceKind::Effect,
    );
    engine
        .add_hosted_plugin(
            ENGINE_PLUGIN_ID,
            Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
        )
        .expect("register the detector fixture");
    *state.engine.lock().unwrap() = Some(engine);

    let lifecycle_request =
        |request| block_on_test(timeline_sample_lifecycle(request, &state)).unwrap();
    let owner = lifecycle_request(json!({ "action": "open" }))["owner"]
        .as_str()
        .unwrap()
        .to_owned();
    let lease = lifecycle_request(json!({ "action": "prepare", "owner": owner, "materials": [
        { "sourceId": "programme", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
        { "sourceId": "key", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
    ] }))["lease"].as_str().unwrap().to_owned();
    let programme = [(31, [0.5, -0.125]), (BLOCK, [-0.25, 0.375])];
    let key = [
        (BLOCK - 1, [0.1875, -0.125]),
        (BLOCK, [-0.25, 0.0625]),
        (2 * BLOCK + 9, [0.25, -0.03125]),
    ];
    let mut dry = vec![[0.0, 0.0]; FRAMES];
    let mut wet = dry.clone();
    for (name, impulses) in [("programme", programme.as_slice()), ("key", key.as_slice())] {
        let mut stereo = vec![[0.0; 2]; FRAMES];
        for &(frame, [l, r]) in impulses {
            stereo[frame] = [l, r];
            dry[frame][0] += l;
            dry[frame][1] += r;
            wet[frame][0] += l;
            wet[frame][1] += if name == "key" { r + 4.0 * r } else { r };
        }
        let pcm = stereo
            .into_iter()
            .flatten()
            .flat_map(f32::to_le_bytes)
            .collect();
        block_on_test(register_timeline_material(
            lease.clone(),
            name.into(),
            "1".into(),
            LIVE_RATE,
            2,
            pcm,
            &state,
        ))
        .expect("register exact stereo timeline material");
    }
    let schedule = |name: &str| {
        json!({ "kind": "schedule-clip", "playback": {
        "trackId": name, "source": { "sourceId": name, "materialVersion": "1" }, "startTime": 0, "sourceOffsetSeconds": 0,
        "durationSeconds": FRAMES as f64 / LIVE_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 } } })
    };
    let mut effect = fx_device();
    effect["externalPluginId"] = json!(descriptor);
    let arrangement = vec![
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
    let crumbs = CrumbsState::default();
    let with_lease = |commands| {
        let mut batch = batch(commands);
        batch["timelineLease"] = json!(lease);
        batch
    };
    let apply = |commands| {
        block_on_test(apply_live_batch(
            with_lease(commands),
            &state,
            &crumbs,
            Some(ui.as_ref()),
        ))
        .expect("submit the graph batch")
    };
    let assert_applied = |result: Value| assert_eq!(result["application"], "applied", "{result}");
    let assert_refused = |result: Value, reason: &str| {
        assert_eq!(result["application"], "not-applied", "{result}");
        assert!(
            result["reason"].as_str().unwrap().contains(reason),
            "{result}"
        );
    };
    assert_applied(apply(arrangement.clone()));
    output.render(1).expect("settle the stopped topology fence");

    let endpoint = |port_name| {
        let identity = hosted
            .with_control(Duration::from_secs(2), |plugin| {
                let ports = plugin.audio_ports().expect("settled VST3 ports");
                let port = ports
                    .iter()
                    .find(|port| {
                        port.direction == AudioPortDirection::Input
                            && port.name.as_deref() == Some(port_name)
                    })
                    .expect("named VST3 input");
                match port.availability {
                    Ok(AudioPortIdentity::Vst3Live(identity)) => Ok::<_, String>(identity),
                    _ => panic!("VST3 port must identify its settled layout"),
                }
            })
            .expect("read the live VST3 input identity");
        json!({ "deviceId": "d-fx", "instanceId": INSTANCE, "enginePluginId": ENGINE_PLUGIN_ID,
                "engineIncarnation": state.graph.lock().unwrap().engine_incarnation().unwrap(),
                "portIdentity": identity })
    };
    let connect = |target: &Value| {
        json!({ "kind": "connect-vst3-detector", "sourceStripId": "key-bus",
                                    "sourceChannel": "right", "target": target })
    };
    let disconnect =
        |target: &Value| json!({ "kind": "disconnect-vst3-detector", "target": target });
    let play = || json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": true });
    let stop = || json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });
    let write_controller = |param, value| {
        hosted
            .with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), move |plugin| {
                plugin.apply_host_parameter_write_to_editor(param, value);
            })
            .expect("write the probe controller on the UI thread");
    };
    let service_restart = || {
        hosted
            .with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), |plugin| {
                plugin.apply_component_restart()
            })
            .expect("run the plugin-requested restart on the fixture UI thread")
    };
    let trace = || {
        let chunk = hosted
            .with_control_on_ui_thread(Duration::from_secs(2), ui.as_ref(), |plugin| {
                plugin.get_state()
            })
            .expect("read the lifecycle state on the UI thread")
            .expect("VST3 state");
        decode_vst3_container(&chunk)
            .expect("a wrapped component state")
            .0
    };

    assert_refused(
        apply(vec![connect(&endpoint("Main"))]),
        "unique mono auxiliary",
    );
    let mut wrong_instance = endpoint("Key B");
    wrong_instance["enginePluginId"] = json!(ENGINE_PLUGIN_ID + 1);
    assert_refused(apply(vec![connect(&wrong_instance)]), "identity is stale");

    write_controller(REFUSE_DETECTOR_PARAM_ID, 1.0);
    let refused_token = endpoint("Key B");
    assert_refused(
        apply(vec![connect(&refused_token)]),
        "refused the selected detector activation",
    );
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle the stopped fence after refusal");
    write_controller(REFUSE_DETECTOR_PARAM_ID, 0.0);
    assert_refused(
        apply(vec![connect(&refused_token)]),
        "unique mono auxiliary",
    );

    let selection = endpoint("Key B");
    let trace_start = trace().len();
    assert_applied(apply(vec![connect(&selection)]));
    let lifecycle = trace();
    let lifecycle = &lifecycle[trace_start..];
    let selected = lifecycle
        .iter()
        .position(|&call| call == LOG_DETECTOR_B_ACTIVATE)
        .unwrap();
    let activated = lifecycle
        .iter()
        .position(|&call| call == LOG_ACTIVATE)
        .unwrap();
    assert_eq!(lifecycle.first(), Some(&LOG_DEACTIVATE));
    assert!(!lifecycle.contains(&LOG_DETECTOR_A_ACTIVATE));
    for readback in [
        &lifecycle[1..selected],
        &lifecycle[selected + 1..activated],
        &lifecycle[activated + 1..],
    ] {
        assert!(readback.contains(&LOG_BUS_INFO), "{lifecycle:?}");
        assert!(
            readback.contains(&LOG_DETECTOR_ARRANGEMENT_READ),
            "{lifecycle:?}"
        );
    }
    output
        .render(1)
        .expect("settle the activated detector route");
    assert_refused(
        apply(vec![disconnect(&endpoint("Key A"))]),
        "identity is stale",
    );
    assert_refused(
        apply(vec![json!({
            "kind": "set-track-output", "trackId": "programme",
            "target": { "kind": "bus", "busId": "key-bus" }
        })]),
        "cycle",
    );

    let mut offline = arrangement.clone();
    offline.push(connect(&selection));
    let refusal = block_on_test(render_graph_offline_with(
        with_lease(offline),
        OfflineRenderRequest {
            frames: FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::EngineFrameZero,
        },
        None,
        Arc::clone(&ui) as Arc<dyn UiThread>,
        &state,
        &fx.seams(),
    ))
    .expect_err("a VST3 detector identity cannot bind an offline instance");
    assert!(refusal
        .to_string()
        .contains("Offline rendering does not support VST3 detector routes"));

    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle the stopped fence before disconnect");
    assert_applied(apply(vec![disconnect(&selection), play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output.render(1).expect("settle the stopped fence");
    assert_refused(apply(vec![connect(&selection)]), "unique mono auxiliary");

    // Release only the connect batch's lease after activation. The previously
    // active silent key must be restored before the command returns refused.
    let transient =
        lifecycle_request(json!({ "action": "prepare", "owner": owner, "materials": [] }))["lease"]
            .as_str()
            .unwrap()
            .to_owned();
    let expire = AfterFirstUiVisit::new(&ui, || {
        lifecycle_request(json!({ "action": "release", "lease": transient }));
    });
    let rollback_trace_start = trace().len();
    let mut expired_setup = with_lease(vec![connect(&endpoint("Key A"))]);
    expired_setup["timelineLease"] = json!(transient);
    let expired = block_on_test(apply_live_batch(
        expired_setup,
        &state,
        &crumbs,
        Some(&expire),
    ))
    .unwrap();
    assert_refused(expired, "lease");
    let lifecycle = trace();
    let changed_buses: Vec<_> = lifecycle[rollback_trace_start..]
        .iter()
        .copied()
        .filter(|call| [LOG_DETECTOR_A_ACTIVATE, LOG_DETECTOR_B_ACTIVATE].contains(call))
        .collect();
    assert_eq!(
        changed_buses,
        [LOG_DETECTOR_A_ACTIVATE, LOG_DETECTOR_B_ACTIVATE]
    );
    let activated_port = hosted
        .with_control(Duration::from_secs(2), |plugin| {
            Ok::<_, String>(plugin.audio_ports().unwrap().iter().find_map(|port| {
                (port.connection == AudioPortConnection::Detector)
                    .then(|| port.name.clone())
                    .flatten()
            }))
        })
        .unwrap();
    assert_eq!(
        activated_port.as_deref(),
        Some("Key B"),
        "refusal restores the prior external key configuration"
    );

    let selection = endpoint("Key B");
    assert_applied(apply(vec![connect(&selection)]));
    output
        .render(1)
        .expect("settle detector before the plugin changes ports");
    write_controller(WIDEN_OUTPUT_PARAM_ID, 1.0);
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle stopped while the restart is pending");
    assert!(service_restart().expect("ambiguous layout keeps stereo programme"));
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);
    assert_applied(apply(vec![stop()]));
    output
        .render(1)
        .expect("settle the stopped fence after restart");
    assert_applied(apply(vec![disconnect(&selection)]));
    output.render(1).expect("settle stale route removal");
    assert_refused(
        apply(vec![connect(&endpoint("Key A"))]),
        "unique mono auxiliary",
    );

    write_controller(SURROUND_OUTPUT_PARAM_ID, 1.0);
    assert!(
        service_restart().is_err(),
        "six-channel programme is refused"
    );
    hosted
        .with_control(Duration::from_secs(2), |plugin| {
            assert_eq!(
                plugin.audio_ports(),
                Err(daw_plugin_host::traits::AudioPortLayoutUnavailable::Inactive)
            );
            Ok::<_, String>(())
        })
        .unwrap();
    write_controller(SURROUND_OUTPUT_PARAM_ID, 0.0);
    write_controller(WIDEN_OUTPUT_PARAM_ID, 0.0);
    assert!(service_restart().expect("restore the distinct stereo layout"));
    assert_applied(apply(vec![connect(&endpoint("Key B"))]));
    output
        .render(1)
        .expect("settle the fresh detector selection");
    assert_applied(apply(vec![play()]));
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);

    // Release the command producer, then the callback's owner. The fixture's
    // last reference takes component and module teardown back to its UI thread.
    drop(state);
    drop(output);
    assert_eq!(Arc::strong_count(&hosted), 1);
    let ui_thread = ui.thread_id;
    call_on_ui_thread(ui.as_ref(), move || {
        assert_eq!(thread::current().id(), ui_thread);
        drop(hosted);
    })
    .expect("release the VST3 fixture on its construction thread");
}

#[test]
fn native_vst3_saved_project_detector_binds_by_port_name_and_stopped_fence() {
    use crate::commands::graph::apply_live_batch;
    use crate::commands::timeline_sample_lifecycle::{
        register_timeline_material, timeline_sample_lifecycle,
    };
    use crate::host::ui_thread::call_on_ui_thread;
    use sourdaw_harness_fx::VST3_DETECTOR_CLASS_ID;

    const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
    const FRAMES: usize = 3 * BLOCK;
    let ui = Arc::new(RecordingUiThread::start());
    let fx = InstalledFx::create("vst3-saved-detector-route");
    let descriptor = format_class_id(&VST3_DETECTOR_CLASS_ID);
    let bundle = fx.vst3_bundle.clone();
    let class = descriptor.clone();
    let wrapper = call_on_ui_thread(ui.as_ref(), move || {
        Vst3Wrapper::new(&bundle, &class, LIVE_RATE)
    })
    .expect("construct the effect on its UI thread")
    .expect("instantiate the stereo VST3 detector fixture");
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    let state = AppState::default();
    let hosted = attach(
        &state,
        wrapper.into(),
        fx.load_resolution(Format::Vst3, &descriptor),
        DeviceKind::Effect,
    );
    engine
        .add_hosted_plugin(
            ENGINE_PLUGIN_ID,
            Box::new(HostedPluginSlot::new(Arc::clone(&hosted))),
        )
        .expect("register the detector fixture");
    *state.engine.lock().unwrap() = Some(engine);

    let lifecycle_request =
        |request| block_on_test(timeline_sample_lifecycle(request, &state)).unwrap();
    let owner = lifecycle_request(json!({ "action": "open" }))["owner"]
        .as_str()
        .unwrap()
        .to_owned();
    let lease = lifecycle_request(json!({ "action": "prepare", "owner": owner, "materials": [
        { "sourceId": "programme", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
        { "sourceId": "key", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
    ] }))["lease"].as_str().unwrap().to_owned();
    let programme = [(31, [0.5, -0.125]), (BLOCK, [-0.25, 0.375])];
    let key = [
        (BLOCK - 1, [0.1875, -0.125]),
        (BLOCK, [-0.25, 0.0625]),
        (2 * BLOCK + 9, [0.25, -0.03125]),
    ];
    let mut dry = vec![[0.0, 0.0]; FRAMES];
    let mut wet = dry.clone();
    for (name, impulses) in [("programme", programme.as_slice()), ("key", key.as_slice())] {
        let mut stereo = vec![[0.0; 2]; FRAMES];
        for &(frame, [l, r]) in impulses {
            stereo[frame] = [l, r];
            dry[frame][0] += l;
            dry[frame][1] += r;
            wet[frame][0] += l;
            wet[frame][1] += if name == "key" { r + 4.0 * r } else { r };
        }
        let pcm = stereo
            .into_iter()
            .flatten()
            .flat_map(f32::to_le_bytes)
            .collect();
        block_on_test(register_timeline_material(
            lease.clone(),
            name.into(),
            "1".into(),
            LIVE_RATE,
            2,
            pcm,
            &state,
        ))
        .expect("register exact stereo timeline material");
    }
    let schedule = |name: &str| {
        json!({ "kind": "schedule-clip", "playback": {
        "trackId": name, "source": { "sourceId": name, "materialVersion": "1" }, "startTime": 0, "sourceOffsetSeconds": 0,
        "durationSeconds": FRAMES as f64 / LIVE_RATE, "playbackRate": 1, "gain": 1,
        "fade": { "microFadeSeconds": 0 } } })
    };
    let mut effect = fx_device();
    effect["externalPluginId"] = json!(descriptor);
    let arrangement = vec![
        strip("programme", json!([effect])),
        json!({ "kind": "create-bus-strip", "busId": "key-bus", "name": "Key",
                "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
                "devices": [], "honorMuted": true, "contributesAudio": true }),
        strip("key", json!([])),
        json!({ "kind": "set-track-output", "trackId": "key", "target": { "kind": "bus", "busId": "key-bus" } }),
        schedule("programme"),
        schedule("key"),
    ];
    let crumbs = CrumbsState::default();
    let apply = |commands| {
        let mut batch = batch(commands);
        batch["timelineLease"] = json!(lease);
        block_on_test(apply_live_batch(batch, &state, &crumbs, Some(ui.as_ref())))
            .expect("submit the graph batch")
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
    let setup = apply(arrangement);
    assert_eq!(setup["application"], "applied", "{setup}");
    let setup_fence = setup["admittedBatch"].as_u64().expect("setup fence");
    let incarnation = state.graph.lock().unwrap().engine_incarnation().unwrap();

    let saved_target = |descriptor_id: &str, port_name: &str, stopped_fence: u64| {
        json!({
            "deviceId": "d-fx",
            "instanceId": INSTANCE,
            "engineIncarnation": incarnation,
            "projectEndpoint": {
                "trackId": "programme",
                "descriptorId": descriptor_id,
                "portName": port_name,
                "stoppedFence": stopped_fence,
            },
        })
    };
    let saved_connect = |descriptor_id: &str, port_name: &str, stopped_fence: u64| {
        json!({
            "kind": "connect-vst3-detector",
            "sourceStripId": "key-bus",
            "sourceChannel": "right",
            "target": saved_target(descriptor_id, port_name, stopped_fence),
        })
    };
    let saved_disconnect = |descriptor_id: &str, port_name: &str, stopped_fence: u64| {
        json!({
            "kind": "disconnect-vst3-detector",
            "target": saved_target(descriptor_id, port_name, stopped_fence),
        })
    };

    assert_refused(
        apply(vec![saved_connect(&descriptor, "Key B", setup_fence)]),
        "settled stopped transport",
    );
    output.render(1).expect("settle the stopped setup fence");

    assert_refused(
        apply(vec![saved_connect(
            "00000000000000000000000000000000",
            "Key B",
            setup_fence,
        )]),
        "identity is stale",
    );
    assert_refused(
        apply(vec![saved_connect(&descriptor, "Key B", setup_fence - 1)]),
        "settled stopped transport",
    );
    assert_refused(
        apply(vec![saved_connect(&descriptor, "Missing Key", setup_fence)]),
        "unique mono auxiliary",
    );

    let connected = apply(vec![saved_connect(&descriptor, "Key B", setup_fence)]);
    assert_eq!(connected["application"], "applied", "{connected}");
    output
        .render(1)
        .expect("settle the connected detector fence");

    let play = || json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": true });
    let stop = || json!({ "kind": "set-transport", "playing": false, "positionSeconds": 0 });

    assert_eq!(apply(vec![play()])["application"], "applied");
    assert_detector_callback_pcm::<BLOCK>(&mut output, &wet);
    let stopped = apply(vec![stop()]);
    assert_eq!(stopped["application"], "applied", "{stopped}");
    let stopped_fence = stopped["admittedBatch"].as_u64().expect("stop fence");
    output
        .render(1)
        .expect("settle the stopped fence before disconnect");

    assert_eq!(
        apply(vec![saved_disconnect(&descriptor, "Key B", stopped_fence)])["application"],
        "applied"
    );
    output
        .render(1)
        .expect("settle the disconnected detector fence");
    assert_eq!(apply(vec![play()])["application"], "applied");
    assert_detector_callback_pcm::<BLOCK>(&mut output, &dry);

    drop(state);
    drop(output);
    assert_eq!(Arc::strong_count(&hosted), 1);
    let ui_thread = ui.thread_id;
    call_on_ui_thread(ui.as_ref(), move || {
        assert_eq!(thread::current().id(), ui_thread);
        drop(hosted);
    })
    .expect("release the VST3 fixture on its construction thread");
}
