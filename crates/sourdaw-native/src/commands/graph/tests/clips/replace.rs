use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::live::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, sample_pool, strip_state, track_strip,
};
use crate::state::AppState;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{ClipFadeInterval, ClipPassScope};
use serde_json::json;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;

fn clip_on(track_id: &str) -> Value {
    json!({ "kind": "schedule-clip", "playback": {
        "trackId": track_id, "source": { "sourceId": "source-a" },
        "startTime": 0, "sourceOffsetSeconds": 0, "durationSeconds": 1,
        "playbackRate": 1, "gain": 1, "fade": { "microFadeSeconds": 0 } } })
}

fn added_clip_ids(ops: &[GraphCommand]) -> Vec<usize> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::AddClip(_, clip) => Some(clip.clip_id()),
            _ => None,
        })
        .collect()
}

fn removed_clip_ids(ops: &[GraphCommand]) -> Vec<(usize, usize)> {
    ops.iter()
        .filter_map(|op| match op {
            GraphCommand::RemoveClip(track, clip) => Some((*track, *clip)),
            _ => None,
        })
        .collect()
}

/// A strip's programme can be re-placed under a running play: the clear
/// removes exactly the clips earlier batches scheduled on that strip, and
/// no other strip's, and the clips scheduled after it in the same batch
/// are the strip's only clips from then on.
#[test]
fn clear_clips_removes_the_clips_earlier_batches_scheduled_on_its_strip() {
    let strip = |id: &str| {
        json!({ "kind": "create-track-strip", "trackId": id, "name": id, "state": strip_state(1.0),
                "devices": [], "honorMuted": true, "contributesAudio": true })
    };
    let mut registry = GraphRegistry::default();
    let first = map_unbound_batch(
        &batch(json!([
            strip("t1"),
            strip("t2"),
            clip_on("t1"),
            clip_on("t1"),
            clip_on("t2")
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("the first programme must map");
    let first_ids = added_clip_ids(&first.ops);
    let t1 = registry.strip("t1").unwrap().native_id();

    let resent = map_unbound_batch(
        &batch(json!([{ "kind": "clear-clips", "trackId": "t1" }, clip_on("t1")])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a clear and a re-send must map");

    assert_eq!(
        removed_clip_ids(&resent.ops),
        vec![(t1, first_ids[0]), (t1, first_ids[1])]
    );
    let replacement = added_clip_ids(&resent.ops);
    assert_eq!(
        registry
            .strip("t1")
            .unwrap()
            .clips()
            .iter()
            .map(|clip| clip.id())
            .collect::<Vec<_>>(),
        replacement
    );
    assert_eq!(
        registry
            .strip("t2")
            .unwrap()
            .clips()
            .iter()
            .map(|clip| clip.id())
            .collect::<Vec<_>>(),
        vec![first_ids[2]]
    );

    let refusal = map_unbound_batch(
        &batch(json!([{ "kind": "clear-clips", "trackId": "missing" }])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("clearing an unknown strip must refuse");
    assert!(refusal.contains("unknown strip 'missing'"));
}

#[tokio::test]
async fn leased_fractional_live_clip_replacement_elides_only_unchanged_programme() {
    use crate::commands::timeline_sample_lifecycle::{
        register_timeline_material, timeline_sample_lifecycle,
    };

    let state = AppState::default();
    let (engine, mut rx, _retired) = daw_engine::engine_handle_for_command_capture(128).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    let opened = timeline_sample_lifecycle(json!({"action": "open"}), &state)
        .await
        .unwrap();
    let owner = opened["owner"].as_str().unwrap();
    let request = json!({"action": "prepare", "owner": owner,
        "materials": [{"sourceId": "take", "version": "v1", "frames": 4,
            "channels": 1, "sampleRate": 48000}]});
    let prepared = timeline_sample_lifecycle(request.clone(), &state)
        .await
        .unwrap();
    let lease = prepared["lease"].as_str().unwrap();
    register_timeline_material(
        lease.into(),
        "take".into(),
        "v1".into(),
        48000.0,
        1,
        [1.0f32; 4]
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect(),
        &state,
    )
    .await
    .unwrap();
    let reused = timeline_sample_lifecycle(request, &state).await.unwrap();
    let second_lease = reused["lease"].as_str().unwrap();
    assert_ne!(lease, second_lease);
    assert!(reused["missing"].as_array().unwrap().is_empty());
    {
        let samples = state.timeline_samples.lock().unwrap();
        assert_eq!(
            samples.timeline_lease_owner(lease).unwrap(),
            samples.timeline_lease_owner(second_lease).unwrap()
        );
    }

    let mut clip = json!({"kind": "schedule-clip", "playback": {"trackId": "t1",
        "source": {"sourceId": "take", "materialVersion": "v1"}, "startTime": 32.0 / 48000.0,
        "sourceOffsetSeconds": 0, "durationSeconds": 4.0 / 48000.0,
        "playbackRate": 1, "gain": 1, "fade": {"fractionalIntervals": {
            "legacy": {"microFadeSeconds": 0},
            "fadeIn": {"startTime": 32.5 / 48000.0, "endTime": 34.5 / 48000.0,
                "startGain": 0, "endGain": 1}}}}});
    let crumbs = CrumbsState::default();
    let first = apply_graph_commands(
        json!({"schemaVersion": 1, "timelineLease": lease,
        "commands": [track_strip("t1"), clip.clone()]}),
        &state,
        &crumbs,
    )
    .await
    .unwrap();
    assert_eq!(first["application"], "applied");
    assert!(first["admittedBatch"].as_u64().is_some());
    let mut adds = 0;
    while let Ok(op) = rx.pop() {
        if let GraphCommand::AddClip(_, emitted) = op {
            assert_eq!(emitted.placement().start_frame, 32);
            adds += 1;
        }
    }
    assert_eq!(adds, 1);
    let (original, allocator, revision) = {
        let registry = state.graph.lock().unwrap();
        (
            registry.strip("t1").unwrap().clips()[0].clone(),
            registry.allocator_state().0,
            registry.runtime_revision,
        )
    };
    assert_eq!(
        original.fade_in_interval(),
        ClipFadeInterval::new(0.5, 2.5, 0.0, 1.0)
    );
    let material = original.material().unwrap().clone();

    let replacement = json!([{"kind": "clear-clips", "trackId": "t1"}, clip.clone()]);
    let second = apply_graph_commands(
        json!({"schemaVersion": 1, "timelineLease": second_lease,
        "commands": replacement}),
        &state,
        &crumbs,
    )
    .await
    .unwrap();
    assert_eq!(second["application"], "applied");
    assert_eq!(
        second["admittedBatch"].as_u64(),
        first["admittedBatch"].as_u64().map(|n| n + 1)
    );
    assert!(matches!(
        rx.pop(),
        Ok(GraphCommand::BeginBatch { commands: 0 })
    ));
    assert!(rx.pop().is_err());
    {
        let registry = state.graph.lock().unwrap();
        let current = &registry.strip("t1").unwrap().clips()[0];
        assert_eq!(registry.runtime_revision, revision + 1);
        assert_eq!(registry.allocator_state().0, allocator);
        assert_eq!(current.id(), original.id());
        assert_eq!(current.placement(), original.placement());
        assert_eq!(current.fade_in_interval(), original.fade_in_interval());
        assert!(Arc::ptr_eq(current.material().unwrap(), &material));
    }

    clip["playback"]["fade"]["fractionalIntervals"]["fadeIn"]["endTime"] = json!(34.25 / 48000.0);
    let changed = apply_graph_commands(
        json!({"schemaVersion": 1, "timelineLease": second_lease,
        "commands": [{"kind": "clear-clips", "trackId": "t1"}, clip]}),
        &state,
        &crumbs,
    )
    .await
    .unwrap();
    assert_eq!(changed["application"], "applied");
    assert_eq!(
        changed["admittedBatch"].as_u64(),
        second["admittedBatch"].as_u64().map(|n| n + 1)
    );
    assert!(matches!(
        rx.pop(),
        Ok(GraphCommand::BeginBatch { commands: 2 })
    ));
    assert!(matches!(rx.pop(), Ok(GraphCommand::RemoveClip(_, id)) if id == original.id()));
    let emitted_id = match rx.pop().unwrap() {
        GraphCommand::AddClip(_, emitted) => {
            assert_eq!(emitted.placement(), original.placement());
            emitted.clip_id()
        }
        _ => panic!("changed fractional interval must add a clip"),
    };
    assert!(rx.pop().is_err());
    {
        let registry = state.graph.lock().unwrap();
        let current = &registry.strip("t1").unwrap().clips()[0];
        assert_eq!(registry.runtime_revision, revision + 2);
        assert_ne!(registry.allocator_state().0, allocator);
        assert_ne!(current.id(), original.id());
        assert_eq!(current.id(), emitted_id);
        assert_eq!(
            current.fade_in_interval(),
            ClipFadeInterval::new(0.5, 2.25, 0.0, 1.0)
        );
        assert!(Arc::ptr_eq(current.material().unwrap(), &material));
    }
}

#[tokio::test]
async fn unchanged_dense_live_clip_replacement_sends_only_a_fence() {
    use crate::commands::timeline_sample_lifecycle::{
        register_timeline_material, timeline_sample_lifecycle,
    };
    let state = AppState::default();
    let (engine, mut rx, _retired) = daw_engine::engine_handle_for_command_capture(16384).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    let opened = timeline_sample_lifecycle(json!({"action":"open"}), &state)
        .await
        .unwrap();
    let prepared = timeline_sample_lifecycle(json!({"action":"prepare", "owner":opened["owner"],
        "materials":[{"sourceId":"take", "version":"v1", "frames":4, "channels":1, "sampleRate":48000}]}), &state).await.unwrap();
    let lease = prepared["lease"].as_str().unwrap();
    register_timeline_material(
        lease.into(),
        "take".into(),
        "v1".into(),
        48000.0,
        1,
        vec![0; 16],
        &state,
    )
    .await
    .unwrap();
    let mut initial = Vec::new();
    let mut replacement = Vec::new();
    for track in 0..48 {
        let id = format!("t{track}");
        initial.push(track_strip(&id));
        replacement.push(json!({"kind":"clear-clips", "trackId":id}));
        for index in 0..64 {
            let clip = json!({"kind":"schedule-clip", "playback":{"trackId":id,
                "source":{"sourceId":"take", "materialVersion":"v1"}, "startTime": index as f64 * 4.0 / 48000.0,
                "sourceOffsetSeconds":0, "durationSeconds":4.0 / 48000.0, "playbackRate":1,
                "gain":1, "fade":{"microFadeSeconds":0}}});
            initial.push(clip.clone());
            replacement.push(clip);
        }
    }
    let second_lease = timeline_sample_lifecycle(json!({"action":"prepare", "owner":opened["owner"],
        "materials":[{"sourceId":"take", "version":"v1", "frames":4, "channels":1, "sampleRate":48000}]}), &state).await.unwrap();
    let second_lease = second_lease["lease"].as_str().unwrap();
    let crumbs = CrumbsState::default();
    let first = apply_graph_commands(
        json!({"schemaVersion":1, "timelineLease":lease, "commands":initial}),
        &state,
        &crumbs,
    )
    .await
    .unwrap();
    assert_eq!(first["application"], "applied");
    let mut adds = 0;
    while let Ok(op) = rx.pop() {
        if matches!(op, GraphCommand::AddClip(..)) {
            adds += 1;
        }
    }
    assert_eq!(adds, 3072);
    let (ids, allocator, revision) = {
        let registry = state.graph.lock().unwrap();
        (
            registry
                .strip_ids()
                .map(|id| {
                    let strip = registry
                        .strip(id)
                        .expect("every listed strip is registered");
                    (
                        id.to_owned(),
                        strip
                            .clips()
                            .iter()
                            .map(|clip| clip.id())
                            .collect::<Vec<_>>(),
                    )
                })
                .collect::<HashMap<_, _>>(),
            registry.allocator_state().0,
            registry.runtime_revision,
        )
    };
    let second = apply_graph_commands(
        json!({"schemaVersion":1, "timelineLease":second_lease, "commands":replacement.clone()}),
        &state,
        &crumbs,
    )
    .await
    .unwrap();
    assert_eq!(second["application"], "applied");
    assert_eq!(
        second["admittedBatch"].as_u64(),
        first["admittedBatch"].as_u64().map(|n| n + 1)
    );
    let mut fences = 0;
    let mut body = 0;
    while let Ok(op) = rx.pop() {
        if let GraphCommand::BeginBatch { commands } = op {
            fences += 1;
            assert_eq!(commands, 0);
        } else {
            body += 1;
        }
    }
    assert_eq!(fences, 1);
    {
        let registry = state.graph.lock().unwrap();
        assert_eq!(registry.runtime_revision, revision + 1);
        assert_eq!(registry.allocator_state().0, allocator);
        assert!(registry.strip_ids().all(|id| {
            let strip = registry
                .strip(id)
                .expect("every listed strip is registered");
            ids[id]
                == strip
                    .clips()
                    .iter()
                    .map(|clip| clip.id())
                    .collect::<Vec<_>>()
        }));
        assert_eq!(
            body, 0,
            "unchanged 48 by 64 clip restatement must not replace the callback programme"
        );
    }
    let mut windowed = replacement.clone();
    windowed[1]["playback"]["durationSeconds"] = json!(5.0 / 48000.0);
    windowed[1]["playback"]["window"] =
        json!({"fromFrame": 1, "toFrame": 5, "atFrame": 0, "sampleRate": 48000});
    let mut scoped = replacement.clone();
    scoped[1]["playback"]["passScope"] = json!("after-wrap");
    let mut reordered = replacement.clone();
    reordered.swap(1, 2);
    let newer = timeline_sample_lifecycle(json!({"action":"prepare", "owner":opened["owner"],
        "materials":[{"sourceId":"take", "version":"v2", "frames":4, "channels":1, "sampleRate":48000}]}), &state).await.unwrap();
    let newer_lease = newer["lease"].as_str().unwrap();
    register_timeline_material(
        newer_lease.into(),
        "take".into(),
        "v2".into(),
        48000.0,
        1,
        [0.5f32; 4]
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect(),
        &state,
    )
    .await
    .unwrap();
    let mut changed_material = replacement.clone();
    for command in &mut changed_material {
        if command["kind"] == "schedule-clip" {
            command["playback"]["source"]["materialVersion"] = json!("v2");
        }
    }
    for (case, (lease, commands)) in [
        (second_lease, windowed),
        (second_lease, scoped),
        (second_lease, reordered),
        (newer_lease, changed_material),
    ]
    .into_iter()
    .enumerate()
    {
        let result = apply_graph_commands(
            json!({"schemaVersion":1, "timelineLease":lease, "commands":commands}),
            &state,
            &crumbs,
        )
        .await
        .unwrap();
        assert_eq!(result["application"], "applied");
        let mut additions = 0;
        while let Ok(op) = rx.pop() {
            if let GraphCommand::AddClip(_, clip) = op {
                if case == 0 && additions == 0 {
                    assert_eq!(clip.window().parent_offset, 1);
                    assert_eq!(clip.placement().length_frames, 4);
                    assert_eq!(clip.pass_scope(), ClipPassScope::EveryPass);
                }
                if case == 1 && additions == 0 {
                    assert_eq!(clip.pass_scope(), ClipPassScope::AfterWrap);
                }
                additions += 1;
            }
        }
        assert_eq!(
            additions, 3072,
            "a changed programme must take the full path"
        );
        let restored = apply_graph_commands(json!({"schemaVersion":1, "timelineLease":second_lease, "commands":replacement.clone()}), &state, &crumbs).await.unwrap();
        assert_eq!(restored["application"], "applied");
        while rx.pop().is_ok() {}
    }
    let mut noncanonical = replacement.clone();
    noncanonical.insert(0, json!({"kind":"clear-clips", "trackId":"t0"}));
    let admitted = apply_graph_commands(
        json!({"schemaVersion":1, "timelineLease":second_lease, "commands":noncanonical}),
        &state,
        &crumbs,
    )
    .await
    .unwrap();
    assert_eq!(admitted["application"], "applied");
    assert!(
        matches!(rx.pop(), Ok(GraphCommand::BeginBatch { commands: 6144 })),
        "a repeated strip clear must follow the full path"
    );
    while rx.pop().is_ok() {}
    let refused = apply_graph_commands(
        json!({"schemaVersion":1, "timelineLease":"closed", "commands":replacement}),
        &state,
        &crumbs,
    )
    .await
    .unwrap();
    assert_eq!(refused["acceptance"], "rejected");
    assert!(refused["reason"]
        .as_str()
        .unwrap()
        .contains("lease is closed"));
    assert!(
        rx.pop().is_err(),
        "a refused lease must not publish a fence"
    );
}
