use super::support::OverwritingPlugin;

use super::*;

/// The capture ledger's whole claim is that it holds the ids the
/// callback's bus holds. Every other capture assertion in this module
/// reads the ledger against the reserve or against itself, and the
/// scheduler's own bus tests build their rings by hand and never involve
/// an `EngineHandle` — so a [`capture_ledger_effect`] arm that classifies
/// a command as neutral when the callback treats it as a release still
/// compiles, still passes, and silently walks the two apart. Only this
/// comparison makes an author write the right arm.
///
/// The stream carries one of everything the classification has to tell
/// apart: registrations by both doors, a removal that names the plugin
/// directly, and the two retirements that free an effect through a strip
/// rather than by name — each landing on a chain that really holds the
/// effect it names, so the callback really does drop it.
#[test]
fn the_capture_ledger_matches_the_bus_it_claims_to_hold() {
    let (mut engine, command_rx, _retired_adoption_rx) =
        engine_handle_for_command_capture(64).unwrap();
    let (retired_tx, _retired_rx) = RingBuffer::new(64);
    let mut scheduler = AudioScheduler::new(command_rx, retired_tx, 48_000.0);

    // Sorted, because the two sides swap-remove independently: the sets
    // are what must agree, never the order either one happens to hold.
    fn assert_agree(engine: &EngineHandle, scheduler: &AudioScheduler, step: &str) {
        let mut ledger = engine.capture_consumers.clone();
        let mut bus = scheduler.capture_consumers().to_vec();
        ledger.sort_unstable();
        bus.sort_unstable();
        assert_eq!(
            ledger, bus,
            "the ledger must hold exactly the bus it counts, after {step}"
        );
    }

    engine.add_track(1).expect("the track registers");
    engine.add_bus(50).expect("the bus registers");

    // Two plugins that will leave through a strip retirement, and one that
    // leaves by name. The reserve is smaller than that, so they cycle.
    for id in 7..=9usize {
        engine
            .add_hosted_plugin(id, Box::new(OverwritingPlugin))
            .expect("the plugin registers");
    }
    engine
        .insert_track_device(
            1,
            ChainEntry {
                effect_id: 7,
                kind: DeviceKind::Effect,
            },
            0,
        )
        .expect("the track splice registers");
    engine
        .insert_bus_device(
            50,
            ChainEntry {
                effect_id: 8,
                kind: DeviceKind::Effect,
            },
            0,
        )
        .expect("the bus splice registers");
    scheduler.update_graph();
    assert_agree(
        &engine,
        &scheduler,
        "the graph is built and nothing is on the bus",
    );

    // Door one: the typed method.
    engine
        .register_capture_consumer(7)
        .expect("an empty bus takes the first consumer");
    scheduler.update_graph();
    assert_agree(&engine, &scheduler, "a typed registration");

    // A retirement through the track chain. The handle never names the
    // plugin, so only the classification connects this to the bus.
    engine
        .send_graph_batch(vec![GraphCommand::RemoveTrackDeviceRetired {
            track_id: 1,
            effect_id: 7,
        }])
        .expect("a retirement against a chain that holds it is admitted");
    scheduler.update_graph();
    assert_eq!(
        scheduler.effect_table_len(),
        2,
        "the retirement must really free its slot, or the bus below is compared against nothing"
    );
    assert_agree(&engine, &scheduler, "a track-device retirement");

    // Door two: a batch, filling the reserve.
    engine
        .send_graph_batch(vec![
            GraphCommand::RegisterCaptureConsumer(8),
            GraphCommand::RegisterCaptureConsumer(9),
        ])
        .expect("a batch that exactly fills the reserve is admitted");
    scheduler.update_graph();
    assert_agree(&engine, &scheduler, "a batch registration");

    // A retirement through the bus chain, same argument as the track one.
    engine
        .send_graph_batch(vec![GraphCommand::RemoveBusDeviceRetired {
            bus_id: 50,
            effect_id: 8,
        }])
        .expect("a retirement against a chain that holds it is admitted");
    scheduler.update_graph();
    assert_eq!(
        scheduler.effect_table_len(),
        1,
        "the retirement must really free its slot"
    );
    assert_agree(&engine, &scheduler, "a bus-device retirement");

    // A removal that names the plugin, and an unregistration by batch.
    engine.remove_plugin(9).expect("the plugin comes off");
    scheduler.update_graph();
    assert_agree(&engine, &scheduler, "a plugin removal");

    engine
        .register_capture_consumer(7)
        .expect("the freed slots take a consumer again");
    engine
        .send_graph_batch(vec![GraphCommand::UnregisterCaptureConsumer(7)])
        .expect("an unregistration is always admitted");
    scheduler.update_graph();
    assert_agree(&engine, &scheduler, "a batch unregistration");

    assert!(
        engine.capture_consumers.is_empty(),
        "the stream ended with every consumer gone, so an equality that \
         held on two empty sets throughout would prove nothing"
    );
}
