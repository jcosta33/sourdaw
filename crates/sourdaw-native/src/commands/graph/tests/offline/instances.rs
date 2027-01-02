use crate::commands::graph::device::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::tests::support::{
    batch, hosted_plugin_strip, inserted_effect_ids, map_offline_against, map_unbound_batch,
    state_attaching, strip_state,
};
use crate::commands::levain::LevainBankStore;
use crate::commands::offline_plugins::InFlightRender;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_engine::timeline::{DeviceKind, MAX_TIMELINE_TRACKS};
use serde_json::json;
use std::sync::Arc;

/// The offline law's refusal side: an instance the engine does not hold
/// still refuses a sounding strip, by device and instance name.
#[test]
fn an_offline_render_refuses_an_unattached_instance_by_name() {
    let Err(unattached) = map_offline_against(
        &batch(hosted_plugin_strip(true, false)),
        &AppState::default(),
    ) else {
        panic!("an instance the engine does not hold has nothing to rebuild");
    };
    assert!(
        unattached.contains("'d-plugin'") && unattached.contains("not attached to the engine"),
        "{unattached}"
    );
}

/// An attached hosted instrument is admitted exactly as an effect is: on a
/// sounding strip it binds under the live instance's engine plugin id as a
/// generator, and on a silent strip nothing is bound for it.
#[test]
fn an_offline_render_binds_an_attached_instrument_on_a_sounding_strip_only() {
    let state = state_attaching("inst-1", 1_007, DeviceKind::Generator);

    let Ok((_, bound)) = map_offline_against(&batch(hosted_plugin_strip(true, false)), &state)
    else {
        panic!("an attached instrument on a sounding strip is admitted");
    };
    assert_eq!(bound.len(), 1);
    assert_eq!(bound[0].engine_plugin_id, 1_007);
    assert_eq!(bound[0].chain_kind, DeviceKind::Generator);

    let Ok((_, silent)) = map_offline_against(&batch(hosted_plugin_strip(false, false)), &state)
    else {
        panic!("an instrument on a silent strip is omitted, not refused");
    };
    assert!(silent.is_empty(), "no instance is built for silence");
}

/// The offline law's admission side: an attached effect on a sounding
/// strip is spliced under the live instance's own engine plugin id and
/// reported bound; the same device on a silent strip is omitted, and
/// nothing is bound for it, so no instance is built for silence.
#[test]
fn an_offline_render_binds_an_attached_effect_on_a_sounding_strip_only() {
    let state = state_attaching("inst-1", 1_007, DeviceKind::Effect);

    let Ok((ops, bound)) = map_offline_against(&batch(hosted_plugin_strip(true, false)), &state)
    else {
        panic!("an attached effect on a sounding strip is admitted");
    };
    assert_eq!(inserted_effect_ids(&ops), vec![1_007]);
    assert_eq!(
        bound,
        vec![BoundHostedInstance {
            instance_id: "inst-1".to_string(),
            device_id: "d-plugin".to_string(),
            plugin_name: "Pro-Q Fixture".to_string(),
            engine_plugin_id: 1_007,
            chain_kind: DeviceKind::Effect,
            live_runtime: Arc::downgrade(&state.engine_plugins.lock().unwrap()["inst-1"].runtime),
        }]
    );

    let Ok((ops, bound)) = map_offline_against(&batch(hosted_plugin_strip(false, false)), &state)
    else {
        panic!("a silent strip omits the device");
    };
    assert!(inserted_effect_ids(&ops).is_empty());
    assert!(bound.is_empty(), "no instance is built for a silent strip");
}

#[tokio::test]
async fn native_timeline_residency_fifty_mapped_clips_keep_one_allocation_until_the_real_reader_releases(
) {
    use crate::commands::timeline_sample_lifecycle::{
        register_timeline_material, timeline_sample_lifecycle,
    };
    let state = AppState::default();
    state.timeline_samples.lock().unwrap().set_max_bytes(32);
    let opened = timeline_sample_lifecycle(json!({"action": "open"}), &state)
        .await
        .unwrap();
    let owner = opened["owner"].as_str().unwrap();
    let prepared = timeline_sample_lifecycle(json!({"action": "prepare", "owner": owner,
        "materials": [{"sourceId": "take", "version": "v1", "frames": 4, "channels": 2, "sampleRate": 48000}]}), &state).await.unwrap();
    let lease = prepared["lease"].as_str().unwrap();
    let pcm: Vec<u8> = [0.25f32, -0.25]
        .iter()
        .cycle()
        .take(8)
        .flat_map(|v| v.to_le_bytes())
        .collect();
    register_timeline_material(
        lease.into(),
        "take".into(),
        "v1".into(),
        48000.0,
        2,
        pcm,
        &state,
    )
    .await
    .unwrap();
    let mut commands = vec![
        json!({"kind": "create-track-strip", "trackId": "t1", "name": "Take",
        "state": strip_state(1.0), "devices": [], "honorMuted": true, "contributesAudio": true}),
    ];
    for index in 0..50 {
        commands.push(json!({"kind": "schedule-clip", "playback": {"trackId": "t1",
            "source": {"sourceId": "take", "materialVersion": "v1"}, "startTime": f64::from(index * 4) / 48000.0,
            "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0, "playbackRate": 1,
            "gain": 1, "fade": {"microFadeSeconds": 0}}}));
    }
    let wire = json!({"schemaVersion": 1, "timelineLease": lease, "commands": commands});
    // Exercise the public production render body before holding a real mapped reader.
    let output = render_graph_offline(
        wire.clone(),
        200,
        48000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    )
    .await
    .unwrap();
    let decoded: Vec<_> = output
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect();
    assert!(decoded.iter().all(|value| value.is_finite()));
    assert!(decoded.iter().any(|value| value.abs() > 0.0));
    let batch = parse_batch(wire).unwrap();
    let ops = {
        let samples = state.timeline_samples.lock().unwrap();
        let ops = map_offline_batch(
            &batch,
            &samples,
            &mut LevainBankStore::default(),
            48000.0,
            &mut HostedInstances::default(),
        )
        .unwrap();
        let sample = samples
            .resolve_timeline_sample(Some(lease), "take", Some("v1"))
            .unwrap();
        assert_eq!(Arc::strong_count(&sample.0.left), 51);
        assert_eq!(Arc::strong_count(&sample.0.right), 51);
        assert_eq!(samples.total_bytes(), 32);
        ops
    };
    let waiting = timeline_sample_lifecycle(json!({"action": "retire", "owner": owner}), &state)
        .await
        .unwrap();
    assert_eq!(waiting["complete"], false);
    assert_eq!(waiting["remainingReaders"], 1);
    assert_eq!(state.timeline_samples.lock().unwrap().total_bytes(), 32);
    assert!(render_graph_offline(
        json!({"schemaVersion": 1, "timelineLease": lease, "commands": []}),
        1,
        48000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state
    )
    .await
    .is_err());
    let incoming = timeline_sample_lifecycle(json!({"action": "open"}), &state)
        .await
        .unwrap();
    let request = json!({"action": "prepare", "owner": incoming["owner"],
        "materials": [{"sourceId": "next", "version": "v2", "frames": 4, "channels": 2, "sampleRate": 48000}]});
    assert!(timeline_sample_lifecycle(request.clone(), &state)
        .await
        .unwrap_err()
        .contains("budget"));
    // These are the actual mapped clips, consumed by the existing scheduler.
    let (left, right) = render_offline_ops(
        ops,
        200,
        OfflineRenderHead::EngineFrameZero,
        48000.0,
        None,
        None,
        &InFlightRender::uncancellable(),
    )
    .unwrap();
    assert!(left.iter().chain(&right).all(|value| value.is_finite()));
    let complete = timeline_sample_lifecycle(json!({"action": "retire", "owner": owner}), &state)
        .await
        .unwrap();
    assert_eq!(complete["complete"], true);
    assert_eq!(state.timeline_samples.lock().unwrap().total_bytes(), 0);
    assert!(timeline_sample_lifecycle(request, &state).await.is_ok());
}

#[tokio::test]
async fn native_timeline_residency_eviction_reacquires_and_history_keeps_exact_same_id_versions() {
    use crate::commands::timeline_sample_lifecycle::{
        register_timeline_material, timeline_sample_lifecycle,
    };
    let state = AppState::default();
    state.timeline_samples.lock().unwrap().set_max_bytes(32);
    let opened = timeline_sample_lifecycle(json!({"action": "open"}), &state)
        .await
        .unwrap();
    let owner = opened["owner"].as_str().unwrap();
    let descriptor = |version: &str| {
        json!({"sourceId": "take", "version": version,
        "frames": 4, "channels": 1, "sampleRate": 48000})
    };
    let old = timeline_sample_lifecycle(
        json!({"action": "prepare", "owner": owner, "materials": [descriptor("v1")]}),
        &state,
    )
    .await
    .unwrap();
    let old_lease = old["lease"].as_str().unwrap();
    register_timeline_material(
        old_lease.into(),
        "take".into(),
        "v1".into(),
        48000.0,
        1,
        [0.25f32; 4].iter().flat_map(|v| v.to_le_bytes()).collect(),
        &state,
    )
    .await
    .unwrap();
    let union = timeline_sample_lifecycle(
        json!({"action": "prepare", "owner": owner,
        "materials": [descriptor("v1"), descriptor("v2")]}),
        &state,
    )
    .await
    .unwrap();
    let lease = union["lease"].as_str().unwrap();
    assert_eq!(union["missing"].as_array().unwrap().len(), 1);
    register_timeline_material(
        lease.into(),
        "take".into(),
        "v2".into(),
        48000.0,
        1,
        [0.75f32; 4].iter().flat_map(|v| v.to_le_bytes()).collect(),
        &state,
    )
    .await
    .unwrap();
    let wire = json!({"schemaVersion": 1, "timelineLease": lease, "commands": [
        {"kind": "create-track-strip", "trackId": "t1", "name": "Take", "state": strip_state(1.0),
            "devices": [], "honorMuted": true, "contributesAudio": true},
        {"kind": "schedule-clip", "playback": {"trackId": "t1", "source": {"sourceId": "take", "materialVersion": "v1"},
            "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0, "playbackRate": 1, "gain": 1, "fade": {"microFadeSeconds": 0}}},
        {"kind": "schedule-clip", "playback": {"trackId": "t1", "source": {"sourceId": "take", "materialVersion": "v2"},
            "startTime": 4.0 / 48000.0, "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0, "playbackRate": 1, "gain": 1, "fade": {"microFadeSeconds": 0}}}
    ]});
    let output = render_graph_offline(wire, 8, 48000.0, None, None, Arc::new(NoWindowHost), &state)
        .await
        .unwrap();
    let first = f32::from_le_bytes(output[0..4].try_into().unwrap());
    let second = f32::from_le_bytes(output[32..36].try_into().unwrap());
    assert!(first > 0.0);
    assert!((second - first * 3.0).abs() < 0.00001);
    timeline_sample_lifecycle(json!({"action": "release", "lease": old_lease}), &state)
        .await
        .unwrap();
    timeline_sample_lifecycle(json!({"action": "release", "lease": lease}), &state)
        .await
        .unwrap();
    // Both cached rows can now be evicted to admit a complete new working set.
    let replacement = timeline_sample_lifecycle(json!({"action": "prepare", "owner": owner,
        "materials": [{"sourceId": "other", "version": "other", "frames": 8, "channels": 1, "sampleRate": 48000}]}), &state).await.unwrap();
    timeline_sample_lifecycle(
        json!({"action": "release", "lease": replacement["lease"]}),
        &state,
    )
    .await
    .unwrap();
    let reacquired = timeline_sample_lifecycle(
        json!({"action": "prepare", "owner": owner,
        "materials": [descriptor("v1")]}),
        &state,
    )
    .await
    .unwrap();
    assert_eq!(reacquired["missing"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn native_timeline_residency_retirement_reclaims_no_engine_strip_capacity_without_booting_audio(
) {
    use crate::commands::timeline_sample_lifecycle::timeline_sample_lifecycle;
    let state = AppState::default();
    let opened = timeline_sample_lifecycle(json!({"action": "open"}), &state)
        .await
        .unwrap();
    let owner = opened["owner"].as_str().unwrap();
    let prepared = timeline_sample_lifecycle(
        json!({"action": "prepare", "owner": owner, "materials": []}),
        &state,
    )
    .await
    .unwrap();
    let commands: Vec<_> = (0..MAX_TIMELINE_TRACKS).map(|index| json!({
        "kind": "create-track-strip", "trackId": format!("t{index}"), "name": "Track",
        "state": strip_state(1.0), "devices": [], "honorMuted": true, "contributesAudio": false
    })).collect();
    let batch = parse_batch(
        json!({"schemaVersion": 1, "timelineLease": prepared["lease"], "commands": commands}),
    )
    .unwrap();
    {
        let mut registry = state.graph.lock().unwrap();
        let samples = state.timeline_samples.lock().unwrap();
        let mapped = map_unbound_batch(&batch, &mut registry, &samples, 48000.0).unwrap();
        assert_eq!(registry.track_count(), MAX_TIMELINE_TRACKS);
        drop(mapped);
    }
    let retired = timeline_sample_lifecycle(json!({"action": "retire", "owner": owner}), &state)
        .await
        .unwrap();
    assert_eq!(retired["complete"], true);
    assert!(state.engine.lock().unwrap().is_none());
    assert_eq!(state.graph.lock().unwrap().track_count(), 0);
    let successor = timeline_sample_lifecycle(json!({"action": "open"}), &state)
        .await
        .unwrap();
    let lease = timeline_sample_lifecycle(
        json!({"action": "prepare", "owner": successor["owner"], "materials": []}),
        &state,
    )
    .await
    .unwrap();
    let mut again = batch;
    again.timeline_lease = Some(lease["lease"].as_str().unwrap().into());
    let mut registry = state.graph.lock().unwrap();
    let samples = state.timeline_samples.lock().unwrap();
    assert!(map_unbound_batch(&again, &mut registry, &samples, 48000.0).is_ok());
    assert_eq!(registry.track_count(), MAX_TIMELINE_TRACKS);
}
