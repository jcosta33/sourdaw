use serde_json::{json, Value};

use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph::apply_graph_commands;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;

use super::support::{
    engine_owned_runtime, fill_slot_with_capture_engine, insert_engine_owned_plugin, retire,
    retired_runtime_count, slot_holds_an_engine, stall_the_engine_in_the_slot,
};

/// A batch that builds one strip, so the registry ends up holding
/// topology for the retire to clear.
fn one_strip_batch() -> Value {
    json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip",
            "trackId": "t1",
            "name": "T",
            "state": {
                "gain": 1.0,
                "pan": 0,
                "muted": false,
                "soloGated": false,
                "vcaMultiplier": 1,
            },
            "devices": [],
            "honorMuted": true,
            "contributesAudio": true,
        }],
    })
}

#[test]
fn an_empty_slot_reports_no_engine() {
    let state = AppState::default();

    let result = retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert_eq!(
        serde_json::to_value(result).expect("the reply serializes"),
        json!({ "outcome": "no-engine", "retiredInstanceIds": [] }),
        "an empty slot is an outcome, never an error the caller has to read as one"
    );
    assert!(!slot_holds_an_engine(&state));
    assert!(state.plugins.lock().expect("plugins lock").is_empty());
    assert!(state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock")
        .is_empty());
}

#[test]
fn a_rendering_engine_keeps_its_slot_and_its_plugins() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    insert_engine_owned_plugin(&state, "engine-instance", engine_owned_runtime("Live"));

    let result = retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert_eq!(
        serde_json::to_value(result).expect("the reply serializes"),
        json!({ "outcome": "rendering", "retiredInstanceIds": [] }),
        "an engine whose callback still runs is not a lost one, and nothing was drained to report"
    );
    assert!(
        slot_holds_an_engine(&state),
        "a rendering engine must be left exactly where it was"
    );
    assert_eq!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .len(),
        1,
        "nothing may be retired out from under a session that is still sounding"
    );
    assert_eq!(retired_runtime_count(&state), 0);
}

#[test]
fn a_stalled_engine_leaves_the_slot_empty() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    stall_the_engine_in_the_slot(&state);

    let result = retire(&state, &CrumbsState::default(), &NoWindowHost);

    assert_eq!(
        serde_json::to_value(result).expect("the reply serializes"),
        json!({ "outcome": "retired", "retiredInstanceIds": [] })
    );
    assert!(
        !slot_holds_an_engine(&state),
        "the empty slot is what lets the next batch boot on the current default device"
    );
}

#[test]
fn the_retired_engines_topology_leaves_the_registry() {
    let state = AppState::default();
    let _commands = fill_slot_with_capture_engine(&state);
    let applied = block_on_test(apply_graph_commands(
        one_strip_batch(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the setup batch resolves");
    assert_eq!(applied["application"], "applied");
    assert!(
        state
            .graph
            .lock()
            .expect("the registry is readable")
            .holds_strip("t1"),
        "the setup batch must actually leave a strip for the retire to clear"
    );

    stall_the_engine_in_the_slot(&state);
    retire(&state, &CrumbsState::default(), &NoWindowHost);

    let registry = state.graph.lock().expect("the registry is readable");
    assert!(
        !registry.holds_strip("t1"),
        "a strip left in the registry would refuse its own id on the next session's batch"
    );
}
