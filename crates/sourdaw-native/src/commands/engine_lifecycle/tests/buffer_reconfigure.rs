use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use daw_engine::BufferSizeRange;
use serde_json::{json, Value};

use crate::block_on_test;
use crate::commands::crumbs::{self, CrumbsState};
use crate::commands::engine_lifecycle::{
    get_audio_buffer_status, set_preferred_buffer_frames, AudioBufferStatus,
    ReconfigureBufferOutcome, ReconfigureBufferResult,
};
use crate::commands::graph::apply_graph_commands;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;

use super::support::{
    engine_owned_runtime, fill_slot_with_capture_engine, insert_engine_owned_plugin,
    retired_runtime_count, slot_holds_an_engine,
};

fn one_strip_batch() -> Value {
    json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "T",
            "state": {
                "gain": 1.0,
                "pan": 0,
                "muted": false,
                "soloGated": false,
                "vcaMultiplier": 1,
            },
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true,
        }],
    })
}

fn reconfigure(
    requested_buffer_frames: Option<usize>,
    state: &AppState,
    crumbs: &CrumbsState,
) -> ReconfigureBufferResult {
    block_on_test(set_preferred_buffer_frames(
        requested_buffer_frames,
        state,
        crumbs,
        &NoWindowHost,
    ))
}

#[test]
fn changing_preferred_buffer_frames_updates_preference_and_retires_rendering_engine() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let applied = block_on_test(apply_graph_commands(one_strip_batch(), &state, &crumbs))
        .expect("setup batch resolves");
    assert_eq!(applied["application"], "applied");

    insert_engine_owned_plugin(&state, "b", engine_owned_runtime("Plugin B"));
    insert_engine_owned_plugin(&state, "a", engine_owned_runtime("Plugin A"));

    let result = reconfigure(Some(256), &state, &crumbs);

    assert_eq!(
        result,
        ReconfigureBufferResult {
            outcome: ReconfigureBufferOutcome::Applied,
            requested_buffer_frames: Some(256),
            retired_instance_ids: vec!["a".to_string(), "b".to_string()],
        }
    );
    assert_eq!(
        *state
            .preferred_buffer_frames
            .lock()
            .expect("preference lock"),
        Some(256)
    );
    assert!(!slot_holds_an_engine(&state));
    assert!(state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .is_empty());
    assert_eq!(retired_runtime_count(&state), 0);
    assert!(!state.graph.lock().expect("registry lock").holds_strip("t1"));
}

#[test]
fn unchanged_or_stopped_buffer_reconfigure_behaves_predictably() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();

    let initial_unchanged = reconfigure(None, &state, &crumbs);
    assert_eq!(
        initial_unchanged.outcome,
        ReconfigureBufferOutcome::Unchanged
    );

    let stopped_applied = reconfigure(Some(512), &state, &crumbs);
    assert_eq!(
        stopped_applied,
        ReconfigureBufferResult {
            outcome: ReconfigureBufferOutcome::Applied,
            requested_buffer_frames: Some(512),
            retired_instance_ids: Vec::new(),
        }
    );
    assert_eq!(
        *state
            .preferred_buffer_frames
            .lock()
            .expect("preference lock"),
        Some(512)
    );

    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(&state, "live-plugin", engine_owned_runtime("Live"));

    let running_unchanged = reconfigure(Some(512), &state, &crumbs);
    assert_eq!(
        running_unchanged,
        ReconfigureBufferResult {
            outcome: ReconfigureBufferOutcome::Unchanged,
            requested_buffer_frames: Some(512),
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
}

#[test]
fn zero_buffer_frames_is_rejected_without_touching_preference_or_engine() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    *state
        .preferred_buffer_frames
        .lock()
        .expect("preference lock") = Some(256);
    let _commands = fill_slot_with_capture_engine(&state);

    let result = reconfigure(Some(0), &state, &crumbs);

    assert_eq!(
        result,
        ReconfigureBufferResult {
            outcome: ReconfigureBufferOutcome::InvalidBufferSize,
            requested_buffer_frames: Some(0),
            retired_instance_ids: Vec::new(),
        }
    );
    assert_eq!(
        *state
            .preferred_buffer_frames
            .lock()
            .expect("preference lock"),
        Some(256)
    );
    assert!(slot_holds_an_engine(&state));
}

#[test]
fn buffer_reconfigure_is_refused_while_crumbs_or_engine_is_recording() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let take = crumbs::insert_active_take_for_test(&crumbs, "sampler-1");
    let refused_crumbs = reconfigure(Some(128), &state, &crumbs);
    assert_eq!(
        refused_crumbs.outcome,
        ReconfigureBufferOutcome::RefusedWhileRecording
    );
    assert_eq!(
        *state
            .preferred_buffer_frames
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

    let refused_engine = reconfigure(Some(128), &state, &crumbs);
    assert_eq!(
        refused_engine.outcome,
        ReconfigureBufferOutcome::RefusedWhileRecording
    );
    assert_eq!(
        *state
            .preferred_buffer_frames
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

    let applied = reconfigure(Some(128), &state, &crumbs);
    assert_eq!(applied.outcome, ReconfigureBufferOutcome::Applied);
    assert!(!slot_holds_an_engine(&state));
}

#[test]
fn buffer_reconfigure_stays_refused_while_first_project_take_is_active_even_if_second_fails() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let _commands = fill_slot_with_capture_engine(&state);

    let first_take = Arc::new(AtomicBool::new(true));
    let second_take_busy = Arc::new(AtomicBool::new(false));
    {
        let mut guard = state.engine.lock().expect("engine lock");
        let engine = guard.as_mut().expect("capture engine");
        engine.push_active_project_take_for_test(Arc::clone(&first_take));
        engine.push_active_project_take_for_test(Arc::clone(&second_take_busy));
    }

    let refused = reconfigure(Some(128), &state, &crumbs);
    assert_eq!(
        refused.outcome,
        ReconfigureBufferOutcome::RefusedWhileRecording
    );
    assert_eq!(
        *state
            .preferred_buffer_frames
            .lock()
            .expect("preference lock"),
        None
    );
    assert!(slot_holds_an_engine(&state));

    first_take.store(false, Ordering::Release);

    let applied = reconfigure(Some(128), &state, &crumbs);
    assert_eq!(applied.outcome, ReconfigureBufferOutcome::Applied);
    assert!(!slot_holds_an_engine(&state));
}

#[test]
fn audio_buffer_status_reports_stopped_and_running_negotiated_values() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();

    reconfigure(Some(256), &state, &crumbs);
    assert_eq!(
        get_audio_buffer_status(&state),
        AudioBufferStatus {
            running: false,
            requested_buffer_frames: Some(256),
            granted_buffer_frames: None,
            supported_min_buffer_frames: None,
            supported_max_buffer_frames: None,
            supported_step_buffer_frames: None,
            sample_rate: 0.0,
        }
    );

    let _commands = fill_slot_with_capture_engine(&state);
    state
        .engine
        .lock()
        .expect("engine lock")
        .as_mut()
        .expect("capture engine")
        .set_negotiated_buffer_for_test(Some(512), Some(1024), BufferSizeRange::new(128, 2048, 64));

    assert_eq!(
        get_audio_buffer_status(&state),
        AudioBufferStatus {
            running: true,
            requested_buffer_frames: Some(512),
            granted_buffer_frames: Some(1024),
            supported_min_buffer_frames: Some(128),
            supported_max_buffer_frames: Some(2048),
            supported_step_buffer_frames: Some(64),
            sample_rate: 48_000.0,
        }
    );
}
