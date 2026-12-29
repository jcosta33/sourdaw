use crate::commands::graph::registry::*;
use daw_engine::scheduler::{BuiltinEffectType, TIMELINE_CHAIN_SLOT_BUDGET};
use daw_engine::timeline::{MAX_BUS_DEVICES, MAX_TIMELINE_BUSES, MAX_TIMELINE_TRACKS, MAX_TRACK_DEVICES};
use serde_json::json;
use serde_json::Value;
use crate::commands::graph::tests::support::{UNREGISTERED_DEVICE_TYPE, batch, map_unbound_batch, sample_pool, strip_state, strip_with_device};


#[test]
fn a_smoothed_write_and_an_unmappable_device_refuse_rather_than_degrade() {
    let smoothed = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "write-parameter",
          "target": { "kind": "track-fader", "trackId": "t1" },
          "write": { "shape": "smoothed", "value": 0.5, "time": 0, "timeConstantSeconds": 0.01 } }
    ]));
    let refusal = map_unbound_batch(
        &smoothed,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a smoothed write must refuse");
    assert!(refusal.contains("smoothed-write-unsupported"));

    let alien_device = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [ { "id": "d1", "type": UNREGISTERED_DEVICE_TYPE, "bypassed": false, "parameterValues": {} } ],
          "honorMuted": true, "contributesAudio": true }
    ]));
    let refusal = map_unbound_batch(
        &alien_device,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a contributing strip with an unbuildable device must refuse");
    assert!(refusal.contains("no native realisation"));
}


#[test]
fn a_non_contributing_strip_degrades_an_unbuildable_device_and_reports_the_gap() {
    let batch = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [
              { "id": "d1", "type": UNREGISTERED_DEVICE_TYPE, "bypassed": false, "parameterValues": {} },
              { "id": "d2", "type": "knead", "bypassed": false, "parameterValues": {} }
          ],
          "honorMuted": true, "contributesAudio": false }
    ]));

    let mapped = map_unbound_batch(
        &batch,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a non-contributing strip should build");

    // The report is an observation, not an echo of the request: the
    // degraded device is absent, the built one present.
    assert_eq!(mapped.reports[0].device_ids, vec!["d2".to_string()]);
}


/// The whole device budget the timeline admits is reachable through real
/// batches: 128 track chains of 32 plus 64 bus chains of 32. The budget
/// was once a flat 128 that four-devices-on-32-tracks exhausted, so the
/// fill proves the product's own strip rules and the table's timeline term
/// agree. One batch per strip, its mapped ops dropped: a knead device's
/// instance is built per batch and freed with it, so the fill's peak is
/// one strip's worth of engines, not the budget's.
#[test]
fn a_project_the_timeline_admits_fills_the_whole_device_budget() {
    let mut registry = GraphRegistry::default();
    let strip_batch = |track: bool, index: usize| {
        let strip = format!("{}{index}", if track { "t" } else { "b" });
        // Each arm states its own chain arithmetic: the budget is exact
        // only while the bus arm fills with MAX_BUS_DEVICES, not with the
        // track constant that happens to equal it today.
        let chain_length = if track {
            MAX_TRACK_DEVICES
        } else {
            MAX_BUS_DEVICES
        };
        let devices: Vec<Value> = (0..chain_length)
            .map(|device| {
                json!({ "id": format!("d-{strip}-{device}"),
                        "type": "knead", "bypassed": false, "parameterValues": {} })
            })
            .collect();
        if track {
            batch(json!([{
                "kind": "create-track-strip", "trackId": strip, "name": "T",
                "state": strip_state(1.0), "devices": devices,
                "honorMuted": true, "contributesAudio": true
            }]))
        } else {
            batch(json!([{
                "kind": "create-bus-strip", "busId": strip, "name": "T",
                "state": strip_state(1.0), "devices": devices,
                "honorMuted": true, "contributesAudio": true
            }]))
        }
    };

    for track in 0..MAX_TIMELINE_TRACKS {
        map_unbound_batch(
            &strip_batch(true, track),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a track strip inside the timeline's limits must map");
    }
    for bus in 0..MAX_TIMELINE_BUSES {
        map_unbound_batch(
            &strip_batch(false, bus),
            &mut registry,
            &sample_pool(),
            48_000.0,
        )
        .expect("a bus strip inside the timeline's limits must map");
    }
    assert_eq!(registry.devices.len(), TIMELINE_CHAIN_SLOT_BUDGET);

    // Every strip is full and both strip counts are at their limits, so a
    // further strip is refused by the strip admission rules — the ceiling
    // a user actually reaches, named in its own terms.
    let mut working = registry.clone();
    let refusal = map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip", "trackId": "t-overflow", "name": "T",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-overflow", "type": "knead", "bypassed": false,
                           "parameterValues": {} } ],
            "honorMuted": true, "contributesAudio": true
        }])),
        &mut working,
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a strip past the timeline's strip limits must refuse the batch");
    assert!(
        refusal.contains(&MAX_TIMELINE_TRACKS.to_string()) && refusal.contains("tracks"),
        "the refusal must name the strip ceiling it hit, got: {refusal}"
    );
    assert_eq!(registry.devices.len(), TIMELINE_CHAIN_SLOT_BUDGET);
}


/// Every native device the project holds — on any track or bus — occupies
/// one slot of the scheduler's fixed effect table, whose timeline term is
/// the strip rules' own chain-slot budget. The project-wide bound in
/// `map_device` is a belt over those per-strip caps: while they hold it is
/// unreachable, so the registry here is filled to the budget the way a
/// strip-cap regression would, against a strip that still has chain room —
/// only the project-wide bound is left to catch this. The engine's own
/// refusal cannot stand in for it: it is a counter on the audio callback,
/// so the chain splice that follows would land with no instance behind it
/// and the batch would report a device the user cannot hear.
#[test]
fn a_device_past_the_project_wide_device_ceiling_refuses_the_batch() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(json!([{
            "kind": "create-track-strip", "trackId": "t1", "name": "T",
            "state": strip_state(1.0),
            "devices": [ { "id": "d-live", "type": "knead", "bypassed": false,
                           "parameterValues": {} } ],
            "honorMuted": true, "contributesAudio": true
        }])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a strip with chain room must map");
    // Synthetic fill to the budget, as if the per-strip caps had admitted
    // more than the budget holds.
    while registry.devices.len() < TIMELINE_CHAIN_SLOT_BUDGET {
        let index = registry.devices.len();
        registry.devices.insert(
            format!("d-fill-{index}"),
            DeviceEntry {
                native_effect_id: FIRST_GRAPH_EFFECT_ID + index,
                strip_id: "t1".to_string(),
                origin: DeviceOrigin::Builtin(BuiltinEffectType::Knead),
                scoring_telemetry: None,
                fermenter_telemetry: None,
            },
        );
    }

    let overflow = batch(json!([
        { "kind": "insert-device", "trackId": "t1", "index": 1,
          "device": { "id": "d-overflow", "type": "knead", "bypassed": false,
                      "parameterValues": {} } }
    ]));
    let mut working = registry.clone();
    let refusal = map_unbound_batch(&overflow, &mut working, &sample_pool(), 48_000.0)
        .expect_err("a device past the project-wide ceiling must refuse the batch");

    assert!(
        refusal.contains(&TIMELINE_CHAIN_SLOT_BUDGET.to_string())
            && refusal.contains("native devices"),
        "the refusal must name the ceiling it hit, got: {refusal}"
    );
}


/// A device type the engine can build nothing for refuses a contributing
/// strip, and the refusal names both the device and the type it read.
///
/// A strip that contributes audio is one the mix is short of if a device
/// goes missing from it, so the batch refuses whole rather than degrading.
/// The reason has to name the device and its type or the caller cannot
/// tell which of a chain's devices the engine could not build.
#[test]
fn an_unbuildable_device_type_refuses_a_contributing_strip_naming_the_device_and_type() {
    let refusal = map_unbound_batch(
        &batch(strip_with_device(
            "d-unbuildable",
            UNREGISTERED_DEVICE_TYPE,
            json!({}),
        )),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a type with no native body must refuse a contributing strip");

    assert!(
        refusal.contains("d-unbuildable") && refusal.contains(UNREGISTERED_DEVICE_TYPE),
        "the refusal must name the device and the type it read, got: {refusal}"
    );
}
