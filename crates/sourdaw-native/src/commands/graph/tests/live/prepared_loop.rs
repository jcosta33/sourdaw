use crate::block_on_test;
use crate::commands::crumbs::{self, CrumbsState};
use crate::commands::engine_transport::{set_transport_maps, TransportMapsPayload};
use crate::commands::graph::live::*;
use crate::commands::graph::tests::support::{drain_counting_fences, strip_state, track_strip};
use crate::commands::timeline_sample_lifecycle::{
    register_timeline_material, timeline_sample_lifecycle,
};
use crate::state::AppState;
use daw_engine::scheduler::TransportPositionSnapshot;
use daw_engine::timeline::MAX_TRACK_CLIPS;
use daw_engine::transport_map::{AuthoredLoopBounds, LoopRegion};
use serde_json::json;

#[test]
fn prepared_loop_bridge_applies_one_fence_and_preserves_no_push_refusals() {
    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    let state = AppState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let opened =
        block_on_test(timeline_sample_lifecycle(json!({"action":"open"}), &state)).unwrap();
    let prepared = block_on_test(timeline_sample_lifecycle(
        json!({"action":"prepare", "owner": opened["owner"],
        "materials": [
            {"sourceId":"old", "version":"v1", "frames":256, "channels":1, "sampleRate":48000},
            {"sourceId":"new", "version":"v1", "frames":256, "channels":1, "sampleRate":48000}
        ]}),
        &state,
    ))
    .unwrap();
    let lease = prepared["lease"].as_str().unwrap();
    for (source, value) in [("old", 0.25f32), ("new", 0.75f32)] {
        let pcm = vec![value; 256]
            .iter()
            .flat_map(|sample| sample.to_le_bytes())
            .collect();
        block_on_test(register_timeline_material(
            lease.into(),
            source.into(),
            "v1".into(),
            48_000.0,
            1,
            pcm,
            &state,
        ))
        .unwrap();
    }
    let clip = |source: &str, frame: u64| {
        json!({"kind":"schedule-clip", "playback": {
            "trackId":"t1", "source":{"sourceId":source,"materialVersion":"v1"},
            "startTime":frame as f64 / 48_000.0, "sourceOffsetSeconds":0,
            "durationSeconds":256.0 / 48_000.0, "playbackRate":1, "gain":1,
            "fade":{"microFadeSeconds":0}
        }})
    };
    let initial = block_on_test(apply_graph_commands(
        json!({"schemaVersion":1,"timelineLease":lease,"commands":[
            track_strip("t1"),
            {"kind":"create-track-strip", "trackId":"t2", "name":"empty",
                "state":strip_state(1.0), "devices":[], "honorMuted":true, "contributesAudio":false},
            clip("old", 179_744),
            {"kind":"set-transport","playing":true,"positionSeconds":179_744.0/48_000.0}
        ]}),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(initial["application"], "applied", "{initial}");
    assert!(driver
        .render_pcm(128)
        .unwrap()
        .iter()
        .all(|sample| (*sample - 0.25).abs() < 0.0001));
    let old_loop = json!({"enabled":true,"startSeconds":0,"endSeconds":4,"authoredBounds":{"startBeat":0,"endBeat":8}});
    let old_maps = json!({"tempo":[{"startSeconds":0,"beatsPerMinute":120}],
        "timeSignature":[{"startSeconds":0,"numerator":4,"denominator":4}],"loopRegion":old_loop});
    let request: TransportMapsPayload = serde_json::from_value(old_maps).unwrap();
    let installed = block_on_test(set_transport_maps(request, &state)).unwrap();
    assert_eq!(installed.authored_loop_frames_match, Some(true));
    assert!(driver
        .render_pcm(128)
        .unwrap()
        .iter()
        .all(|sample| (*sample - 0.25).abs() < 0.0001));
    let incarnation = state.graph.lock().unwrap().engine_incarnation().unwrap();
    let request = |lease_id: &str, enabled: bool| {
        json!({
            "schemaVersion":1,"timelineLease":lease_id,"commands":[
                {"kind":"set-transport-maps", "maps":{
                    "tempo":[{"startSeconds":0,"beatsPerMinute":140}],
                    "timeSignature":[{"startSeconds":0,"numerator":4,"denominator":4}],
                    "loopRegion":{"enabled":enabled,"startSeconds":0,"endSeconds":8.0*60.0/140.0,"authoredBounds":{"startBeat":0,"endBeat":8}}
                }, "phaseContinuity":{"engineIncarnation":incarnation,"previousLoopRegion":old_loop}},
                {"kind":"clear-clips","trackId":"t1"},clip("new",154_286)
            ]
        })
    };
    let before = state.graph.lock().unwrap().batches_sent();
    let stale = block_on_test(apply_graph_commands(
        request("closed", true),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(stale["acceptance"], "rejected", "{stale}");
    assert!(stale.get("phaseFallback").is_none());
    let mut wrong_engine = request(lease, true);
    wrong_engine["commands"][0]["phaseContinuity"]["engineIncarnation"] = json!("retired-engine");
    let wrong_engine = block_on_test(apply_graph_commands(
        wrong_engine,
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(wrong_engine["application"], "not-applied");
    assert!(wrong_engine.get("phaseFallback").is_none());
    let mut capacity = request(lease, true);
    let commands = capacity["commands"].as_array_mut().unwrap();
    for _ in 0..MAX_TRACK_CLIPS {
        commands.push(clip("new", 154_286));
    }
    let capacity = block_on_test(apply_graph_commands(
        capacity,
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(capacity["application"], "not-applied", "{capacity}");
    assert_eq!(capacity["phaseFallback"], "capacity");
    assert_eq!(capacity["phaseFallbackFence"], before);
    assert!(capacity.get("admittedBatch").is_none());
    let mut recovery = request(lease, true);
    recovery["commands"][0]["phaseContinuity"]["recoveryFence"] = json!(before);
    recovery["commands"].as_array_mut().unwrap().truncate(1);
    let mut stale_recovery = recovery.clone();
    stale_recovery["commands"][0]["phaseContinuity"]["recoveryFence"] = json!(before + 1);
    let stale_recovery = block_on_test(apply_graph_commands(
        stale_recovery,
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(
        stale_recovery["application"], "not-applied",
        "{stale_recovery}"
    );
    assert!(stale_recovery.get("phaseFallback").is_none());
    assert_eq!(state.graph.lock().unwrap().batches_sent(), before);
    let mut populated = request(lease, true);
    let commands = populated["commands"].as_array_mut().unwrap();
    commands.push(json!({"kind":"clear-clips","trackId":"t2"}));
    let mut extra_clip = clip("new", 154_286);
    extra_clip["playback"]["trackId"] = json!("t2");
    commands.push(extra_clip);
    let noncontributing = block_on_test(apply_graph_commands(
        populated,
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(
        noncontributing["acceptance"], "rejected",
        "{noncontributing}"
    );
    assert!(
        noncontributing["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("noncontributing"),
        "{noncontributing}"
    );
    assert_eq!(state.graph.lock().unwrap().batches_sent(), before);
    let applied = block_on_test(apply_graph_commands(
        request(lease, true),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(applied["application"], "applied", "{applied}");
    assert_eq!(applied["admittedBatch"], before + 1);
    assert_eq!(applied["loopEnabled"], true);
    assert_eq!(applied["authoredLoopFramesMatch"], true);
    assert_eq!(applied["phaseContinuityQualified"], true);
    assert!(driver
        .render_pcm(128)
        .unwrap()
        .iter()
        .all(|sample| (*sample - 0.75).abs() < 0.0001));
    let position = state
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .transport_position_snapshot();
    assert_eq!(position.playhead_frame, 154_414);
    assert_eq!(position.batches_applied, before + 1);
    let outdated = block_on_test(apply_graph_commands(
        recovery.clone(),
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(outdated["application"], "not-applied", "{outdated}");
    assert!(outdated.get("phaseFallback").is_none());
    assert_eq!(state.graph.lock().unwrap().batches_sent(), before + 1);
    recovery["commands"][0]["maps"]["tempo"][0]["beatsPerMinute"] = json!(160);
    recovery["commands"][0]["maps"]["loopRegion"]["endSeconds"] = json!(3);
    recovery["commands"][0]["phaseContinuity"]["previousLoopRegion"] = json!({
        "enabled":true,"startSeconds":0,"endSeconds":8.0*60.0/140.0,
        "authoredBounds":{"startBeat":0,"endBeat":8}
    });
    recovery["commands"][0]["phaseContinuity"]["recoveryFence"] = json!(before + 1);
    let recovered = block_on_test(apply_graph_commands(
        recovery,
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(recovered["application"], "applied", "{recovered}");
    assert_eq!(recovered["phaseContinuityQualified"], false);
    assert_eq!(recovered["admittedBatch"], before + 2);
    assert!(driver
        .render_pcm(64)
        .unwrap()
        .iter()
        .all(|sample| (*sample - 0.75).abs() < 0.0001));
    let continued = state
        .engine
        .lock()
        .unwrap()
        .as_mut()
        .unwrap()
        .transport_position_snapshot();
    assert_eq!(continued.playhead_frame, 154_478);
    assert_eq!(continued.batches_applied, before + 2);
    let mut inactive = request(lease, false);
    inactive["commands"][0]["phaseContinuity"]["previousLoopRegion"] = json!({
        "enabled":true,"startSeconds":0,"endSeconds":3,
        "authoredBounds":{"startBeat":0,"endBeat":8}
    });
    let inactive = block_on_test(apply_graph_commands(
        inactive,
        &state,
        &CrumbsState::default(),
    ))
    .unwrap();
    assert_eq!(inactive["application"], "applied", "{inactive}");
    assert_eq!(inactive["phaseContinuityQualified"], false);
    assert_eq!(inactive["loopEnabled"], false);
    assert_eq!(inactive["authoredLoopFramesMatch"], false);
    assert!(driver
        .render_pcm(1)
        .unwrap()
        .iter()
        .all(|sample| (*sample - 0.75).abs() < 0.0001));
}

#[test]
fn prepared_loop_preflight_requires_exact_identity_and_fence() {
    let bounds = AuthoredLoopBounds::new(0.0, 8.0).unwrap();
    let region = LoopRegion {
        enabled: true,
        start_frame: 0,
        end_frame: 192_000,
    };
    let snapshot = TransportPositionSnapshot {
        playing: true,
        batches_applied: 7,
        loop_region: region,
        authored_loop: Some(bounds),
        ..TransportPositionSnapshot::default()
    };
    assert!(prepared_loop_position_matches(
        snapshot,
        7,
        region,
        Some(bounds)
    ));
    assert!(!prepared_loop_position_matches(
        snapshot,
        8,
        region,
        Some(bounds)
    ));
    assert!(prepared_loop_position_matches(
        TransportPositionSnapshot {
            playing: false,
            ..snapshot
        },
        7,
        region,
        Some(bounds)
    ));
    assert!(!prepared_loop_position_matches(
        TransportPositionSnapshot {
            authored_loop: None,
            ..snapshot
        },
        7,
        region,
        Some(bounds)
    ));
    assert!(!prepared_loop_position_matches(
        snapshot,
        7,
        LoopRegion {
            end_frame: 192_001,
            ..region
        },
        Some(bounds)
    ));
}

#[test]
fn prepared_loop_capacity_classification_excludes_transport_failures() {
    assert!(phase_ring_capacity_refusal(
        &daw_engine::CommandError::QueueFull
    ));
    assert!(!phase_ring_capacity_refusal(
        &daw_engine::CommandError::ChannelSwapStalled
    ));
    assert!(!phase_ring_capacity_refusal(
        &daw_engine::CommandError::ReclaimerGone
    ));
    assert!(!phase_ring_capacity_refusal(
        &daw_engine::CommandError::EffectTableFull
    ));
}

#[test]
fn a_phase_refusal_after_dormant_crumbs_attach_reports_the_attach() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    block_on_test(crumbs::create_crumbs(
        "phase-crumbs".into(),
        &crumbs,
        &state,
    ))
    .unwrap();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(256).unwrap();
    *state.engine.lock().unwrap() = Some(engine);

    let rejected = block_on_test(apply_graph_commands(
        json!({"schemaVersion":1,"commands":[{
            "kind":"set-transport-maps",
            "maps":{"tempo":[{"startSeconds":0,"beatsPerMinute":140}],
                "timeSignature":[{"startSeconds":0,"numerator":4,"denominator":4}]},
            "phaseContinuity":{"engineIncarnation":"retired-engine",
                "previousLoopRegion":{"enabled":true,"startSeconds":0,"endSeconds":4}}
        }]}),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(rejected["application"], "not-applied", "{rejected}");
    assert_eq!(
        rejected["attachedCrumbs"],
        json!([{ "instanceId": "phase-crumbs" }])
    );
    assert_eq!(drain_counting_fences(&mut command_rx), 1);
}
