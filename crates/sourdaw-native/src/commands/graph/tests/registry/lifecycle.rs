use crate::commands::graph::device::*;
use crate::commands::graph::mapping::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    admit_and_send, batch, map_bound_batch, pan_step, sample_pool, strip_state, track_strip,
};
use crate::commands::levain::LevainBankStore;
use crate::state::AppState;
use daw_engine::offline::OfflineRenderer;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use std::collections::HashMap;

/// The release an unload owes before it retires an instance: every chain
/// entry naming that engine plugin leaves the graph, on a track and on a
/// bus alike, and the op is the released form rather than the retiring one
/// — the retirement this precedes is `RemovePlugin`'s.
#[test]
fn releasing_an_engine_plugin_unlinks_its_chain_entry_from_its_strip() {
    let mut registry = GraphRegistry::default();
    map_bound_batch(
        &batch(json!([
            { "kind": "create-track-strip", "trackId": "lead", "name": "Lead",
              "state": strip_state(0.8),
              "devices": [
                  { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                    "parameterValues": {}, "externalPluginId": "com.fabfilter.proq",
                    "externalInstanceId": "inst-track" }
              ],
              "honorMuted": true, "contributesAudio": true },
            { "kind": "create-bus-strip", "busId": "verb", "name": "Verb",
              "state": strip_state(1.0),
              "devices": [
                  { "id": "d-bus-plugin", "name": "Room", "type": "plugin", "bypassed": false,
                    "parameterValues": {}, "externalPluginId": "com.valhalla.room",
                    "externalInstanceId": "inst-bus" }
              ],
              "honorMuted": true, "contributesAudio": true }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &HashMap::from([
            (
                "inst-track".to_string(),
                EngineOwnedDevice {
                    engine_plugin_id: 1_007,
                    chain_kind: DeviceKind::Effect,
                },
            ),
            (
                "inst-bus".to_string(),
                EngineOwnedDevice {
                    engine_plugin_id: 1_009,
                    chain_kind: DeviceKind::Effect,
                },
            ),
        ]),
    )
    .expect("both strips bind their attached instance");
    let bus_native_id = registry.strip("verb").unwrap().native_id();

    let track_release = registry.release_engine_plugin(1_007);
    assert!(
        matches!(
            track_release.ops.as_slice(),
            [GraphCommand::RemoveTrackDevice {
                effect_id: 1_007,
                ..
            }]
        ),
        "a track chain entry is released, never retired"
    );
    assert_eq!(
        track_release.touched_strip_ids,
        vec!["lead".to_string()],
        "the release must name the strip its chain entry left"
    );
    assert!(
        !registry.has_device("d-plugin"),
        "the registry no longer holds a device for the released instance"
    );
    assert_eq!(
        registry.strip("lead").unwrap().device_ids().to_vec(),
        Vec::<String>::new(),
        "the strip's chain no longer lists the released device"
    );

    let bus_release = registry.release_engine_plugin(1_009);
    assert!(
        matches!(
            bus_release.ops.as_slice(),
            [GraphCommand::RemoveBusDevice { bus_id, effect_id: 1_009 }] if *bus_id == bus_native_id
        ),
        "a bus chain entry is released through the bus op, on its own strip"
    );
    assert_eq!(
        registry.strip("verb").unwrap().device_ids().to_vec(),
        Vec::<String>::new(),
        "the bus chain no longer lists the released device"
    );

    assert!(
        registry.release_engine_plugin(1_007).ops.is_empty(),
        "a second release for the same instance has nothing left to unlink"
    );
}

/// An engine restart replaces the ring the ledger is kept against, so the
/// ledger and the fence count go with it — while the allocators and the
/// revision, which are about this registry's own history rather than any
/// engine's, keep counting. Reusing a node or effect id the engine has not
/// finished with is what `take_topology_down` already refuses to risk, and
/// a restart does not change that: `AddTrack` answers a colliding id by
/// silently retiring the track it was handed.
///
/// Mutation: drop the `batches_sent = 0` line — this goes red, because the
/// stamps the next batch writes would be numbered from a count the
/// replacing engine's echo never reaches.
#[test]
fn an_engine_restart_clears_the_ledger_and_keeps_the_allocators() {
    let samples = sample_pool();
    let mut registry = GraphRegistry::default();
    let mut renderer = OfflineRenderer::new(48_000.0, 64);

    admit_and_send(
        &mut registry,
        &mut renderer,
        json!([
            track_strip("t1"),
            track_strip("t2"),
            pan_step("t1", 0.1, 1.0)
        ]),
        &samples,
    )
    .expect("the setup batch maps");
    registry.record_fenced_batch();
    registry.record_fenced_batch();
    registry.runtime_revision = 7;
    registry.set_allocator_state(9, FIRST_GRAPH_EFFECT_ID + 2);
    assert_eq!(registry.batches_sent(), 3);
    assert_eq!(registry.strip_count(), 2);
    assert!(
        !registry.automation_pending().is_empty(),
        "the setup must leave a stamp charged, or the clear below proves nothing"
    );

    registry.reset_for_engine_restart();

    assert_eq!(registry.strip_count(), 0);
    assert_eq!(registry.device_count(), 0);
    assert_eq!(registry.track_count(), 0);
    assert_eq!(registry.bus_count(), 0);
    assert!(registry.automation_pending().is_empty());
    assert!(registry.device_param_pending().is_empty());
    assert_eq!(
        registry.batches_sent(),
        0,
        "the replacing engine drains its own fences from zero"
    );
    assert_eq!(
        registry.allocator_state(),
        (9, FIRST_GRAPH_EFFECT_ID + 2, 7),
        "the allocators and the revision are this registry's history, not the engine's"
    );
}

#[test]
fn vca_registry_refusals_teardown_and_atomic_rollback() {
    let state = AppState::default();
    let mut registry = GraphRegistry::default();
    let samples = state.timeline_samples.lock().unwrap();

    // Create VCA + track + assign + solo/solo-safe + replaceTopology teardown.
    let batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-1", "gain": 0.5, "muted": false, "soloed": false },
            track_strip("t1"),
            { "kind": "set-strip-vca-assignment", "trackId": "t1", "vcaId": "vca-1" },
            { "kind": "set-strip-solo", "trackId": "t1", "soloed": true },
            { "kind": "set-strip-solo-safe", "trackId": "t1", "soloSafe": false },
            { "kind": "set-vca-mute", "vcaId": "vca-1", "muted": true },
            { "kind": "set-vca-solo", "vcaId": "vca-1", "soloed": true }
        ]
    }))
    .expect("parse VCA batch");
    let mut hosted = HostedInstances::default();
    let mut crumbs = AttachedCrumbs::default();
    let mut levain = LevainBankStore::default();
    let _mapped = map_batch(
        &batch,
        &mut registry,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect("map VCA batch");
    assert_eq!(registry.vca_count(), 1);
    // VCAs must never appear in track_strip_ids.
    assert_eq!(registry.track_strip_ids().len(), 1);

    // Atomic rollback: invalid second command refuses whole batch on a
    // working clone, leaving the committed registry untouched.
    let bad_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "create-vca-track", "vcaId": "vca-2", "gain": 1.0 },
            { "kind": "set-vca-multiplier", "vcaId": "vca-missing", "multiplier": 0.5 }
        ]
    }))
    .expect("parse bad batch");
    let mut working = registry.clone();
    let err = map_batch(
        &bad_batch,
        &mut working,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect_err("unknown VCA must refuse whole batch");
    assert!(err.to_string().contains("unknown vca 'vca-missing'"));
    assert!(!registry.has_vca("vca-2"));

    // Negative VCA multiplier refused.
    let neg_batch = parse_batch(json!({
        "schemaVersion": 1,
        "commands": [
            { "kind": "set-vca-multiplier", "vcaId": "vca-1", "multiplier": -0.2 }
        ]
    }))
    .expect("parse negative VCA batch");
    let err = map_batch(
        &neg_batch,
        &mut registry,
        &samples,
        48_000.0,
        &mut hosted,
        &mut crumbs,
        &mut levain,
    )
    .expect_err("negative VCA multiplier must be refused");
    assert!(err.to_string().contains("nonnegative f32 gain"));

    // Teardown via take_topology_down emits RemoveVca and clears the registry's VCAs.
    let teardown_ops = registry.take_topology_down();
    assert!(teardown_ops
        .iter()
        .any(|op| matches!(op, GraphCommand::RemoveVca(_))));
    assert_eq!(registry.vca_count(), 0);
}
