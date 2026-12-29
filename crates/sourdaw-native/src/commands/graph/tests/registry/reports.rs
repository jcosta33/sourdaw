use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, sample_pool, strip_state, UNREGISTERED_DEVICE_TYPE,
};
use crate::commands::graph::wire::*;
use serde_json::json;

/// A chain edit is never silent: `insert-device` and `remove-device`
/// report the affected strip's realized chain after the whole batch. A
/// degraded insert (unbuildable device, non-contributing strip) still
/// produces the observation — the strip reports and the device is
/// visibly absent — and a removal reports the chain without it.
#[test]
fn insert_and_remove_device_report_the_affected_strips_realized_chain() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T",
              "state": strip_state(1.0),
              "devices": [ { "id": "d-knead", "type": "knead", "bypassed": false,
                             "parameterValues": {} } ],
              "honorMuted": true, "contributesAudio": false }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("the creation batch maps");

    let degraded = map_unbound_batch(
        &batch(json!([
            { "kind": "insert-device", "trackId": "t1", "index": 0,
              "device": { "id": "d-alien", "type": UNREGISTERED_DEVICE_TYPE, "bypassed": false,
                          "parameterValues": {} } }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a degraded insert maps");
    assert_eq!(
        degraded.reports,
        vec![StripReportPayload {
            kind: "track",
            id: "t1".to_string(),
            device_ids: vec!["d-knead".to_string()],
            grand_boule_preview_targets: Vec::new(),
        }],
        "the degraded insert must still produce the strip's observation"
    );

    // A built insert lands at its clamped index in the realized order.
    let inserted = map_unbound_batch(
        &batch(json!([
            { "kind": "insert-device", "trackId": "t1", "index": 0,
              "device": { "id": "d-front", "type": "knead", "bypassed": false,
                          "parameterValues": {} } }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a buildable insert maps");
    assert_eq!(
        inserted.reports[0].device_ids,
        vec!["d-front".to_string(), "d-knead".to_string()]
    );

    let removed = map_unbound_batch(
        &batch(json!([
            { "kind": "remove-device", "trackId": "t1", "deviceId": "d-knead" }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("the removal maps");
    assert_eq!(
        removed.reports,
        vec![StripReportPayload {
            kind: "track",
            id: "t1".to_string(),
            device_ids: vec!["d-front".to_string()],
            grand_boule_preview_targets: Vec::new(),
        }]
    );
}

/// `remove-device` naming a device the registry no longer holds is this
/// command's desired state, not a fault. Two producers race for the same
/// chain entry — the live mirror's `remove-device` and the release
/// `unload_plugin` performs before it retires an instance — so whichever
/// arrives second finds it gone and must still apply, or an ordinary
/// plugin delete refuses a whole batch. The strip is still reported,
/// because the report is what the caller resyncs its chain from. An
/// unknown strip and a device on a different strip stay refusals: neither
/// is an already-satisfied removal.
#[test]
fn remove_device_is_satisfied_by_a_device_the_registry_no_longer_holds() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(json!([
            { "kind": "create-track-strip", "trackId": "t1", "name": "T",
              "state": strip_state(1.0),
              "devices": [ { "id": "d-front", "type": "knead", "bypassed": false,
                             "parameterValues": {} } ],
              "honorMuted": true, "contributesAudio": true },
            { "kind": "create-track-strip", "trackId": "t2", "name": "U",
              "state": strip_state(1.0),
              "devices": [ { "id": "d-other", "type": "knead", "bypassed": false,
                             "parameterValues": {} } ],
              "honorMuted": true, "contributesAudio": true }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("the creation batch maps");

    let absent = map_unbound_batch(
        &batch(json!([
            { "kind": "remove-device", "trackId": "t1", "deviceId": "d-already-gone" }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a device the registry no longer holds is already removed");
    assert!(
        absent.ops.is_empty(),
        "there is no entry left to unlink, so the batch carries no op"
    );
    assert_eq!(
        absent.reports,
        vec![StripReportPayload {
            kind: "track",
            id: "t1".to_string(),
            device_ids: vec!["d-front".to_string()],
            grand_boule_preview_targets: Vec::new(),
        }],
        "the strip still reports the chain the caller resyncs from"
    );

    let unknown_strip = map_unbound_batch(
        &batch(json!([
            { "kind": "remove-device", "trackId": "no-such-strip", "deviceId": "d-front" }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a strip this registry never built is still a refusal");
    assert!(
        unknown_strip.contains("unknown strip 'no-such-strip'"),
        "the refusal names the strip, got: {unknown_strip}"
    );

    let wrong_strip = map_unbound_batch(
        &batch(json!([
            { "kind": "remove-device", "trackId": "t1", "deviceId": "d-other" }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a device that exists on another strip is still a refusal");
    assert!(
        wrong_strip.contains("is not on strip 't1'"),
        "the refusal names the strip it was addressed to, got: {wrong_strip}"
    );
}
