use super::support::*;
use super::*;
use crate::commands::plugins::{
    register_runtime_with_engine, set_plugin_parameter, RegisteredPlugin,
};
use crate::events::EventSink;
use crate::host::hint_test_support;
use crate::host::latency_watcher::sweep_registered_for_test;
use crate::host::plugin_host_requests::registered_ui_thread_guard;
use crate::host::ui_thread::call_on_ui_thread;
use daw_core::PluginInstanceId;
use daw_engine::CaptureLifecycleDriver;
use sourdaw_harness_fx::{CLAP_VARIABLE_DELAY_PLUGIN_ID, GAIN_DEFAULT, LATENCY_SELECTION_PARAM_ID};
use std::panic::{catch_unwind, resume_unwind, AssertUnwindSafe};

const CALLBACK_FRAMES: usize = 128;
const STAGE_FRAMES: usize = 2_048;
// Let the callback consume the new hold and run past the fixture's delay and echo.
const SETTLING_FRAMES: usize = 1_024;
const WET_MARKER_FRAME: usize = SETTLING_FRAMES + 13;
const DRY_MARKER_FRAME: usize = SETTLING_FRAMES + 41;
const WET_PULSE: [f32; 2] = [0.5, -0.25];
const DRY_PULSE: [f32; 2] = [-0.125, 0.0625];
const STAGES: [(usize, Option<f64>); 3] =
    [(LATENCY_FRAMES, None), (128, Some(1.0)), (64, Some(0.0))];

#[derive(Default)]
struct LatencyEvents(Mutex<Vec<(String, Value)>>);

impl EventSink for LatencyEvents {
    fn emit_json(&self, event: &str, payload: Value) {
        self.0.lock().unwrap().push((event.to_owned(), payload));
    }
}

fn schedule_restart_markers(state: &AppState) -> Value {
    let mut commands = vec![strip("wet", json!([fx_device()])), strip("dry", json!([]))];
    let mut samples = state.timeline_samples.lock().expect("timeline samples");
    for (track, pulse, marker) in [
        ("wet", WET_PULSE, WET_MARKER_FRAME),
        ("dry", DRY_PULSE, DRY_MARKER_FRAME),
    ] {
        samples.insert(
            track.to_owned(),
            TimelineSample {
                left: vec![pulse[0], 0.0].into(),
                right: vec![pulse[1], 0.0].into(),
                sample_rate: LIVE_RATE as f32,
            },
        );
        for stage in 0..STAGES.len() {
            let frame = stage * STAGE_FRAMES + marker;
            commands.push(json!({ "kind": "schedule-clip", "playback": {
                "trackId": track, "source": { "sourceId": track },
                "startTime": frame as f64 / LIVE_RATE, "sourceOffsetSeconds": 0,
                "durationSeconds": 2.0 / LIVE_RATE, "playbackRate": 1, "gain": 1,
                "fade": { "microFadeSeconds": 0 }
            } }));
        }
    }
    commands.push(json!({ "kind": "set-transport", "playing": true, "positionSeconds": 0 }));
    batch(commands)
}

fn expected_restart_pcm(latency: usize) -> Vec<f32> {
    let mut expected = vec![0.0; 2 * STAGE_FRAMES];
    let wet = WET_PULSE.map(|sample| sample * GAIN_DEFAULT as f32);
    let echo = wet.map(|sample| sample * 0.5);
    for (frame, samples) in [
        (WET_MARKER_FRAME + latency, wet),
        (WET_MARKER_FRAME + latency + ECHO_FRAMES, echo),
        (DRY_MARKER_FRAME + latency, DRY_PULSE),
    ] {
        expected[2 * frame..2 * frame + 2].copy_from_slice(&samples);
    }
    expected
}

#[test]
fn clap_latency_restart_realigns_settled_native_callback_pcm() {
    let _hint_guard = hint_test_support::guard();
    let ui = Arc::new(RecordingUiThread::start());
    let _registered = registered_ui_thread_guard(Some(Arc::clone(&ui) as Arc<dyn UiThread>));
    let fx = InstalledFx::create("clap-restart-latency");
    let (mut engine, mut output) =
        daw_engine::capture_lifecycle_fixture(64, false).expect("native output callback");
    assert_eq!(f64::from(engine.sample_rate()), LIVE_RATE);

    let load_resolution = fx.load_resolution(Format::Clap, CLAP_VARIABLE_DELAY_PLUGIN_ID);
    let path = fx.clap_path.clone();
    let (wrapper, parameters, latency_frames) = call_on_ui_thread(ui.as_ref(), move || {
        ClapWrapper::new(
            path.to_str().expect("CLAP path"),
            CLAP_VARIABLE_DELAY_PLUGIN_ID,
            LIVE_RATE,
        )
        .map(|wrapper| {
            let parameters = wrapper.get_parameters();
            let latency_frames = wrapper.latency_samples() as usize;
            (wrapper, parameters, latency_frames)
        })
    })
    .expect("the CLAP construction reaches its UI thread")
    .expect("the variable-delay CLAP instance loads");
    let state = AppState::default();
    let registration = register_runtime_with_engine(
        &mut engine,
        &state,
        INSTANCE,
        wrapper.into(),
        RegisteredPlugin {
            name: "Sourdaw Harness Fx Variable Delay",
            parameters: &parameters,
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            latency_frames,
            load_resolution: &load_resolution,
            reload_receipt: None,
            loading_document: None,
        },
    );
    let registration = match registration {
        Ok(registration) => registration,
        Err(refusal) => {
            let reason = refusal.reason;
            let runtime = refusal.runtime;
            drop(output);
            drop(engine);
            let release = call_on_ui_thread(ui.as_ref(), move || {
                drop(state);
                drop(runtime);
            });
            panic!("CLAP registration failed: {reason}; UI release: {release:?}");
        }
    };
    let runtime = registration.runtime;
    let teardown_threads = Arc::new(Mutex::new(Vec::new()));
    runtime.witness_teardown(Arc::clone(&teardown_threads));
    *state.engine.lock().expect("engine") = Some(engine);

    let assertions = catch_unwind(AssertUnwindSafe(|| {
        assert_restart_pcm(&state, ui.as_ref(), &mut output, latency_frames);
    }));
    drop(output);
    let release = call_on_ui_thread(ui.as_ref(), move || {
        drop(state);
        drop(runtime);
    });
    if let Err(failure) = assertions {
        resume_unwind(failure);
    }
    release.expect("release the hosted instance on its UI thread");
    assert_eq!(*teardown_threads.lock().unwrap(), vec![ui.thread_id]);
}

fn assert_restart_pcm(
    state: &AppState,
    ui: &RecordingUiThread,
    output: &mut CaptureLifecycleDriver,
    latency_frames: usize,
) {
    assert_eq!(latency_frames, 64);
    let commands = schedule_restart_markers(state);
    let crumbs = CrumbsState::default();
    let result = block_on_test(apply_graph_commands(commands, state, &crumbs))
        .expect("submit the hosted effect and dry sibling");
    assert_eq!(result["application"], "applied", "{result}");

    let events = LatencyEvents::default();
    let latency_state = || {
        state
            .with_engine_plugin_on_ui_thread(INSTANCE, ui, |plugin| {
                (
                    plugin.latency_samples() as usize,
                    plugin.has_pending_latency_change(),
                )
            })
            .expect("read the CLAP latency and pending restart")
    };
    let mut expected_events = Vec::new();
    let mut previous_latency = latency_frames;
    for (latency, selection) in STAGES {
        let expected = expected_restart_pcm(latency);
        if let Some(selection) = selection {
            block_on_test(set_plugin_parameter(
                PluginInstanceId(INSTANCE.into()),
                LATENCY_SELECTION_PARAM_ID,
                selection,
                state,
            ))
            .expect("enqueue the user latency selection");
            assert_eq!(latency_state(), (previous_latency, false));
        }

        for (block, expected_pcm) in expected
            .as_chunks::<{ 2 * CALLBACK_FRAMES }>()
            .0
            .iter()
            .enumerate()
        {
            output.service_owner_commands();
            let actual = output
                .render_pcm(CALLBACK_FRAMES)
                .expect("stereo callback PCM");
            assert_frames_equal(actual, expected_pcm);

            if block == 0 && selection.is_some() {
                assert_eq!(latency_state(), (previous_latency, true));
                assert_eq!(*events.0.lock().unwrap(), expected_events);

                let completed_ui_tasks = ui.tasks_run();
                sweep_registered_for_test(&state.engine_plugins, &state.engine, &events);
                assert_eq!(ui.tasks_run(), completed_ui_tasks + 1);
                let latency_ms = latency as f64 / LIVE_RATE * 1_000.0;
                expected_events.push((
                    "plugin-latency-changed".to_owned(),
                    json!({ "instance_id": INSTANCE, "latency_ms": latency_ms }),
                ));
                assert_eq!(*events.0.lock().unwrap(), expected_events);
                assert_eq!(latency_state().0, latency);
            }
        }

        sweep_registered_for_test(&state.engine_plugins, &state.engine, &events);
        assert_eq!(*events.0.lock().unwrap(), expected_events);
        previous_latency = latency;
    }
}
