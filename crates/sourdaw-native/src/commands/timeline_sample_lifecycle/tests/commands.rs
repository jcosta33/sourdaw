use super::super::commands::{register_timeline_material, timeline_sample_lifecycle};
use crate::state::AppState;
use serde_json::{json, Value};

fn descriptor(id: &str, version: &str) -> Value {
    json!({"sourceId": id, "version": version, "frames": 4, "channels": 1, "sampleRate": 48000})
}

async fn open(state: &AppState) -> String {
    timeline_sample_lifecycle(json!({"action": "open"}), state)
        .await
        .unwrap()["owner"]
        .as_str()
        .unwrap()
        .to_string()
}

async fn prepare(state: &AppState, owner: &str, materials: Value) -> Result<Value, String> {
    timeline_sample_lifecycle(
        json!({"action": "prepare", "owner": owner, "materials": materials}),
        state,
    )
    .await
}

#[tokio::test]
async fn timeline_sample_lifecycle_pending_reservations_refuse_whole_over_budget_batches() {
    let state = AppState::default();
    state.timeline_samples.lock().unwrap().set_max_bytes(32);
    let owner = open(&state).await;
    let first = prepare(&state, &owner, json!([descriptor("a", "1")]))
        .await
        .unwrap();
    let refused = prepare(
        &state,
        &owner,
        json!([descriptor("b", "1"), descriptor("c", "1")]),
    )
    .await;
    assert!(refused.unwrap_err().contains("budget"));
    let lease = first["lease"].as_str().unwrap();
    register_timeline_material(
        lease.into(),
        "a".into(),
        "1".into(),
        48000.0,
        1,
        vec![0; 16],
        &state,
    )
    .await
    .unwrap();
    let pool = state.timeline_samples.lock().unwrap();
    assert_eq!(pool.total_bytes(), 16);
    assert!(pool
        .resolve_timeline_sample(Some(lease), "a", Some("1"))
        .is_ok());
}

#[tokio::test]
async fn timeline_sample_lifecycle_retired_upload_cannot_replace_a_same_id_successor() {
    let state = AppState::default();
    let outgoing = open(&state).await;
    let old = prepare(&state, &outgoing, json!([descriptor("take", "v1")]))
        .await
        .unwrap();
    let receipt = timeline_sample_lifecycle(json!({"action": "retire", "owner": outgoing}), &state)
        .await
        .unwrap();
    assert_eq!(receipt["complete"], true);
    let incoming = open(&state).await;
    let new = prepare(&state, &incoming, json!([descriptor("take", "v2")]))
        .await
        .unwrap();
    let lease = new["lease"].as_str().unwrap();
    let pcm: Vec<u8> = [0.5f32; 4].iter().flat_map(|v| v.to_le_bytes()).collect();
    register_timeline_material(
        lease.into(),
        "take".into(),
        "v2".into(),
        48000.0,
        1,
        pcm,
        &state,
    )
    .await
    .unwrap();
    let late = register_timeline_material(
        old["lease"].as_str().unwrap().into(),
        "take".into(),
        "v1".into(),
        48000.0,
        1,
        vec![0; 16],
        &state,
    )
    .await;
    assert!(late.unwrap_err().contains("closed"));
    let pool = state.timeline_samples.lock().unwrap();
    assert_eq!(
        &*pool
            .resolve_timeline_sample(Some(lease), "take", Some("v2"))
            .unwrap()
            .0
            .left,
        &[0.5; 4]
    );
}

#[tokio::test]
async fn timeline_sample_lifecycle_legacy_registration_cannot_bypass_an_opened_fence() {
    let state = AppState::default();
    let _owner = open(&state).await;
    let refused = crate::commands::graph::register_timeline_sample(
        "take".into(),
        48000.0,
        1,
        vec![0; 16],
        &state,
    )
    .await;
    assert!(refused.unwrap_err().contains("lease"));
    assert!(state.timeline_samples.lock().unwrap().is_empty());
}
