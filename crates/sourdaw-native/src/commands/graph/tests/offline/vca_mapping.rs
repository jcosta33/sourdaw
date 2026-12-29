use crate::block_on_test;
use crate::commands::graph::offline::*;
use crate::commands::graph::tests::offline::{
    decode_interleaved_stereo, register_constant_sample, schedule_clip_json,
};
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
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
