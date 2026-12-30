use crate::block_on_test;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::GraphRegistry;
use crate::commands::graph::tests::offline::{
    decode_interleaved_stereo, register_constant_sample, schedule_clip_json,
};
use crate::commands::graph::tests::support::{admit_and_send, sample_pool};
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_engine::offline::OfflineRenderer;
use serde_json::json;
use std::sync::Arc;

#[test]
fn vca_offline_map_batch_post_pass_settles_solo_gates_regardless_of_command_order() {
    let state = AppState::default();
    register_constant_sample(&state, "src-vca-order", 0.5, 256);

    // 1. Unsoloed strip created BEFORE a soloed strip in the same batch: zero frame-0 leak.
    let unsoloed_before_solo_strip = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t-other",
                "name": "Other",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-track-strip",
                "trackId": "t-solo",
                "name": "Solo",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "soloed": true },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            schedule_clip_json("t-other", "c-other", "src-vca-order")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        unsoloed_before_solo_strip,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("unsoloed-before-solo-strip offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        left.iter().all(|sample| *sample == 0.0),
        "unsoloed strip created before soloed strip must have zero frame-0 leak, got {:?}",
        &left[..8]
    );

    // 2. Unsoloed strip created BEFORE a soloed VCA in the same batch: zero frame-0 leak.
    let unsoloed_before_solo_vca = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t-other",
                "name": "Other",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "create-vca-track", "vcaId": "vca-1", "soloed": true },
            schedule_clip_json("t-other", "c-other", "src-vca-order")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        unsoloed_before_solo_vca,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("unsoloed-before-solo-vca offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        left.iter().all(|sample| *sample == 0.0),
        "unsoloed strip created before soloed VCA must have zero frame-0 leak, got {:?}",
        &left[..8]
    );

    // 3. Track created after a soloed bus and routed to it via set-track-output later
    //    in the same batch: frame 0 must already be at full 0.5 (no fade-in ramp!).
    let fed_to_solo_bus = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-bus-strip",
                "busId": "b-solo",
                "name": "Solo Bus",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "soloed": true },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-track-strip",
                "trackId": "t-fed",
                "name": "Fed",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "set-track-output",
                "trackId": "t-fed",
                "target": { "kind": "bus", "busId": "b-solo" }
            },
            schedule_clip_json("t-fed", "c-fed", "src-vca-order")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        fed_to_solo_bus,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("fed-to-solo-bus offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        (left[0] - 0.5).abs() < 1e-6,
        "track routed to soloed bus must start open at full amplitude on frame 0, got {}",
        left[0]
    );

    // 4. Track created after a VCA-soloed bus and routed to it via set-track-output:
    //    frame 0 must already be at full 0.5 (no fade-in ramp!).
    let fed_to_vca_solo_bus = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-bus", "soloed": true },
            {
                "kind": "create-bus-strip",
                "busId": "b-vca",
                "name": "VCA Solo Bus",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "vcaId": "vca-bus" },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-track-strip",
                "trackId": "t-fed",
                "name": "Fed",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "set-track-output",
                "trackId": "t-fed",
                "target": { "kind": "bus", "busId": "b-vca" }
            },
            schedule_clip_json("t-fed", "c-fed", "src-vca-order")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        fed_to_vca_solo_bus,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("fed-to-vca-solo-bus offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        (left[0] - 0.5).abs() < 1e-6,
        "track routed to VCA-soloed bus must start open at full amplitude on frame 0, got {}",
        left[0]
    );

    // 5. Strip created BEFORE set-strip-vca-assignment to a muted VCA in the same
    //    batch: zero frame-0 leak.
    let assign_muted_vca = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-m", "muted": true },
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T1",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-strip-vca-assignment", "trackId": "t1", "vcaId": "vca-m" },
            schedule_clip_json("t1", "c1", "src-vca-order")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        assign_muted_vca,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("late-assign muted VCA offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        left.iter().all(|sample| *sample == 0.0),
        "strip assigned to muted VCA later in batch must have zero frame-0 leak, got {:?}",
        &left[..8]
    );

    // 6. Strip created on an unmuted VCA followed by set-vca-mute(true) in the same
    //    batch: zero frame-0 leak.
    let mute_vca_after_create = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-m", "muted": false },
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T1",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "vcaId": "vca-m" },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-vca-mute", "vcaId": "vca-m", "muted": true },
            schedule_clip_json("t1", "c1", "src-vca-order")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        mute_vca_after_create,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("late set-vca-mute offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        left.iter().all(|sample| *sample == 0.0),
        "strip on VCA muted later in batch must have zero frame-0 leak, got {:?}",
        &left[..8]
    );

    // 7. Strip created on a muted VCA followed by remove-vca-track in the same batch:
    //    frame 0 must already be at full 0.5 (no fade-in ramp!).
    let remove_muted_vca = json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-m", "muted": true },
            {
                "kind": "create-track-strip",
                "trackId": "t1",
                "name": "T1",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "vcaId": "vca-m" },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "remove-vca-track", "vcaId": "vca-m" },
            schedule_clip_json("t1", "c1", "src-vca-order")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        remove_muted_vca,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("remove muted VCA in same batch offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        (left[0] - 0.5).abs() < 1e-6,
        "strip whose muted VCA was removed in same batch must start open at full amplitude on frame 0, got {}",
        left[0]
    );
}

#[test]
fn planner_resolved_open_gates_keep_a_soloed_sources_bus_audible_in_the_full_mix() {
    let state = AppState::default();
    register_constant_sample(&state, "src-planner-solo", 0.5, 256);
    let batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "source",
                "name": "Source",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0, "soloed": true
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "bus",
                "name": "Bus",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-track-output", "trackId": "source", "target": { "kind": "bus", "busId": "bus" } },
            schedule_clip_json("source", "c1", "src-planner-solo")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("planner-resolved solo source offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        (left[48] - 0.5).abs() < 1e-6,
        "a soloed source's planner-resolved open bus must stay audible, got {}",
        left[48]
    );
}

#[test]
fn planner_resolved_open_gates_keep_a_vca_soloed_members_bus_audible_in_the_full_mix() {
    let state = AppState::default();
    register_constant_sample(&state, "src-planner-vca", 0.5, 256);
    let batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-vca-track",
                "vcaId": "vca-1",
                "name": "Drums",
                "gain": 1.0,
                "muted": false,
                "soloed": true
            },
            {
                "kind": "create-track-strip",
                "trackId": "member",
                "name": "Member",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0, "vcaId": "vca-1"
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "bus",
                "name": "Bus",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-track-output", "trackId": "member", "target": { "kind": "bus", "busId": "bus" } },
            schedule_clip_json("member", "c1", "src-planner-vca")
        ]
    });
    let bytes = block_on_test(render_graph_offline(
        batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("planner-resolved VCA member offline render");
    let (left, _) = decode_interleaved_stereo(&bytes);
    assert!(
        (left[48] - 0.5).abs() < 1e-6,
        "a VCA-soloed member's planner-resolved open bus must stay audible, got {}",
        left[48]
    );
}

#[test]
fn a_live_solo_toggle_does_not_close_a_planner_resolved_open_bus() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 128);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            {
                "kind": "create-track-strip",
                "trackId": "source",
                "name": "Source",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "bus",
                "name": "Bus",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-track-output", "trackId": "source", "target": { "kind": "bus", "busId": "bus" } },
            { "kind": "schedule-clip", "playback": {
                "trackId": "source", "clipId": "c1",
                "source": { "kind": "sample", "sourceId": "source-a" },
                "startTime": 0.0, "sourceOffsetSeconds": 0.0, "durationSeconds": 1.0,
                "playbackRate": 1.0, "gain": 1.0, "fade": { "microFadeSeconds": 0.0 }
            } },
            { "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false }
        ]),
        &samples,
    )
    .unwrap();
    let (before, _) = renderer.render(64);
    assert!(
        (before[63] - 0.5).abs() < 1e-6,
        "the initial open bus must be audible, got {}",
        before[63]
    );

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([{ "kind": "set-strip-solo", "trackId": "source", "soloed": true }]),
        &samples,
    )
    .unwrap();
    let (after, _) = renderer.render(4_096);
    assert!(
        (after[4_095] - 0.5).abs() < 1e-6,
        "a live solo toggle must keep the planner-resolved open bus audible, got {}",
        after[4_095]
    );
}

#[test]
fn a_live_vca_solo_toggle_does_not_close_a_planner_resolved_open_bus() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 128);
    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            {
                "kind": "create-vca-track",
                "vcaId": "vca-1",
                "name": "Drums",
                "gain": 1.0,
                "muted": false,
                "soloed": false
            },
            {
                "kind": "create-track-strip",
                "trackId": "member",
                "name": "Member",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0, "vcaId": "vca-1"
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-bus-strip",
                "busId": "bus",
                "name": "Bus",
                "state": {
                    "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false,
                    "soloGateAuthoritative": true, "vcaMultiplier": 1.0
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-track-output", "trackId": "member", "target": { "kind": "bus", "busId": "bus" } },
            { "kind": "schedule-clip", "playback": {
                "trackId": "member", "clipId": "c1",
                "source": { "kind": "sample", "sourceId": "source-a" },
                "startTime": 0.0, "sourceOffsetSeconds": 0.0, "durationSeconds": 1.0,
                "playbackRate": 1.0, "gain": 1.0, "fade": { "microFadeSeconds": 0.0 }
            } },
            { "kind": "set-transport", "playing": true, "positionSeconds": 0, "locate": false }
        ]),
        &samples,
    )
    .unwrap();
    let (before, _) = renderer.render(64);
    assert!(
        (before[63] - 0.5).abs() < 1e-6,
        "the initial open bus must be audible, got {}",
        before[63]
    );

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([{ "kind": "set-vca-solo", "vcaId": "vca-1", "soloed": true }]),
        &samples,
    )
    .unwrap();
    let (after, _) = renderer.render(4_096);
    assert!(
        (after[4_095] - 0.5).abs() < 1e-6,
        "a live VCA solo toggle must keep the planner-resolved open bus audible, got {}",
        after[4_095]
    );
}
