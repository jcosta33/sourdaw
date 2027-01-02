use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use daw_engine::scheduler::GraphCommand;
use daw_engine::EngineOpenOptions;
use daw_plugin_host::ClapWrapper;
use serde_json::json;

use crate::block_on_test;
use crate::commands::crumbs::{self, CrumbsState};
use crate::commands::engine_lifecycle::{
    get_audio_device_status, set_preferred_sample_rate, AudioDeviceStatus,
    ReconfigureSampleRateOutcome, ReconfigureSampleRateResult,
};
use crate::commands::graph::{
    apply_graph_commands, map_graph_batch, register_timeline_sample, render_graph_offline,
    start_engine_if_needed_with,
};
use crate::commands::plugins::native_activation_sample_rate;
use crate::host::native_bridge::CrumbsPluginSlot;
use crate::host::plugin_window::NoWindowHost;
use crate::host::ui_thread::UiThread;
use crate::state::{AppState, PluginInstanceData};

use super::support::{
    engine_owned_runtime, fill_slot_with_capture_engine, insert_engine_owned_plugin,
    retired_runtime_count, slot_holds_an_engine,
};

fn strip_with_knead_batch() -> serde_json::Value {
    json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "T",
            "state": {
                "gain": 1.0,
                "pan": 0.0,
                "muted": false,
                "soloGated": false,
                "vcaMultiplier": 1.0,
            },
            "devices": [{
                "id": "k1",
                "type": "knead",
                "bypassed": false,
                "parameterValues": {},
            }],
            "honorMuted": true,
            "contributesAudio": true,
        }],
    })
}

fn dormant_plugin_record(name: &str) -> PluginInstanceData {
    PluginInstanceData::dormant_fixture(
        ClapWrapper::new_engine_owned_command_fixture(name, Vec::new(), false).into(),
    )
}

fn reconfigure(
    requested_sample_rate: Option<u32>,
    state: &AppState,
    crumbs: &CrumbsState,
) -> ReconfigureSampleRateResult {
    block_on_test(set_preferred_sample_rate(
        requested_sample_rate,
        state,
        crumbs,
        &NoWindowHost,
    ))
}

fn sine_mono_pcm_bytes(sample_rate: u32, hz: f64, amplitude: f32, duration_secs: f64) -> Vec<u8> {
    let frames = (duration_secs * f64::from(sample_rate)).round() as usize;
    let mut pcm = Vec::with_capacity(frames * 4);
    for frame in 0..frames {
        let sample = amplitude
            * (std::f64::consts::TAU * hz * frame as f64 / f64::from(sample_rate)).sin() as f32;
        pcm.extend_from_slice(&sample.to_le_bytes());
    }
    pcm
}

fn measure_positive_zero_crossing_hz(samples: &[f32], sample_rate: f64) -> f64 {
    let mut crossings = Vec::new();
    for index in 1..samples.len() {
        let prev = samples[index - 1];
        let curr = samples[index];
        if prev <= 0.0 && curr > 0.0 {
            let frac = f64::from(-prev / (curr - prev));
            crossings.push((index - 1) as f64 + frac);
        }
    }
    assert!(
        crossings.len() >= 10,
        "expected at least 10 cycles to measure pitch accurately, got {}",
        crossings.len()
    );
    let first = crossings[0];
    let last = crossings[crossings.len() - 1];
    let cycles = (crossings.len() - 1) as f64;
    (cycles * sample_rate) / (last - first)
}

#[test]
fn changing_preferred_sample_rate_updates_preference_retires_engine_and_detaches_crumbs() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let created = block_on_test(crumbs::create_crumbs(
        "crumbs-1".to_string(),
        &crumbs,
        &state,
    ))
    .expect("crumbs creates while engine is running");
    assert!(created.attached);
    assert!(crumbs::instance_is_attached(&crumbs, "crumbs-1"));

    let applied = block_on_test(apply_graph_commands(
        strip_with_knead_batch(),
        &state,
        &crumbs,
    ))
    .expect("setup batch resolves");
    assert_eq!(applied["application"], "applied");
    assert!(state.graph.lock().expect("registry lock").holds_strip("t1"));

    insert_engine_owned_plugin(&state, "b", engine_owned_runtime("Plugin B"));
    insert_engine_owned_plugin(&state, "a", engine_owned_runtime("Plugin A"));

    let result = reconfigure(Some(96_000), &state, &crumbs);

    assert_eq!(
        result,
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Applied,
            requested_sample_rate: Some(96_000),
            retired_instance_ids: vec!["a".to_string(), "b".to_string()],
        }
    );
    assert_eq!(
        *state
            .preferred_sample_rate
            .lock()
            .expect("preference lock"),
        Some(96_000)
    );
    assert!(!slot_holds_an_engine(&state));
    assert!(state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .is_empty());
    assert_eq!(retired_runtime_count(&state), 0);
    assert!(!crumbs::instance_is_attached(&crumbs, "crumbs-1"));
    assert!(!state.graph.lock().expect("registry lock").holds_strip("t1"));
}

#[test]
fn changing_preferred_sample_rate_drains_and_retires_dormant_plugins() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();

    let dormant_a = dormant_plugin_record("Dormant A");
    let observed = Arc::clone(&dormant_a.plugin);
    assert!(observed.processing_gate().wants_processing());

    state
        .plugins
        .lock()
        .expect("plugins lock")
        .insert("dormant-b".to_string(), dormant_plugin_record("Dormant B"));
    state
        .plugins
        .lock()
        .expect("plugins lock")
        .insert("dormant-a".to_string(), dormant_a);

    // Unchanged preference leaves dormant plugins untouched.
    assert_eq!(
        reconfigure(None, &state, &crumbs),
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Unchanged,
            requested_sample_rate: None,
            retired_instance_ids: Vec::new(),
        }
    );
    assert_eq!(state.plugins.lock().expect("plugins lock").len(), 2);

    // Stopped reconfigure drains, withdraws processing intent, retires, and
    // retains while an external Arc clone still exists.
    assert_eq!(
        reconfigure(Some(96_000), &state, &crumbs),
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Applied,
            requested_sample_rate: Some(96_000),
            retired_instance_ids: vec!["dormant-a".to_string(), "dormant-b".to_string()],
        }
    );
    assert!(state.plugins.lock().expect("plugins lock").is_empty());
    assert!(!observed.processing_gate().wants_processing());
    assert!(observed
        .with_control(std::time::Duration::from_millis(50), |_| Ok::<(), String>(()))
        .is_err());
    assert_eq!(retired_runtime_count(&state), 1);

    drop(observed);
    state.sweep_retired_engine_plugins(&NoWindowHost);
    assert_eq!(retired_runtime_count(&state), 0);

    // Running engine with both engine-owned and dormant plugins drains both,
    // except while recording when dormant plugins must remain intact.
    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(&state, "engine-c", engine_owned_runtime("Engine C"));
    state
        .plugins
        .lock()
        .expect("plugins lock")
        .insert("dormant-b".to_string(), dormant_plugin_record("Dormant B"));

    let take = crumbs::insert_active_take_for_test(&crumbs, "sampler-1");
    assert_eq!(
        reconfigure(Some(44_100), &state, &crumbs).outcome,
        ReconfigureSampleRateOutcome::RefusedWhileRecording
    );
    assert_eq!(state.plugins.lock().expect("plugins lock").len(), 1);
    assert_eq!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .len(),
        1
    );
    take.complete.store(true, Ordering::Release);

    assert_eq!(
        reconfigure(Some(44_100), &state, &crumbs),
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Applied,
            requested_sample_rate: Some(44_100),
            retired_instance_ids: vec!["dormant-b".to_string(), "engine-c".to_string()],
        }
    );
    assert!(state.plugins.lock().expect("plugins lock").is_empty());
    assert!(state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .is_empty());
    assert_eq!(retired_runtime_count(&state), 0);
}

#[test]
fn unchanged_stopped_and_zero_sample_rate_reconfigures_behave_predictably() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();

    assert_eq!(
        reconfigure(None, &state, &crumbs),
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Unchanged,
            requested_sample_rate: None,
            retired_instance_ids: Vec::new(),
        }
    );

    assert_eq!(
        reconfigure(Some(44_100), &state, &crumbs),
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Applied,
            requested_sample_rate: Some(44_100),
            retired_instance_ids: Vec::new(),
        }
    );
    assert_eq!(
        *state
            .preferred_sample_rate
            .lock()
            .expect("preference lock"),
        Some(44_100)
    );

    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(&state, "live-plugin", engine_owned_runtime("Live"));

    assert_eq!(
        reconfigure(Some(44_100), &state, &crumbs),
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::Unchanged,
            requested_sample_rate: Some(44_100),
            retired_instance_ids: Vec::new(),
        }
    );
    assert!(slot_holds_an_engine(&state));
    assert_eq!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .len(),
        1
    );

    assert_eq!(
        reconfigure(Some(0), &state, &crumbs),
        ReconfigureSampleRateResult {
            outcome: ReconfigureSampleRateOutcome::InvalidSampleRate,
            requested_sample_rate: Some(0),
            retired_instance_ids: Vec::new(),
        }
    );
    assert_eq!(
        *state
            .preferred_sample_rate
            .lock()
            .expect("preference lock"),
        Some(44_100)
    );
    assert!(slot_holds_an_engine(&state));
}

#[test]
fn sample_rate_reconfigure_is_refused_while_recording() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let take = crumbs::insert_active_take_for_test(&crumbs, "sampler-1");
    assert_eq!(
        reconfigure(Some(96_000), &state, &crumbs).outcome,
        ReconfigureSampleRateOutcome::RefusedWhileRecording
    );
    assert_eq!(
        *state
            .preferred_sample_rate
            .lock()
            .expect("preference lock"),
        None
    );
    assert!(slot_holds_an_engine(&state));
    take.complete.store(true, Ordering::Release);

    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .register_capture_consumer(7)
        .expect("capture consumer registers");

    assert_eq!(
        reconfigure(Some(96_000), &state, &crumbs).outcome,
        ReconfigureSampleRateOutcome::RefusedWhileRecording
    );
    assert_eq!(
        *state
            .preferred_sample_rate
            .lock()
            .expect("preference lock"),
        None
    );
    assert!(slot_holds_an_engine(&state));

    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .unregister_capture_consumer(7)
        .expect("capture consumer unregisters");

    let active_project_take = Arc::new(AtomicBool::new(true));
    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .push_active_project_take_for_test(Arc::clone(&active_project_take));

    assert_eq!(
        reconfigure(Some(96_000), &state, &crumbs).outcome,
        ReconfigureSampleRateOutcome::RefusedWhileRecording
    );
    assert_eq!(
        *state
            .preferred_sample_rate
            .lock()
            .expect("preference lock"),
        None
    );
    assert!(slot_holds_an_engine(&state));

    active_project_take.store(false, Ordering::Release);

    assert_eq!(
        reconfigure(Some(96_000), &state, &crumbs).outcome,
        ReconfigureSampleRateOutcome::Applied
    );
    assert!(!slot_holds_an_engine(&state));
}

#[test]
fn audio_device_status_reports_sample_rates_when_stopped_running_and_mismatched() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();

    reconfigure(Some(192_000), &state, &crumbs);
    assert_eq!(
        get_audio_device_status(&state),
        AudioDeviceStatus {
            running: false,
            requested_sample_rate: Some(192_000),
            granted_sample_rate: None,
            supported_sample_rates: Vec::new(),
            ..AudioDeviceStatus::default()
        }
    );

    let _commands = fill_slot_with_capture_engine(&state);
    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .set_negotiated_sample_rate_for_test(48_000.0, Some(192_000), vec![44_100, 48_000, 96_000]);

    assert_eq!(
        get_audio_device_status(&state),
        AudioDeviceStatus {
            running: true,
            requested_sample_rate: Some(192_000),
            granted_sample_rate: Some(48_000),
            supported_sample_rates: vec![44_100, 48_000, 96_000],
            ..AudioDeviceStatus::default()
        }
    );
}

#[test]
fn bootstrap_and_plugin_activation_honor_preferred_and_running_sample_rates() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    reconfigure(Some(96_000), &state, &crumbs);

    assert_eq!(
        native_activation_sample_rate(&state).expect("activation rate resolves when stopped"),
        96_000.0
    );

    let mut recorded_options: Vec<EngineOpenOptions> = Vec::new();
    let mut kept_commands = Vec::new();
    start_engine_if_needed_with(&state, 0, false, |options| {
        recorded_options.push(options.clone());
        let (mut handle, commands, _retired) =
            daw_engine::engine_handle_for_command_capture(64).map_err(|e| e.to_string())?;
        handle.set_negotiated_sample_rate_for_test(
            44_100.0,
            options.preferred_sample_rate,
            vec![44_100, 48_000],
        );
        kept_commands.push(commands);
        Ok(handle)
    })
    .expect("bootstrap forwards preferred sample rate");

    assert_eq!(recorded_options.len(), 1);
    assert_eq!(recorded_options[0].preferred_sample_rate, Some(96_000));
    assert_eq!(
        native_activation_sample_rate(&state).expect("activation rate resolves when running"),
        44_100.0
    );
}

#[test]
fn engine_restart_reprepares_graph_and_reattaches_crumbs_at_new_sample_rate() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands_48k = fill_slot_with_capture_engine(&state);

    let pcm_48k = sine_mono_pcm_bytes(48_000, 440.0, 0.5, 0.5);
    block_on_test(register_timeline_sample(
        "restart-clip".to_string(),
        48_000.0,
        1,
        pcm_48k,
        &state,
    ))
    .expect("48 kHz sample registers");

    let created = block_on_test(crumbs::create_crumbs(
        "crumbs-1".to_string(),
        &crumbs,
        &state,
    ))
    .expect("crumbs creates at 48 kHz");
    assert!(created.attached);

    let rebuild_batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T",
                "state": {
                    "gain": 1.0,
                    "pan": 0.0,
                    "muted": false,
                    "soloGated": false,
                    "vcaMultiplier": 1.0,
                },
                "devices": [{
                    "id": "k1",
                    "type": "knead",
                    "bypassed": false,
                    "parameterValues": {},
                }],
                "honorMuted": true,
                "contributesAudio": true,
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1",
                    "source": { "sourceId": "restart-clip" },
                    "startTime": 0.25,
                    "sourceOffsetSeconds": 0.0,
                    "durationSeconds": 0.25,
                    "playbackRate": 1.0,
                    "gain": 1.0,
                    "fade": { "microFadeSeconds": 0.0 },
                },
            }
        ],
    });

    let first_apply = block_on_test(apply_graph_commands(
        rebuild_batch.clone(),
        &state,
        &crumbs,
    ))
    .expect("first batch applies");
    assert_eq!(first_apply["application"], "applied");

    let reconfigured = reconfigure(Some(96_000), &state, &crumbs);
    assert_eq!(reconfigured.outcome, ReconfigureSampleRateOutcome::Applied);
    assert!(!slot_holds_an_engine(&state));
    assert!(!crumbs::instance_is_attached(&crumbs, "crumbs-1"));

    let (mut engine_96k, mut commands_96k, _retired_96k) =
        daw_engine::engine_handle_for_command_capture(64).expect("96k capture engine");
    engine_96k.set_negotiated_sample_rate_for_test(
        96_000.0,
        Some(96_000),
        vec![44_100, 48_000, 96_000],
    );
    *state.engine.lock().expect("engine lock") = Some(engine_96k);

    let second_apply = block_on_test(apply_graph_commands(rebuild_batch, &state, &crumbs))
        .expect("rebuilt batch applies at 96 kHz");
    assert_eq!(second_apply["application"], "applied");
    assert!(state.graph.lock().expect("registry lock").holds_strip("t1"));
    assert!(crumbs::instance_is_attached(&crumbs, "crumbs-1"));

    let mut crumbs_rate = None;
    let mut clip_start_frame = None;
    while let Ok(command) = commands_96k.pop() {
        match command {
            GraphCommand::AddHostedPlugin(_, mut plugin, _) => {
                let slot = plugin
                    .as_any_mut()
                    .downcast_mut::<CrumbsPluginSlot>()
                    .expect("hosted plugin is the re-attached Crumbs slot");
                crumbs_rate = Some(slot.engine.sample_rate());
            }
            GraphCommand::AddClip(_, clip) => {
                clip_start_frame = Some(clip.placement().start_frame);
            }
            _ => {}
        }
    }
    assert_eq!(crumbs_rate, Some(96_000.0));
    assert_eq!(clip_start_frame, Some(24_000));
}

#[test]
fn timeline_clip_preserves_pitch_and_musical_position_across_sample_rates() {
    let ui: Arc<dyn UiThread> = Arc::new(NoWindowHost);

    // 44.1 kHz 440 Hz sine rendered at 44.1 kHz, 48 kHz, and 96 kHz.
    let state = AppState::default();
    let pcm_44k = sine_mono_pcm_bytes(44_100, 440.0, 0.5, 0.5);
    block_on_test(register_timeline_sample(
        "sine-44k".to_string(),
        44_100.0,
        1,
        pcm_44k,
        &state,
    ))
    .expect("44.1 kHz sample registers");

    let batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T",
                "state": {
                    "gain": 1.0,
                    "pan": 0.0,
                    "muted": false,
                    "soloGated": false,
                    "vcaMultiplier": 1.0,
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true,
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1",
                    "source": { "sourceId": "sine-44k" },
                    "startTime": 0.25,
                    "sourceOffsetSeconds": 0.0,
                    "durationSeconds": 0.25,
                    "playbackRate": 1.0,
                    "gain": 1.0,
                    "fade": { "microFadeSeconds": 0.0 },
                },
            }
        ],
    });

    for engine_rate in [44_100_u32, 48_000_u32, 96_000_u32] {
        let probe = block_on_test(map_graph_batch(
            json!([]),
            batch.clone(),
            f64::from(engine_rate),
            None,
            &state,
        ))
        .expect("probe maps clip");
        assert_eq!(probe["application"], "applied");

        let total_frames = (0.55 * f64::from(engine_rate)).round() as u32;
        let bytes = block_on_test(render_graph_offline(
            batch.clone(),
            total_frames,
            f64::from(engine_rate),
            None,
            Some(false),
            Arc::clone(&ui),
            &state,
        ))
        .expect("offline render succeeds");

        let left: Vec<f32> = bytes
            .chunks_exact(8)
            .map(|frame| f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]))
            .collect();
        let expected_start = (0.25 * f64::from(engine_rate)).round() as usize;
        let expected_end = expected_start + (0.25 * f64::from(engine_rate)).round() as usize;
        assert!(
            left[..expected_start].iter().all(|s| s.abs() < 1e-6),
            "expected silence before start frame {expected_start} at {engine_rate} Hz"
        );
        let onset_peak = left[expected_start..expected_start + 16]
            .iter()
            .fold(0.0_f32, |acc, s| acc.max(s.abs()));
        assert!(
            onset_peak > 0.05,
            "expected audio immediately at start frame {expected_start} at {engine_rate} Hz"
        );
        let tail_peak = left[expected_end - 16..expected_end]
            .iter()
            .fold(0.0_f32, |acc, s| acc.max(s.abs()));
        assert!(
            tail_peak > 0.05,
            "expected audio up to end frame {expected_end} at {engine_rate} Hz"
        );
        assert!(
            left[expected_end..].iter().all(|s| s.abs() < 1e-6),
            "expected silence after end frame {expected_end} at {engine_rate} Hz"
        );

        let window_start = expected_start + (0.02 * f64::from(engine_rate)) as usize;
        let window_end = expected_start + (0.22 * f64::from(engine_rate)) as usize;
        let measured_hz =
            measure_positive_zero_crossing_hz(&left[window_start..window_end], f64::from(engine_rate));
        assert!(
            (measured_hz - 440.0).abs() <= 2.0,
            "expected 440 Hz ± 2 Hz at {engine_rate} Hz, got {measured_hz:.3} Hz"
        );
    }

    // Reverse: 96 kHz 440 Hz sine rendered on a 44.1 kHz engine.
    let reverse_state = AppState::default();
    let pcm_96k = sine_mono_pcm_bytes(96_000, 440.0, 0.5, 0.5);
    block_on_test(register_timeline_sample(
        "sine-96k".to_string(),
        96_000.0,
        1,
        pcm_96k,
        &reverse_state,
    ))
    .expect("96 kHz sample registers");

    let reverse_batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T",
                "state": {
                    "gain": 1.0,
                    "pan": 0.0,
                    "muted": false,
                    "soloGated": false,
                    "vcaMultiplier": 1.0,
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true,
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1",
                    "source": { "sourceId": "sine-96k" },
                    "startTime": 0.25,
                    "sourceOffsetSeconds": 0.0,
                    "durationSeconds": 0.25,
                    "playbackRate": 1.0,
                    "gain": 1.0,
                    "fade": { "microFadeSeconds": 0.0 },
                },
            }
        ],
    });
    let total_frames = (0.55 * 44_100.0_f64).round() as u32;
    let bytes = block_on_test(render_graph_offline(
        reverse_batch,
        total_frames,
        44_100.0,
        None,
        Some(false),
        Arc::clone(&ui),
        &reverse_state,
    ))
    .expect("reverse offline render succeeds");
    let left: Vec<f32> = bytes
        .chunks_exact(8)
        .map(|frame| f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]))
        .collect();
    let expected_start = (0.25 * 44_100.0_f64).round() as usize;
    let expected_end = expected_start + (0.25 * 44_100.0_f64).round() as usize;
    assert!(left[..expected_start].iter().all(|s| s.abs() < 1e-6));
    let onset_peak = left[expected_start..expected_start + 16]
        .iter()
        .fold(0.0_f32, |acc, s| acc.max(s.abs()));
    assert!(onset_peak > 0.05);
    let tail_peak = left[expected_end - 16..expected_end]
        .iter()
        .fold(0.0_f32, |acc, s| acc.max(s.abs()));
    assert!(tail_peak > 0.05);
    assert!(left[expected_end..].iter().all(|s| s.abs() < 1e-6));

    let window_start = expected_start + (0.02 * 44_100.0) as usize;
    let window_end = expected_start + (0.22 * 44_100.0) as usize;
    let measured_hz = measure_positive_zero_crossing_hz(&left[window_start..window_end], 44_100.0);
    assert!(
        (measured_hz - 440.0).abs() <= 2.0,
        "expected 440 Hz ± 2 Hz for 96k->44.1k, got {measured_hz:.3} Hz"
    );

    // Non-zero sourceOffsetSeconds: 44.1 kHz sample with 0.10 s leading silence
    // followed by 0.20 s of 440 Hz sine (total 0.30 s = 13_230 frames),
    // scheduled at startTime 0.10 s with sourceOffsetSeconds 0.10 s and
    // durationSeconds 0.20 s on a 96 kHz engine.
    let offset_state = AppState::default();
    let leading_silence_frames = (0.10 * 44_100.0_f64).round() as usize;
    let mut offset_pcm = vec![0u8; leading_silence_frames * 4];
    offset_pcm.extend_from_slice(&sine_mono_pcm_bytes(44_100, 440.0, 0.5, 0.20));
    block_on_test(register_timeline_sample(
        "offset-sine-44k".to_string(),
        44_100.0,
        1,
        offset_pcm,
        &offset_state,
    ))
    .expect("offset sample registers");

    let offset_batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T",
                "state": {
                    "gain": 1.0,
                    "pan": 0.0,
                    "muted": false,
                    "soloGated": false,
                    "vcaMultiplier": 1.0,
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true,
            },
            {
                "kind": "schedule-clip",
                "playback": {
                    "trackId": "t1",
                    "source": { "sourceId": "offset-sine-44k" },
                    "startTime": 0.10,
                    "sourceOffsetSeconds": 0.10,
                    "durationSeconds": 0.20,
                    "playbackRate": 1.0,
                    "gain": 1.0,
                    "fade": { "microFadeSeconds": 0.0 },
                },
            }
        ],
    });
    let offset_total_frames = (0.35 * 96_000.0_f64).round() as u32;
    let offset_bytes = block_on_test(render_graph_offline(
        offset_batch,
        offset_total_frames,
        96_000.0,
        None,
        Some(false),
        ui,
        &offset_state,
    ))
    .expect("offset offline render succeeds");
    let offset_left: Vec<f32> = offset_bytes
        .chunks_exact(8)
        .map(|frame| f32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]))
        .collect();
    let offset_start = (0.10 * 96_000.0_f64).round() as usize;
    let offset_end = offset_start + (0.20 * 96_000.0_f64).round() as usize;
    assert!(offset_left[..offset_start].iter().all(|s| s.abs() < 1e-6));
    let offset_onset_peak = offset_left[offset_start..offset_start + 16]
        .iter()
        .fold(0.0_f32, |acc, s| acc.max(s.abs()));
    assert!(
        offset_onset_peak > 0.05,
        "expected immediate audio at offset start frame {offset_start}"
    );
    let offset_tail_peak = offset_left[offset_end - 16..offset_end]
        .iter()
        .fold(0.0_f32, |acc, s| acc.max(s.abs()));
    assert!(offset_tail_peak > 0.05);
    assert!(offset_left[offset_end..].iter().all(|s| s.abs() < 1e-6));

    let offset_measured_hz = measure_positive_zero_crossing_hz(
        &offset_left[offset_start + 1_920..offset_start + 17_280],
        96_000.0,
    );
    assert!(
        (offset_measured_hz - 440.0).abs() <= 2.0,
        "expected 440 Hz ± 2 Hz with non-zero sourceOffsetSeconds, got {offset_measured_hz:.3} Hz"
    );
}
