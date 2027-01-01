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

#[test]
fn direct_output_muted_and_send_solo_gates_map_for_tracks_and_buses() {
    let batch = batch(json!([
        {
            "kind": "create-track-strip", "trackId": "t1", "name": "Track",
            "state": { "gain": 1.0, "pan": 0, "muted": false, "soloGated": false,
                       "directOutputMuted": true, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": true
        },
        {
            "kind": "create-bus-strip", "busId": "b1", "name": "Bus A",
            "state": { "gain": 1.0, "pan": 0, "muted": false, "soloGated": false,
                       "directOutputMuted": true, "vcaMultiplier": 1 },
            "devices": [], "honorMuted": true, "contributesAudio": false
        },
        {
            "kind": "create-bus-strip", "busId": "b2", "name": "Bus B",
            "state": strip_state(1.0),
            "devices": [], "honorMuted": true, "contributesAudio": false
        },
        { "kind": "add-send", "trackId": "t1", "busId": "b1",
          "tap": "post-fader", "level": 0.5, "soloGated": true },
        { "kind": "add-send", "trackId": "b1", "busId": "b2",
          "tap": "post-fader", "level": 0.5, "soloGated": true },
        { "kind": "write-parameter",
          "target": { "kind": "track-direct-output-gate", "trackId": "t1" },
          "write": { "shape": "step", "value": 1, "time": 0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-direct-output-gate", "trackId": "b1" },
          "write": { "shape": "step", "value": 0, "time": 0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-send-solo-gate", "trackId": "t1", "busId": "b1" },
          "write": { "shape": "step", "value": 1, "time": 0 } },
        { "kind": "write-parameter",
          "target": { "kind": "track-send-solo-gate", "trackId": "b1", "busId": "b2" },
          "write": { "shape": "step", "value": 0, "time": 0 } }
    ]));

    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(&batch, &mut registry, &sample_pool(), 48_000.0)
        .expect("direct output mute and send solo gates must map");

    let t1 = registry.strip("t1").unwrap().native_id();
    let b1 = registry.strip("b1").unwrap().native_id();
    let b2 = registry.strip("b2").unwrap().native_id();

    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddTrack(track) if track.id() == t1 && track.is_direct_output_muted()
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddBus(bus) if bus.id() == b1 && bus.is_direct_output_muted()
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddBus(bus) if bus.id() == b2 && !bus.is_direct_output_muted()
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetSendSoloGate { track_id, bus_id, gated: true, settled: true }
            if *track_id == t1 && *bus_id == b1
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetBusSendSoloGate { source_bus_id, bus_id, gated: true, settled: true }
            if *source_bus_id == b1 && *bus_id == b2
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetTrackDirectOutputMute(id, false) if *id == t1
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetBusDirectOutputMute(id, true) if *id == b1
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetSendSoloGate { track_id, bus_id, gated: false, settled: false }
            if *track_id == t1 && *bus_id == b1
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::SetBusSendSoloGate { source_bus_id, bus_id, gated: true, settled: false }
            if *source_bus_id == b1 && *bus_id == b2
    )));
}

#[test]
fn direct_output_and_send_solo_gate_writes_refuse_non_step_and_unknown_send() {
    let base = json!([
        { "kind": "create-track-strip", "trackId": "t1", "name": "Track",
          "state": strip_state(1.0), "devices": [], "honorMuted": true, "contributesAudio": true },
        { "kind": "create-bus-strip", "busId": "b1", "name": "Bus",
          "state": strip_state(1.0), "devices": [], "honorMuted": true, "contributesAudio": false },
        { "kind": "add-send", "trackId": "t1", "busId": "b1", "tap": "post-fader", "level": 0.5 }
    ]);

    for (target, gate_name) in [
        (
            json!({ "kind": "track-direct-output-gate", "trackId": "t1" }),
            "track-direct-output-gate",
        ),
        (
            json!({ "kind": "track-send-solo-gate", "trackId": "t1", "busId": "b1" }),
            "track-send-solo-gate",
        ),
    ] {
        let mut commands = base.as_array().unwrap().clone();
        commands.push(json!({
            "kind": "write-parameter",
            "target": target,
            "write": { "shape": "ramp-to", "value": 0, "startTime": 0, "landTime": 0.1 }
        }));
        let refusal = map_unbound_batch(
            &batch(Value::Array(commands)),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err("non-step gate write must refuse");
        assert!(
            refusal.contains("gate-write-shape-unsupported") && refusal.contains(gate_name),
            "expected gate-write-shape-unsupported for {gate_name}, got: {refusal}"
        );
    }

    let mut missing_send = base.as_array().unwrap().clone();
    missing_send.push(json!({
        "kind": "write-parameter",
        "target": { "kind": "track-send-solo-gate", "trackId": "t1", "busId": "b-missing" },
        "write": { "shape": "step", "value": 0, "time": 0 }
    }));
    let refusal = map_unbound_batch(
        &batch(Value::Array(missing_send)),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("missing send must refuse");
    assert!(
        refusal.contains("has no send to 'b-missing'"),
        "expected NoSend refusal, got: {refusal}"
    );
}
