use crate::commands::graph::offline::*;
use crate::commands::graph::registry::*;
use crate::commands::graph::wire::*;
use crate::commands::levain::LevainBankStore;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::AutomationTarget;
use serde_json::json;
use serde_json::Value;
use crate::commands::graph::tests::support::{batch, map_unbound_batch, sample_pool, strip_state};


/// Two buses, the first sending into the second — a reverb return feeding
/// a parallel compressor — then whatever `tail` adds.
fn bus_into_bus_batch(tail: Value) -> GraphBatchPayload {
    let mut commands = json!([
        {
            "kind": "create-bus-strip", "busId": "verb", "name": "Reverb",
            "state": strip_state(0.9), "devices": [], "honorMuted": false,
            "contributesAudio": false
        },
        {
            "kind": "create-bus-strip", "busId": "squash", "name": "Parallel",
            "state": strip_state(0.9), "devices": [], "honorMuted": false,
            "contributesAudio": false
        },
        { "kind": "add-send", "trackId": "verb", "busId": "squash",
          "tap": "pre-fader", "level": 0.5 }
    ]);
    let commands_list = commands.as_array_mut().expect("a command list");
    commands_list.extend(tail.as_array().expect("a command list").iter().cloned());
    batch(commands)
}


/// Bus into bus is ordinary practice, and the engine's bus strip carries
/// send taps, so the mapper admits a send whose source is a bus — and its
/// level automation and its removal — onto the bus-source engine commands
/// rather than the track ones, whose ids name another namespace.
#[test]
fn a_send_whose_source_is_a_bus_maps_onto_the_bus_send_commands() {
    let mut registry = GraphRegistry::default();
    let mapped = map_unbound_batch(
        &bus_into_bus_batch(json!([
            { "kind": "write-parameter",
              "target": { "kind": "track-send-level", "trackId": "verb", "busId": "squash" },
              "write": { "shape": "step", "value": 0.25, "time": 1.0 } },
            { "kind": "remove-send", "trackId": "verb", "busId": "squash" }
        ])),
        &mut registry,
        &sample_pool(),
        48_000.0,
    )
    .expect("a bus sends into a bus natively");

    let verb = registry.strip("verb").unwrap().native_id();
    let squash = registry.strip("squash").unwrap().native_id();
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AddBusSend {
            source_bus_id,
            bus_id,
            tap: daw_engine::timeline::SendTap::PreFader,
            level,
            ..
        } if *source_bus_id == verb && *bus_id == squash && *level == 0.5
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::AutomateParam {
            target: AutomationTarget::BusSendLevel { source_bus_id, bus_id },
            ..
        } if *source_bus_id == verb && *bus_id == squash
    )));
    assert!(mapped.ops.iter().any(|op| matches!(
        op,
        GraphCommand::RemoveBusSend { source_bus_id, bus_id }
            if *source_bus_id == verb && *bus_id == squash
    )));
    assert!(
        !mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddSend { .. } | GraphCommand::RemoveSend { .. }
        )),
        "a bus id never travels on a track send command"
    );
}


/// A bus send that closes a loop refuses the batch here, on the walk the
/// mapper runs for a track's — through the other bus's send, and through
/// its output.
#[test]
fn a_bus_send_that_closes_a_cycle_refuses_the_batch() {
    for (closing, label) in [
        (
            json!({ "kind": "add-send", "trackId": "squash", "busId": "verb",
                    "tap": "post-fader", "level": 0.5 }),
            "a send back",
        ),
        (
            json!({ "kind": "set-track-output", "trackId": "squash",
                    "target": { "kind": "bus", "busId": "verb" } }),
            "an output back",
        ),
    ] {
        let refusal = map_unbound_batch(
            &bus_into_bus_batch(json!([closing])),
            &mut GraphRegistry::default(),
            &sample_pool(),
            48_000.0,
        )
        .expect_err(label);
        assert!(
            refusal.contains("closes a cycle"),
            "{label}: the refusal names the loop, got: {refusal}"
        );
    }

    // And the send itself refuses when the return path came first.
    let refusal = map_unbound_batch(
        &batch(json!([
            {
                "kind": "create-bus-strip", "busId": "verb", "name": "Reverb",
                "state": strip_state(0.9), "devices": [], "honorMuted": false,
                "contributesAudio": false
            },
            {
                "kind": "create-bus-strip", "busId": "squash", "name": "Parallel",
                "state": strip_state(0.9), "devices": [], "honorMuted": false,
                "contributesAudio": false
            },
            { "kind": "set-track-output", "trackId": "squash",
              "target": { "kind": "bus", "busId": "verb" } },
            { "kind": "add-send", "trackId": "verb", "busId": "squash",
              "tap": "pre-fader", "level": 0.5 }
        ])),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
    )
    .expect_err("a send into a bus that already feeds the source");
    assert!(refusal.contains("add-send: routing 'verb' there closes a cycle"));
}


/// The whole native path, mapper to rendered output: a track feeding bus A
/// with A's fader down, so all the master can carry is what A's send
/// delivered through bus B — the send level at a pre-fader tap, nothing at
/// a post-fader one.
#[test]
fn a_bus_send_reaches_the_rendered_mix_through_the_bus_it_lands_on() {
    for (tap, expected) in [("pre-fader", 0.5f32 * 0.5), ("post-fader", 0.0)] {
        let rendered = render_offline_batch(
            &batch(json!([
                {
                    "kind": "create-track-strip", "trackId": "t1", "name": "Source",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": true
                },
                {
                    "kind": "create-bus-strip", "busId": "a", "name": "A",
                    "state": strip_state(0.0), "devices": [], "honorMuted": true,
                    "contributesAudio": false
                },
                {
                    "kind": "create-bus-strip", "busId": "b", "name": "B",
                    "state": strip_state(1.0), "devices": [], "honorMuted": true,
                    "contributesAudio": false
                },
                { "kind": "set-track-output", "trackId": "t1",
                  "target": { "kind": "bus", "busId": "a" } },
                { "kind": "add-send", "trackId": "a", "busId": "b",
                  "tap": tap, "level": 0.5 },
                { "kind": "schedule-clip",
                  "playback": {
                      "trackId": "t1",
                      "source": { "sourceId": "source-a" },
                      "startTime": 0.0,
                      "sourceOffsetSeconds": 0.0,
                      "durationSeconds": 0.5,
                      "playbackRate": 1,
                      "gain": 1.0,
                      "fade": { "microFadeSeconds": 0.005 }
                  } }
            ])),
            &sample_pool(),
            &mut LevainBankStore::default(),
            1_024,
            48_000.0,
        )
        .expect("a bus-to-bus send renders natively");

        // Interleaved frames 512 onward: past the clip's 240-frame
        // anti-click fade, where nothing is still moving.
        let settled = &rendered[1_024..2_048];
        assert!(
            settled
                .iter()
                .all(|sample| (sample - expected).abs() < 1e-6),
            "{tap}: every sample is bus B's copy of the send, expected {expected}, \
             got {:?}",
            &settled[..4]
        );
    }
}
