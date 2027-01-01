use std::sync::Arc;

use serde_json::{json, Value};

use crate::block_on_test;
use crate::commands::crumbs::{self, CrumbsState};
use crate::commands::engine_transport::engine_transport_position;
use crate::commands::graph::apply_graph_commands;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;

use super::support::{fill_slot_with_capture_engine, retire, stall_the_engine_in_the_slot};

/// A batch that carries no commands at all: enough to fence, attach every
/// dormant instance and report a number, and nothing else. What these
/// tests are about is the state a retire left behind, never the mapping.
fn empty_batch() -> Value {
    json!({ "schemaVersion": 1, "commands": [] })
}

#[test]
fn a_crumbs_instance_reattaches_to_the_engine_that_replaces_the_retired_one() {
    let state = Arc::new(AppState::default());
    let crumbs_state = Arc::new(CrumbsState::default());
    let _lost_engine_commands = fill_slot_with_capture_engine(&state);
    block_on_test(crumbs::create_crumbs(
        "instance-1".to_string(),
        &crumbs_state,
        &state,
    ))
    .expect("the instance registers on the engine in the slot");
    assert!(
        crumbs::instance_is_attached(&crumbs_state, "instance-1"),
        "the setup must leave the instance attached, or the retire proves nothing"
    );
    stall_the_engine_in_the_slot(&state);

    retire(&state, &crumbs_state, &NoWindowHost);

    assert!(
        !crumbs::instance_is_attached(&crumbs_state, "instance-1"),
        "an instance left attached holds rings the retired engine's slot side is gone from"
    );

    let (replacement, driver) = daw_engine::capture_lifecycle_fixture(64, false)
        .expect("the replacement fixture must drive its actual sampler and input");
    *state.engine.lock().expect("the retired slot is empty") = Some(replacement);
    let applied = block_on_test(apply_graph_commands(empty_batch(), &state, &crumbs_state))
        .expect("the batch on the replacing engine resolves");

    assert_eq!(applied["application"], "applied");
    assert!(
        crumbs::instance_is_attached(&crumbs_state, "instance-1"),
        "the first batch on the new engine is what re-registers the instance"
    );
    crumbs::tests::replacement_native_take_probe(crumbs_state, state, driver, "instance-1");
}

#[test]
fn the_first_batch_on_the_replacing_engine_is_numbered_from_one() {
    let state = AppState::default();
    let _lost_engine_commands = fill_slot_with_capture_engine(&state);
    let original = state
        .graph
        .lock()
        .expect("registry readable")
        .engine_incarnation();
    for _ in 0..5 {
        let applied = block_on_test(apply_graph_commands(
            empty_batch(),
            &state,
            &CrumbsState::default(),
        ))
        .expect("the setup batches resolve");
        assert_eq!(applied["engineIncarnation"].as_str(), original.as_deref());
    }
    let position = block_on_test(engine_transport_position(&state)).expect("position readable");
    assert_eq!(position.engine_incarnation, Some(original.clone()));
    assert_eq!(
        state
            .graph
            .lock()
            .expect("the registry is readable")
            .fenced_batches(),
        5,
        "the lost engine's ring really did take five fences"
    );
    stall_the_engine_in_the_slot(&state);

    let stalled =
        block_on_test(engine_transport_position(&state)).expect("stalled position readable");
    assert!(!stalled.running);
    assert_eq!(stalled.engine_incarnation, Some(original.clone()));

    retire(&state, &CrumbsState::default(), &NoWindowHost);
    let empty = block_on_test(engine_transport_position(&state)).expect("empty position readable");
    assert_eq!(empty.engine_incarnation, Some(None));
    let _replacement_commands = fill_slot_with_capture_engine(&state);
    let applied = block_on_test(apply_graph_commands(
        empty_batch(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch on the replacing engine resolves");

    assert_eq!(applied["application"], "applied");
    let replacement =
        block_on_test(engine_transport_position(&state)).expect("replacement position readable");
    let replacement_id = applied["engineIncarnation"]
        .as_str()
        .expect("live identity emitted");
    assert_ne!(Some(replacement_id), original.as_deref());
    assert_eq!(
        replacement.engine_incarnation,
        Some(Some(replacement_id.to_string()))
    );
    let wire = serde_json::to_value(replacement).expect("replacement serializes");
    assert_eq!(wire["engineIncarnation"], applied["engineIncarnation"]);
    assert_eq!(
        applied["admittedBatch"].as_u64(),
        Some(1),
        "the fence count numbers this engine's ring, and this engine has drained none"
    );
}
