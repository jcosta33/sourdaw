use crate::block_on_test;
use crate::commands::graph::device::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::offline::{
    decode_interleaved_stereo, register_constant_sample, schedule_clip_json,
};
use crate::commands::levain::LevainBankStore;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{AutomationTarget, MAX_TIMELINE_VCAS};
use serde_json::json;
use std::sync::Arc;

#[test]
fn vca_automation_budget_sync_bus_commands_unassign_and_capacity_refusals() {
    let state = AppState::default();
    let samples = state.timeline_samples.lock().unwrap();
    let mut registry = GraphRegistry::default();
    let mut hosted = HostedInstances::default();
    let mut crumbs = AttachedCrumbs::default();
    let mut levain = LevainBankStore::default();

    // 1. write-parameter vca-fader (step, ramp-to, hold), set-vca-multiplier clearing
    //    automation_pending, and remove-vca-track clearing automation_pending.
    let auto_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-a", "gain": 1.0 },
            { "kind": "create-vca-track", "vcaId": "vca-b", "gain": 1.0 },
            {
                "kind": "write-parameter",
                "target": { "kind": "vca-fader", "vcaId": "vca-a" },
                "write": { "shape": "step", "value": 0.5, "time": 0.0 }
            },
            {
                "kind": "write-parameter",
                "target": { "kind": "vca-fader", "vcaId": "vca-a" },
                "write": { "shape": "ramp-to", "value": 0.75, "startTime": 0.1, "landTime": 0.2 }
            },
            {
                "kind": "write-parameter",
                "target": { "kind": "vca-fader", "vcaId": "vca-a" },
                "write": { "shape": "hold", "time": 0.3 }
            },
            {
                "kind": "write-parameter",
                "target": { "kind": "vca-fader", "vcaId": "vca-b" },
                "write": { "shape": "step", "value": 0.25, "time": 0.0 }
            }
        ]
    }))
    .expect("parse vca-fader automation batch");
    map_batch(
        &auto_batch,
        &mut registry,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect("map vca-fader automation batch");
    let vca_a_id = registry.vca("vca-a").unwrap().native_id();
    let vca_b_id = registry.vca("vca-b").unwrap().native_id();
    assert!(registry
        .automation_pending()
        .contains_key(&AutomationTarget::VcaGain(vca_a_id)));
    assert!(registry
        .automation_pending()
        .contains_key(&AutomationTarget::VcaGain(vca_b_id)));

    // Smoothed write on vca-fader is refused.
    let smoothed_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "write-parameter",
                "target": { "kind": "vca-fader", "vcaId": "vca-a" },
                "write": { "shape": "smoothed", "value": 0.5, "time": 0.0, "timeConstantSeconds": 0.01 }
            }
        ]
    }))
    .expect("parse smoothed vca-fader batch");
    let mut working = registry.clone();
    assert!(map_batch(
        &smoothed_batch,
        &mut working,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .is_err());

    // set-vca-multiplier clears pending budget for vca-a; remove-vca-track clears for vca-b.
    let clear_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "set-vca-multiplier", "vcaId": "vca-a", "multiplier": 0.8 },
            { "kind": "remove-vca-track", "vcaId": "vca-b" }
        ]
    }))
    .expect("parse clear batch");
    map_batch(
        &clear_batch,
        &mut registry,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect("map clear batch");
    assert!(!registry
        .automation_pending()
        .contains_key(&AutomationTarget::VcaGain(vca_a_id)));
    assert!(!registry
        .automation_pending()
        .contains_key(&AutomationTarget::VcaGain(vca_b_id)));

    // 2. Bus VCA creation/assignment/solo/solo-safe + replaceTopology teardown.
    let bus_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-bus-strip",
                "busId": "b1",
                "name": "Bus 1",
                "state": {
                    "gain": 1.0,
                    "pan": 0.0,
                    "muted": false,
                    "soloGated": false,
                    "vcaMultiplier": 1.0,
                    "soloed": false,
                    "soloSafe": true,
                    "vcaId": "vca-a"
                },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            { "kind": "set-strip-vca-assignment", "trackId": "b1", "vcaId": null },
            { "kind": "set-strip-vca-assignment", "trackId": "b1" },
            { "kind": "set-strip-solo", "trackId": "b1", "soloed": true },
            { "kind": "set-strip-solo-safe", "trackId": "b1", "soloSafe": false }
        ]
    }))
    .expect("parse bus VCA batch");
    let bus_mapped = map_batch(
        &bus_batch,
        &mut registry,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect("map bus VCA batch");
    assert!(bus_mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetBusVca(_, None))));
    assert!(bus_mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetBusSolo(_, true))));
    assert!(bus_mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetBusSoloSafe(_, false))));

    // replaceTopology: true tears down VCAs cleanly through map_batch.
    let replace_batch = parse_batch(json!({
        "schemaVersion": 1,
        "replaceTopology": true,
        "commands": []
    }))
    .expect("parse replaceTopology batch");
    let replace_mapped = map_batch(
        &replace_batch,
        &mut registry,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect("map replaceTopology batch");
    assert!(replace_mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::RemoveVca(id) if *id == vca_a_id)));
    assert_eq!(registry.vca_count(), 0);

    // 3. VcaExists, VcaCapacity (MAX_TIMELINE_VCAS), and gain range refusals.
    let mut cap_commands = Vec::with_capacity(MAX_TIMELINE_VCAS);
    for index in 0..MAX_TIMELINE_VCAS {
        cap_commands.push(json!({
            "kind": "create-vca-track",
            "vcaId": format!("vca-{index}")
        }));
    }
    let cap_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": cap_commands
    }))
    .expect("parse capacity batch");
    map_batch(
        &cap_batch,
        &mut registry,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect("fill VCA capacity");

    for (bad_cmd, expected_substr) in [
        (
            json!({ "kind": "create-vca-track", "vcaId": "vca-0" }),
            "already exists",
        ),
        (
            json!({ "kind": "create-vca-track", "vcaId": "vca-overflow" }),
            "maximum of",
        ),
        (
            json!({ "kind": "create-vca-track", "vcaId": "vca-neg", "gain": -0.1 }),
            "nonnegative f32 gain",
        ),
        (
            json!({ "kind": "create-vca-track", "vcaId": "vca-huge", "gain": f64::MAX }),
            "nonnegative f32 gain",
        ),
    ] {
        let mut test_reg = if expected_substr.contains("nonnegative") {
            GraphRegistry::default()
        } else {
            registry.clone()
        };
        let batch = parse_batch(json!({
            "schemaVersion": 1,
            "commands": [bad_cmd]
        }))
        .expect("parse refusal batch");
        let err = map_batch(
            &batch,
            &mut test_reg,
            &samples,
            48_000.0,
            &mut hosted,
            &mut crumbs,
            &mut levain,
        )
        .expect_err("expected refusal");
        assert!(
            err.to_string().contains(expected_substr),
            "expected '{expected_substr}' in '{err}'"
        );
    }

    // 4. Offline render: unassigning from muted VCA via null/omitted vcaId restores PCM,
    //    and Strip A soloed: true settles Strip B closed at frame 0 (no leak).
    drop(samples);
    register_constant_sample(&state, "src-vca-r1", 0.5, 256);
    let unassign_batch = json!({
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
            { "kind": "set-strip-vca-assignment", "trackId": "t1", "vcaId": null },
            schedule_clip_json("t1", "c1", "src-vca-r1")
        ]
    });
    let unassign_bytes = block_on_test(render_graph_offline(
        unassign_batch,
        256,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("unassign from muted VCA offline render");
    let (unassign_l, _) = decode_interleaved_stereo(&unassign_bytes);
    assert!(
        (unassign_l[0] - 0.5).abs() < 1e-6,
        "unassigning from muted VCA via null must settle open at frame 0 with no fade-in ramp, got {}",
        unassign_l[0]
    );

    let strip_solo_settle_batch = json!({
        "schemaVersion": 1,
        "commands": [
            {
                "kind": "create-track-strip",
                "trackId": "t-solo",
                "name": "Solo",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0, "soloed": true },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            {
                "kind": "create-track-strip",
                "trackId": "t-other",
                "name": "Other",
                "state": { "gain": 1.0, "pan": 0.0, "muted": false, "soloGated": false, "vcaMultiplier": 1.0 },
                "devices": [],
                "honorMuted": true,
                "contributesAudio": true
            },
            schedule_clip_json("t-other", "c-other", "src-vca-r1")
        ]
    });
    let settled_bytes = block_on_test(render_graph_offline(
        strip_solo_settle_batch,
        64,
        48_000.0,
        None,
        None,
        Arc::new(NoWindowHost),
        &state,
    ))
    .expect("strip-solo settled offline render");
    let (settled_l, _) = decode_interleaved_stereo(&settled_bytes);
    assert!(
        settled_l.iter().all(|sample| *sample == 0.0),
        "Strip B created after Strip A soloed: true must start settled closed at frame 0"
    );
}
