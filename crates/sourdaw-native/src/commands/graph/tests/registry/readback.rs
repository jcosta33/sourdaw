use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, sample_pool, strip_state, strip_with_device,
};
use serde_json::json;

/// The strip-peak wiring keys off native track ids, so the map from a
/// native id back to the strip id the app knows has to name every track
/// strip the registry holds and nothing else — a bus has no meter of its
/// own to key.
#[test]
fn track_strip_ids_names_every_track_strip_and_no_bus() {
    let batch = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "create-bus-strip", "busId": "b1", "name": "B", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true }
    ]));

    let mut registry = GraphRegistry::default();
    map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
        .expect("a track strip and a bus strip must both map");

    // Node ids are allocated in creation order: the track is 1, the bus is 2.
    let track_strip_ids = registry.track_strip_ids();
    assert_eq!(track_strip_ids.get(&1), Some(&"t1"));
    assert_eq!(
        track_strip_ids.len(),
        1,
        "the bus's native id must not appear in a map keyed for track meters"
    );
}

/// The registry keeps a reading handle for every scoring device it maps,
/// and for no other device.
///
/// This is the seam the transport poll reads. Without an entry the panel
/// has nowhere to read a detection from at all, and an entry for a body
/// that publishes nothing would report a tuner on a strip that carries
/// none. A freshly mapped device reads inactive because its body has not
/// rendered a block yet: what the map carries is what the audio thread
/// last published, never a value the mapper supplied for it.
#[test]
fn the_registry_holds_a_reading_handle_for_each_scoring_device_and_no_other() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(strip_with_device("d-tuner", "native-scoring", json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a scoring device has a native body");

    let readings = registry.scoring_readings();
    let reading = readings
        .get("d-tuner")
        .expect("the mapped scoring device must hold a reading handle");
    assert!(
        !reading.active,
        "a body that has not rendered a block reported a detection"
    );

    let mut gluten_only = GraphRegistry::default();
    map_unbound_batch(
        &batch(strip_with_device("d-glu", "gluten", json!({}))),
        &mut gluten_only,
        &sample_pool(),
        48_000.0,
    )
    .expect("a gluten device has a native body");

    assert!(
        gluten_only.scoring_readings().is_empty(),
        "a strip carrying no tuner published readings: {:?}",
        gluten_only.scoring_readings()
    );
}
