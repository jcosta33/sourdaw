//! Saved/project VST3 detector routes in offline render and probe mapping.

use super::support::*;
use super::*;
use crate::commands::graph::{apply_live_batch, map_graph_batch};
use crate::commands::timeline_sample_lifecycle::{
    register_timeline_material, timeline_sample_lifecycle,
};
use crate::host::ui_thread::call_on_ui_thread;
use sourdaw_harness_fx::{VST3_DETECTOR_CLASS_ID, WIDEN_OUTPUT_PARAM_ID};

const BLOCK: usize = daw_engine::offline::OFFLINE_BLOCK_FRAMES;
const FRAMES: usize = 4 * BLOCK;
const ECHO_INSTANCE: &str = "fx-echo";
const ECHO_PLUGIN_ID: usize = ENGINE_PLUGIN_ID + 1;

struct Vst3DetectorFixture {
    ui: Arc<RecordingUiThread>,
    fx: InstalledFx,
    descriptor: String,
    hosted: Arc<SharedHostedPlugin>,
    state: AppState,
    output: daw_engine::CaptureLifecycleDriver,
    lease: String,
}

impl Vst3DetectorFixture {
    fn create(test_name: &str, programme: &[(usize, [f32; 2])], key: &[(usize, [f32; 2])]) -> Self {
        let ui = Arc::new(RecordingUiThread::start());
        let fx = InstalledFx::create(test_name);
        let descriptor = format_class_id(&VST3_DETECTOR_CLASS_ID);
        let bundle = fx.vst3_bundle.clone();
        let class = descriptor.clone();
        let wrapper = call_on_ui_thread(ui.as_ref(), move || {
            Vst3Wrapper::new(&bundle, &class, LIVE_RATE)
        })
        .expect("construct detector on UI thread")
        .expect("instantiate VST3 detector fixture");
        let (mut engine, output) =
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
            .expect("register VST3 detector fixture");
        *state.engine.lock().unwrap() = Some(engine);

        let lifecycle =
            |request| block_on_test(timeline_sample_lifecycle(request, &state)).unwrap();
        let owner = lifecycle(json!({ "action": "open" }))["owner"]
            .as_str()
            .unwrap()
            .to_owned();
        let lease = lifecycle(json!({
            "action": "prepare", "owner": owner, "materials": [
                { "sourceId": "programme", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
                { "sourceId": "key", "version": "1", "frames": FRAMES, "channels": 2, "sampleRate": LIVE_RATE },
            ]
        }))["lease"]
            .as_str()
            .unwrap()
            .to_owned();
        register_stereo_impulse_material(&state, &lease, "programme", programme);
        register_stereo_impulse_material(&state, &lease, "key", key);
        Self {
            ui,
            fx,
            descriptor,
            hosted,
            state,
            output,
            lease,
        }
    }

    fn with_lease(&self, commands: Vec<Value>) -> Value {
        let mut payload = batch(commands);
        payload["timelineLease"] = json!(self.lease);
        payload
    }

    fn apply(&self, commands: Vec<Value>) -> Value {
        let result = block_on_test(apply_live_batch(
            self.with_lease(commands),
            &self.state,
            &CrumbsState::default(),
            Some(self.ui.as_ref()),
        ))
        .expect("submit graph batch");
        assert_eq!(result["application"], "applied", "{result}");
        result
    }

    fn teardown(self, extra_vst3: Option<Arc<SharedHostedPlugin>>) {
        drop(self.state);
        drop(self.output);
        assert_eq!(Arc::strong_count(&self.hosted), 1);
        if let Some(extra) = &extra_vst3 {
            assert_eq!(Arc::strong_count(extra), 1);
        }
        let ui_thread = self.ui.thread_id;
        let hosted = self.hosted;
        call_on_ui_thread(self.ui.as_ref(), move || {
            assert_eq!(thread::current().id(), ui_thread);
            drop(hosted);
            drop(extra_vst3);
        })
        .expect("release VST3 fixtures on construction thread");
    }
}

fn register_stereo_impulse_material(
    state: &AppState,
    lease: &str,
    name: &str,
    impulses: &[(usize, [f32; 2])],
) {
    let mut stereo = vec![[0.0f32; 2]; FRAMES];
    for &(frame, [l, r]) in impulses {
        stereo[frame] = [l, r];
    }
    let pcm = stereo
        .into_iter()
        .flatten()
        .flat_map(f32::to_le_bytes)
        .collect();
    block_on_test(register_timeline_material(
        lease.to_owned(),
        name.into(),
        "1".into(),
        LIVE_RATE,
        2,
        pcm,
        state,
    ))
    .expect("register exact stereo timeline material");
}

fn detector_arrangement(detector_descriptor: &str, extra_devices: Vec<Value>) -> Vec<Value> {
    let mut detector_device = fx_device();
    detector_device["externalPluginId"] = json!(detector_descriptor);
    let mut devices = vec![detector_device];
    devices.extend(extra_devices);
    let schedule = |track_id: &str| {
        json!({ "kind": "schedule-clip", "playback": {
            "trackId": track_id, "source": { "sourceId": track_id, "materialVersion": "1" },
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": FRAMES as f64 / LIVE_RATE,
            "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 }
        } })
    };
    vec![
        strip("programme", json!(devices)),
        json!({
            "kind": "create-bus-strip", "busId": "key-bus", "name": "Key",
            "state": { "gain": 1, "pan": 0, "muted": false, "soloGated": false, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": true
        }),
        strip("key", json!([])),
        json!({ "kind": "set-track-output", "trackId": "key", "target": { "kind": "bus", "busId": "key-bus" } }),
        schedule("programme"),
        schedule("key"),
    ]
}

fn saved_vst3_connect(
    incarnation: &str,
    descriptor_id: &str,
    port_name: &str,
    stopped_fence: u64,
) -> Value {
    json!({
        "kind": "connect-vst3-detector", "sourceStripId": "key-bus", "sourceChannel": "right",
        "target": {
            "deviceId": "d-fx", "instanceId": INSTANCE, "engineIncarnation": incarnation,
            "projectEndpoint": {
                "trackId": "programme", "descriptorId": descriptor_id,
                "portName": port_name, "stoppedFence": stopped_fence,
            },
        },
    })
}

fn expected_unequal_latency_pcm(
    programme: &[(usize, [f32; 2])],
    key: &[(usize, [f32; 2])],
    frames: usize,
    head: usize,
    wet_detector: bool,
) -> Vec<[f32; 2]> {
    let mut detector_out = vec![[0.0f32; 2]; frames + head];
    for &(frame, [l, r]) in programme {
        if frame < detector_out.len() {
            detector_out[frame][0] += l;
            detector_out[frame][1] += r;
        }
    }
    if wet_detector {
        for &(frame, [_l, r]) in key {
            if frame < detector_out.len() {
                detector_out[frame][1] += 4.0 * r;
            }
        }
    }

    let gain = LIVE_GAIN as f32;
    let mut expected = vec![[0.0f32; 2]; frames];
    for (out_frame, frame_out) in expected.iter_mut().enumerate() {
        let engine_frame = out_frame + head;
        let tap = |delay: usize| {
            engine_frame
                .checked_sub(delay)
                .and_then(|at| detector_out.get(at))
                .copied()
                .unwrap_or([0.0, 0.0])
        };
        let delayed = tap(LATENCY_FRAMES);
        let echoed = tap(LATENCY_FRAMES + ECHO_FRAMES);
        for (channel, slot) in frame_out.iter_mut().enumerate() {
            *slot += gain * (delayed[channel] + 0.5 * echoed[channel]);
        }
        if let Some(key_at) = engine_frame.checked_sub(LATENCY_FRAMES) {
            for &(frame, [l, r]) in key {
                if frame == key_at {
                    frame_out[0] += l;
                    frame_out[1] += r;
                }
            }
        }
    }
    expected
}

fn assert_stereo_bytes_equal(bytes: &[u8], expected: &[[f32; 2]], subject: &str) {
    let (left, right) = decode_stereo_frames(bytes);
    assert_eq!(left.len(), expected.len(), "{subject} frame count");
    for (frame, ((actual_l, actual_r), expected_pair)) in left
        .into_iter()
        .zip(right)
        .zip(expected.iter().copied())
        .enumerate()
    {
        assert_eq!(
            [actual_l, actual_r],
            expected_pair,
            "{subject} frame {frame}"
        );
    }
}

#[test]
fn native_vst3_saved_detector_renders_offline_matching_live_with_unequal_latency() {
    let programme = [(31, [0.5, -0.125]), (BLOCK, [-0.25, 0.375])];
    let key = [
        (BLOCK - 1, [0.1875, -0.125]),
        (BLOCK, [-0.25, 0.0625]),
        (2 * BLOCK + 9, [0.25, -0.03125]),
    ];
    let mut fixture = Vst3DetectorFixture::create("vst3-offline-detector-pdc", &programme, &key);

    let echo_descriptor = processing_class(Format::Vst3);
    let echo_hosted = Arc::new(SharedHostedPlugin::new(live_runtime(
        &fixture.fx,
        Format::Vst3,
        &echo_descriptor,
    )));
    fixture.state.engine_plugins.lock().unwrap().insert(
        ECHO_INSTANCE.into(),
        EnginePluginInstanceData {
            engine_plugin_id: ECHO_PLUGIN_ID,
            runtime: Arc::clone(&echo_hosted),
            name: "Sourdaw Harness Fx".into(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: fixture.fx.load_resolution(Format::Vst3, &echo_descriptor),
        },
    );
    {
        let mut engine_guard = fixture.state.engine.lock().unwrap();
        let engine = engine_guard.as_mut().unwrap();
        engine
            .add_hosted_plugin(
                ECHO_PLUGIN_ID,
                Box::new(HostedPluginSlot::new(Arc::clone(&echo_hosted))),
            )
            .expect("register VST3 echo fixture");
        engine
            .set_effect_latency(ECHO_PLUGIN_ID, LATENCY_FRAMES)
            .expect("declare fixed echo latency");
    }

    let mut echo_device = fx_device();
    echo_device["id"] = json!("d-echo");
    echo_device["externalPluginId"] = json!(echo_descriptor);
    echo_device["externalInstanceId"] = json!(ECHO_INSTANCE);
    let arrangement = detector_arrangement(&fixture.descriptor, vec![echo_device]);

    let setup = fixture.apply(arrangement.clone());
    let setup_fence = setup["admittedBatch"].as_u64().expect("setup fence");
    fixture
        .output
        .render(1)
        .expect("settle stopped setup fence");

    let incarnation = fixture
        .state
        .graph
        .lock()
        .unwrap()
        .engine_incarnation()
        .unwrap();
    let connect_cmd = saved_vst3_connect(&incarnation, &fixture.descriptor, "Key B", setup_fence);
    fixture.apply(vec![connect_cmd.clone()]);
    fixture
        .output
        .render(1)
        .expect("settle connected detector fence");

    fixture.apply(vec![
        json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": true }),
    ]);
    let expected_raw_wet = expected_unequal_latency_pcm(&programme, &key, FRAMES, 0, true);
    assert_detector_callback_pcm::<BLOCK>(&mut fixture.output, &expected_raw_wet);

    let mut offline_wet = arrangement.clone();
    offline_wet.push(connect_cmd.clone());
    let render_offline = |commands: Vec<Value>, head: OfflineRenderHead| {
        block_on_test(render_graph_offline_with(
            fixture.with_lease(commands),
            OfflineRenderRequest {
                frames: FRAMES as u32,
                sample_rate: LIVE_RATE,
                head,
            },
            None,
            Arc::clone(&fixture.ui) as Arc<dyn UiThread>,
            &fixture.state,
            &fixture.fx.seams(),
        ))
        .expect("offline render succeeds")
    };

    let raw_bytes = render_offline(offline_wet.clone(), OfflineRenderHead::EngineFrameZero);
    assert_stereo_bytes_equal(&raw_bytes, &expected_raw_wet, "offline raw wet");

    let expected_trimmed_wet =
        expected_unequal_latency_pcm(&programme, &key, FRAMES, LATENCY_FRAMES, true);
    let trimmed_bytes = render_offline(
        offline_wet.clone(),
        OfflineRenderHead::MasterCompensationTrimmed,
    );
    assert_stereo_bytes_equal(&trimmed_bytes, &expected_trimmed_wet, "offline trimmed wet");

    let render_id = sectioned_render_id("vst3-detector-pdc");
    block_on_test(begin_graph_offline_with(
        fixture.with_lease(offline_wet),
        OfflineRenderRequest {
            frames: FRAMES as u32,
            sample_rate: LIVE_RATE,
            head: OfflineRenderHead::MasterCompensationTrimmed,
        },
        render_id.clone(),
        Arc::clone(&fixture.ui) as Arc<dyn UiThread>,
        &fixture.state,
        &fixture.fx.seams(),
    ))
    .expect("begin sectioned offline render");
    let sectioned_bytes = block_on_test(async {
        let expected_len = FRAMES * 2 * 4;
        let mut bytes = Vec::with_capacity(expected_len);
        while bytes.len() < expected_len {
            bytes.extend_from_slice(
                &next_graph_offline_section(render_id.clone(), &fixture.state)
                    .await
                    .expect("pull offline section"),
            );
        }
        bytes
    });
    wait_until_render_released(&fixture.state, &render_id);
    assert_eq!(sectioned_bytes, trimmed_bytes);

    let expected_trimmed_dry =
        expected_unequal_latency_pcm(&programme, &key, FRAMES, LATENCY_FRAMES, false);
    let dry_bytes = render_offline(
        arrangement.clone(),
        OfflineRenderHead::MasterCompensationTrimmed,
    );
    assert_stereo_bytes_equal(&dry_bytes, &expected_trimmed_dry, "offline trimmed dry");

    let mut superseded = arrangement;
    superseded.push(connect_cmd);
    superseded.push(json!({
        "kind": "disconnect-vst3-detector",
        "target": {
            "deviceId": "d-fx", "instanceId": INSTANCE, "engineIncarnation": incarnation,
            "projectEndpoint": {
                "trackId": "programme", "descriptorId": fixture.descriptor,
                "portName": "Key B", "stoppedFence": setup_fence,
            },
        },
    }));
    let superseded_bytes = render_offline(superseded, OfflineRenderHead::MasterCompensationTrimmed);
    assert_stereo_bytes_equal(
        &superseded_bytes,
        &expected_trimmed_dry,
        "offline superseded dry",
    );

    fixture.teardown(Some(echo_hosted));
}

#[test]
fn native_vst3_offline_detector_refuses_missing_ambiguous_cycle_and_arrival_paths() {
    use daw_plugin_host::traits::{AudioPortDirection, AudioPortIdentity};

    let mut fixture = Vst3DetectorFixture::create(
        "vst3-offline-detector-refusals",
        &[(31, [0.5, -0.125])],
        &[(31, [0.125, -0.25])],
    );
    let arrangement = detector_arrangement(&fixture.descriptor, Vec::new());
    let setup = fixture.apply(arrangement.clone());
    let setup_fence = setup["admittedBatch"].as_u64().expect("setup fence");
    fixture
        .output
        .render(1)
        .expect("settle stopped setup fence");
    let incarnation = fixture
        .state
        .graph
        .lock()
        .unwrap()
        .engine_incarnation()
        .unwrap();
    let connect_port = |port_name: &str| {
        saved_vst3_connect(&incarnation, &fixture.descriptor, port_name, setup_fence)
    };

    let assert_offline_refusal = |commands: Vec<Value>, expected_text: &str| {
        let refusal = block_on_test(render_graph_offline_with(
            fixture.with_lease(commands),
            OfflineRenderRequest {
                frames: FRAMES as u32,
                sample_rate: LIVE_RATE,
                head: OfflineRenderHead::EngineFrameZero,
            },
            None,
            Arc::clone(&fixture.ui) as Arc<dyn UiThread>,
            &fixture.state,
            &fixture.fx.seams(),
        ))
        .expect_err("offline render must refuse invalid VST3 detector route");
        let text = refusal.to_string();
        assert!(
            text.contains(expected_text),
            "expected '{expected_text}' in refusal: {text}"
        );
    };

    for bad_port in ["Missing Key", "", "Main"] {
        let mut cmds = arrangement.clone();
        cmds.push(connect_port(bad_port));
        assert_offline_refusal(cmds, "unique mono auxiliary");
    }

    let mut wrong_descriptor = arrangement.clone();
    wrong_descriptor.push(saved_vst3_connect(
        &incarnation,
        "00000000000000000000000000000000",
        "Key B",
        setup_fence,
    ));
    assert_offline_refusal(wrong_descriptor, "identity is stale");

    let mut cycle_cmds = arrangement.clone();
    cycle_cmds.push(json!({
        "kind": "set-track-output", "trackId": "programme",
        "target": { "kind": "bus", "busId": "key-bus" }
    }));
    cycle_cmds.push(connect_port("Key B"));
    assert_offline_refusal(cycle_cmds.clone(), "cycle");

    let mut arrival_cmds = arrangement.clone();
    arrival_cmds.push(json!({
        "kind": "insert-device", "trackId": "key", "index": 0,
        "device": { "id": "limiter", "name": "Crust", "type": "crust", "bypassed": false, "parameterValues": {} }
    }));
    arrival_cmds.push(connect_port("Key B"));
    assert_offline_refusal(arrival_cmds, "cannot align");

    let live_identity = fixture
        .hosted
        .with_control(Duration::from_secs(2), |plugin| {
            let ports = plugin.audio_ports().expect("settled VST3 ports");
            let port = ports
                .iter()
                .find(|port| {
                    port.direction == AudioPortDirection::Input
                        && port.name.as_deref() == Some("Key B")
                })
                .expect("Key B port");
            match port.availability {
                Ok(AudioPortIdentity::Vst3Live(identity)) => Ok::<_, String>(identity),
                _ => panic!("expected Vst3Live port identity"),
            }
        })
        .expect("read live VST3 detector identity");
    let mut ephemeral_cmds = arrangement.clone();
    ephemeral_cmds.push(json!({
        "kind": "connect-vst3-detector", "sourceStripId": "key-bus", "sourceChannel": "right",
        "target": {
            "deviceId": "d-fx", "instanceId": INSTANCE,
            "enginePluginId": ENGINE_PLUGIN_ID, "engineIncarnation": incarnation,
            "portIdentity": live_identity,
        },
    }));
    assert_offline_refusal(
        ephemeral_cmds,
        "Offline rendering does not support VST3 detector routes",
    );

    let probe = |commands: Vec<Value>| {
        block_on_test(map_graph_batch(
            json!([]),
            fixture.with_lease(commands),
            LIVE_RATE,
            None,
            &fixture.state,
        ))
        .expect("map_graph_batch returns JSON")
    };
    let mut valid_probe = arrangement.clone();
    valid_probe.push(connect_port("Key B"));
    assert_eq!(probe(valid_probe)["application"], "applied");

    let mut missing_probe = arrangement.clone();
    missing_probe.push(connect_port("Missing Key"));
    let missing_result = probe(missing_probe);
    assert_eq!(missing_result["application"], "not-applied");
    let missing_reason = missing_result["reason"].as_str().unwrap();
    assert!(missing_reason.contains("unique mono auxiliary"));

    let mut stale_probe = arrangement.clone();
    stale_probe.push(saved_vst3_connect(
        &incarnation,
        "00000000000000000000000000000000",
        "Key B",
        setup_fence,
    ));
    let stale_result = probe(stale_probe);
    assert_eq!(stale_result["application"], "not-applied");
    let stale_reason = stale_result["reason"].as_str().unwrap();
    assert!(stale_reason.contains("identity is stale"));

    let cycle_result = probe(cycle_cmds);
    assert_eq!(cycle_result["application"], "not-applied");
    let cycle_reason = cycle_result["reason"].as_str().unwrap();
    assert!(cycle_reason.contains("cycle"));

    let restarted = fixture
        .hosted
        .with_control_on_ui_thread(Duration::from_secs(2), fixture.ui.as_ref(), |plugin| {
            plugin.apply_host_parameter_write_to_editor(WIDEN_OUTPUT_PARAM_ID, 1.0);
            plugin.apply_component_restart()
        })
        .expect("widen output on UI thread")
        .expect("ambiguous layout keeps stereo programme");
    assert!(restarted);

    let mut ambiguous_cmds = arrangement;
    ambiguous_cmds.push(connect_port("Key A"));
    assert_offline_refusal(ambiguous_cmds, "unique mono auxiliary");

    fixture.teardown(None);
}
