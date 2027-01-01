use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::live::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::tests::support::{
    batch, map_unbound_batch, sample_pool, strip_state, track_strip,
};
use crate::state::AppState;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::{AutomationTarget, AutomationWrite, RouteTarget};
use serde_json::json;
use serde_json::Value;

#[test]
fn a_bus_routed_at_a_track_maps_onto_a_bus_to_track_edge() {
    let batch = batch(json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "T", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "create-bus-strip", "busId": "b1", "name": "B", "state": strip_state(1.0),
          "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "set-track-output", "trackId": "b1", "target": { "kind": "track", "trackId": "t1" } }
    ]));

    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
        .expect("bus->track must map");

    // Node ids are allocated in creation order: the track is 1, the bus is 2.
    assert!(mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetBusOutput(2, RouteTarget::Track(1)))));
}

#[test]
fn a_bus_strip_maps_mute_pan_and_solo_gate() {
    let batch = batch(json!([{
        "kind": "create-bus-strip",
        "busId": "b1",
        "name": "Reverb",
        "state": { "gain": 0.9, "pan": -25, "muted": true, "soloGated": true, "vcaMultiplier": 1 },
        "devices": [],
        "honorMuted": true,
        "contributesAudio": true
    }]));

    let mapped = map_unbound_batch(
        &batch,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a bus strip holds mute, pan, and solo");
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddBus(bus) if bus.id() == 1 && bus.is_muted() && bus.is_solo_gated()
    )));
    assert!(!mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetBusMute(..) | GraphCommand::SetBusSoloGate(..)
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AutomateParam {
            target: AutomationTarget::BusPan(1),
            write: AutomationWrite::Replace(event),
        } if event.value == -0.5
    )));
}

#[test]
fn a_bus_parameter_write_maps_mute_pan_and_solo_gate() {
    let batch = batch(json!([
        {
            "kind": "create-bus-strip", "busId": "b1", "name": "Reverb",
            "state": strip_state(0.9), "devices": [], "honorMuted": true,
            "contributesAudio": true
        },
        { "kind": "write-parameter",
          "target": { "kind": "track-mute-gate", "trackId": "b1" },
          "write": { "shape": "step", "value": 0, "time": 0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-solo-gate", "trackId": "b1" },
          "write": { "shape": "step", "value": 0, "time": 0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-pan", "trackId": "b1" },
          "write": { "shape": "step", "value": 25, "time": 0 } }
    ]));

    let mapped = map_unbound_batch(
        &batch,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("a bus accepts mute, pan, and solo writes");
    assert!(mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetBusMute(1, true))));
    assert!(mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetBusSoloGate(1, true))));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AutomateParam {
            target: AutomationTarget::BusPan(1),
            ..
        }
    )));
}

fn assert_monitored_graph_closes_capture(release: Value) {
    let (engine, mut driver) = daw_engine::capture_lifecycle_fixture(64, false).unwrap();
    // Drop the command producer before the driver reclaims its ring.
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    *state.engine.lock().unwrap() = Some(engine);
    let render_input = |enabled| json!({ "kind": "set-track-input-monitoring", "trackId": "t1", "enabled": enabled });
    let first = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1"), render_input(true)] }),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(first["application"], "applied", "{first}");
    assert!(!state
        .engine
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .timeline_input_monitor_ready());

    driver.service_owner_commands();
    let mut input = [0.0; 1024];
    for frame in input.as_chunks_mut::<2>().0 {
        *frame = [0.125, -0.25];
    }
    for _ in 0..4 {
        driver.deliver_input(&input, 2).unwrap();
    }
    let pcm = driver.render_pcm(128).unwrap();
    assert!(pcm
        .as_chunks::<2>()
        .0
        .iter()
        .all(|frame| *frame == [0.125, -0.25]));
    let position =
        block_on_test(crate::commands::engine_transport::engine_transport_position(&state))
            .unwrap();
    assert_eq!(position.input_monitor_ready, Some(true));

    let stopped = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [release] }),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(stopped["application"], "applied", "{stopped}");
    driver.service_owner_commands();
    assert!(matches!(
        driver.deliver_input(&input, 2),
        Err(daw_engine::audio_thread::CaptureFixtureError::InputNotOpen)
    ));
    assert!(driver
        .render_pcm(128)
        .unwrap()
        .iter()
        .all(|sample| *sample == 0.0));
}

#[test]
fn disabling_monitoring_closes_default_capture() {
    assert_monitored_graph_closes_capture(
        json!({ "kind": "set-track-input-monitoring", "trackId": "t1", "enabled": false }),
    );
}

#[test]
fn releasing_track_input_carrier_closes_default_capture() {
    assert_monitored_graph_closes_capture(
        json!({ "kind": "release-track-input-carrier", "trackId": "t1" }),
    );
}

#[test]
fn create_track_strip_emits_pan_law_bypass_only_when_requested() {
    let batch_with_bypass = batch(json!([
        {
            "kind": "create-track-strip",
            "trackId": "frozen-1",
            "name": "Frozen",
            "state": strip_state(1.0),
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true,
            "bypassPanLaw": true
        },
        {
            "kind": "create-track-strip",
            "trackId": "normal-2",
            "name": "Normal",
            "state": strip_state(1.0),
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true
        }
    ]));

    let mapped = map_unbound_batch(
        &batch_with_bypass,
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect("create-track-strip with bypassPanLaw must map");

    // Node ids are allocated in creation order: frozen-1 is 1, normal-2 is 2.
    assert!(mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetTrackPanLawBypass(1, true))));
    assert!(!mapped
        .ops
        .iter()
        .any(|op| matches!(op, GraphCommand::SetTrackPanLawBypass(2, _))));
}
