use crate::commands::graph::registry::*;
use crate::commands::graph::tests::device::inserted_chain_kinds;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, sample_pool, strip_with_device,
};
use daw_engine::scheduler::{GraphCommand, PluginCore};
use daw_engine::timeline::DeviceKind;
use serde_json::json;

/// A scoring device is registered as an insert too: no note store, and an
/// `Effect` splice.
///
/// A tuner listens and hands the block on unchanged, so `sounds_notes` is
/// false for it and both decisions follow from that one registry. A store
/// would be a sink nothing could ever schedule at, and a `Generator`
/// splice would sum the analyser's pass-through into the strip alongside
/// the very signal it passed through — the tuner would double the
/// programme it was inserted to listen to.
#[test]
fn a_scoring_device_registers_as_an_effect_without_a_note_store() {
    let mapped = map_unbound_batch(
        &batch(strip_with_device("d-tuner", "native-scoring", json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a scoring device has a native body");

    assert!(
        mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddDetachedEffect(_, PluginCore::Scoring(_), None)
        )),
        "the tuner is not registered as a built-in body holding no note store"
    );
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Effect],
        "an insert spliced as a generator feeds the strip instead of processing it"
    );
}

/// The registry keeps a meter handle for every Fermenter device it maps,
/// and for no other device.
///
/// This is the seam the transport poll reads. Without an entry the panel
/// has nowhere to read the meter or voice count from at all, and an entry
/// for a body that publishes nothing would report a Fermenter on a strip
/// that carries none. A freshly mapped device reads silent because its
/// body has not rendered a block yet: what the map carries is what the
/// audio thread last published, never a value the mapper supplied for it.
#[test]
fn the_registry_holds_a_reading_handle_for_each_fermenter_device_and_no_other() {
    let mut registry = GraphRegistry::default();
    map_unbound_batch(
        &batch(strip_with_device("d-ferm", "fermenter", json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a fermenter device has a native body");

    let readings = registry.fermenter_readings();
    let reading = readings
        .get("d-ferm")
        .expect("the mapped fermenter device must hold a telemetry handle");
    assert_eq!(reading.active_voices, 0);
    assert_eq!(reading.peak_l, 0.0);
    assert_eq!(reading.peak_r, 0.0);
    assert!(reading.scope.iter().all(|sample| *sample == 0.0));
    assert!(
        registry.scoring_readings().is_empty(),
        "a fermenter device published a tuner reading: {:?}",
        registry.scoring_readings()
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
        gluten_only.fermenter_readings().is_empty(),
        "a strip carrying no fermenter published readings: {:?}",
        gluten_only.fermenter_readings()
    );

    let mut tuner_only = GraphRegistry::default();
    map_unbound_batch(
        &batch(strip_with_device("d-tuner", "native-scoring", json!({}))),
        &mut tuner_only,
        &sample_pool(),
        48_000.0,
    )
    .expect("a scoring device has a native body");
    assert!(
        tuner_only.fermenter_readings().is_empty(),
        "a tuner device published fermenter readings: {:?}",
        tuner_only.fermenter_readings()
    );
}
