use daw_engine::scheduler::GraphCommand;

use crate::state::AppState;

use super::super::set_transport_maps;
use super::support::maps_payload;

/// Without an engine there is nowhere to put the maps. Answering `Ok` would
/// leave the caller believing a tempo map is installed that no audio block
/// will ever read.
#[test]
fn installing_maps_without_an_engine_refuses() {
    let state = AppState::default();

    let error = crate::block_on_test(set_transport_maps(maps_payload(), &state))
        .expect_err("there is no engine to hold the maps");

    assert_eq!(error, "no native engine is running");
}

/// A batch the ring refused is not a fence, so the install must number one
/// only once the push has been taken. Numbering above the send would run
/// `batches_sent` ahead of the engine's `batches_applied` for the rest of
/// the session: every later batch would report a number one past the count
/// it is held against, `admittedBatch` would promise a drain that never
/// comes, and the live automation writer would discard every snapshot it
/// polls.
#[test]
fn a_refused_maps_push_numbers_no_fence() {
    use crate::commands::crumbs::CrumbsState;
    use crate::commands::graph::apply_graph_commands;

    let state = AppState::default();
    // A ring of one holds a single fence and nothing more, so the maps
    // batch has to grow it; with the retirement adoption channel gone that
    // growth fails, which is the engine's refusal — nothing pushed.
    let (engine, _command_rx, retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(1).unwrap();
    drop(retired_adoption_rx);
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let refusal = crate::block_on_test(set_transport_maps(maps_payload(), &state))
        .expect_err("a batch the ring will not take is not installed");
    assert!(
        refusal.contains("transport maps were not applied"),
        "got: {refusal}"
    );

    // One fence still fits the untouched ring, and it is the first fence of
    // the session: the refused install left the counter where it found it.
    let batch = crate::block_on_test(apply_graph_commands(
        serde_json::json!({ "schemaVersion": 1, "commands": [] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(batch["application"], "applied");
    assert_eq!(
        batch["admittedBatch"].as_u64(),
        Some(1),
        "the first fence the engine will drain is this batch's, not the refused install's"
    );
}

/// The maps install publishes a fence of its own, outside the graph batch
/// path, and both fences are numbered by the one counter the engine counts
/// with. An install that sent its fence without numbering it would leave
/// every later graph batch reporting a number the engine had already passed
/// — the ledger would release writes the audio thread never popped, and a
/// transport reading taken before a locate would pass for one taken after.
#[test]
fn installing_maps_numbers_its_fence_in_the_same_count_a_graph_batch_uses() {
    use crate::commands::crumbs::CrumbsState;
    use crate::commands::graph::apply_graph_commands;

    let state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let applied = crate::block_on_test(set_transport_maps(maps_payload(), &state))
        .expect("the maps install onto a running engine");
    assert_eq!(
        applied.admitted_batch, 1,
        "the install numbered its own fence against a fresh ledger"
    );

    let mut fences = 0;
    while let Ok(command) = command_rx.pop() {
        if matches!(command, GraphCommand::BeginBatch { .. }) {
            fences += 1;
        }
    }
    assert_eq!(fences, 1, "one fence, the one the number is about");

    let batch = crate::block_on_test(apply_graph_commands(
        serde_json::json!({ "schemaVersion": 1, "commands": [] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(batch["application"], "applied");
    assert_eq!(
        batch["admittedBatch"].as_u64(),
        Some(applied.admitted_batch + 1),
        "a graph batch is numbered after the install's fence, not over it"
    );
}
