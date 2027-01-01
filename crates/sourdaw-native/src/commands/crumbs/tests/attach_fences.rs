//! Fence numbering on the graph registry for creation, attachment and the
//! attach that finds a full capture bus.

use super::support::*;
use super::*;

/// Issue #3807 (regression): an attach that installs a dormant instance's
/// slot must number its fence on the registry it was given — the same
/// counter `apply_graph_commands` holds the batch fence that follows it
/// against. Left unnumbered, every later `PendingStamp::admitted_batch`
/// would sit one below the horizon the engine actually clears.
#[test]
fn an_attach_numbers_its_fence_on_the_registry() {
    const INSTANCE_ID: &str = "dormant-attach-fence-numbering";

    let state = CrumbsState::default();
    let app_state = AppState::default();
    crate::block_on_test(create_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("a create before the engine runs must degrade, not refuse");

    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);

    let mut registry = GraphRegistry::default();
    assert_eq!(registry.fenced_batches(), 0, "no fence sent yet");

    let refusals = attach_dormant_crumbs(&state, &mut registry, &app_state.engine)
        .expect("both locks are free, so the attach reports refusals rather than an error")
        .refusals;
    assert!(
        refusals.is_empty(),
        "the engine had room for this slot: {refusals:?}"
    );

    assert_eq!(
        registry.fenced_batches(),
        1,
        "the attach's fence must be numbered on the registry it was given"
    );
    match command_rx.pop() {
        Ok(GraphCommand::BeginBatch { commands }) => assert_eq!(
            commands, 1,
            "the attach's fence must announce the slot and its capture registration"
        ),
        Ok(_) => panic!("an attach must publish its registration behind a batch fence"),
        Err(_) => panic!("an attach must queue its batch fence"),
    }
}

/// Issue #3807: a create that registers straight against a running engine
/// takes the same route as an attach — `register_crumbs_slot` — and must
/// number its fence the same way.
#[test]
fn a_create_against_a_running_engine_numbers_its_fence() {
    let state = CrumbsState::default();
    let app_state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);

    crate::block_on_test(create_crumbs(
        "running-engine-create-fence-numbering".to_string(),
        &state,
        &app_state,
    ))
    .expect("a create against a running engine must register");

    assert_eq!(
        app_state
            .graph
            .lock()
            .expect("graph registry lock should be available")
            .fenced_batches(),
        1,
        "a create that registers with a running engine must number its own fence"
    );
    // Structural assertions live in the helper: one fence announcing
    // exactly the slot and its capture registration.
    pop_create_commands(&mut command_rx);
}

/// Issue #3807: a create with no engine present parks the instance
/// dormant and publishes nothing, so nothing here should ever be numbered
/// — a fence counted without a push would be counting a batch the engine
/// never saw.
#[test]
fn a_dormant_create_numbers_nothing() {
    let state = CrumbsState::default();
    let app_state = AppState::default();

    crate::block_on_test(create_crumbs(
        "dormant-create-fence-numbering".to_string(),
        &state,
        &app_state,
    ))
    .expect("a create before the engine runs must degrade, not refuse");

    assert_eq!(
        app_state
            .graph
            .lock()
            .expect("graph registry lock should be available")
            .fenced_batches(),
        0,
        "a dormant create publishes no fence, so nothing should be numbered"
    );
}

/// An accepted idle attach numbers its slot fence even while every input
/// consumer position is held by another owner.
#[test]
fn an_idle_attach_with_full_capture_bus_numbers_its_fence() {
    let state = CrumbsState::default();
    let app = AppState::default();
    crate::block_on_test(create_crumbs("dormant".into(), &state, &app)).unwrap();
    let (mut engine, mut commands, _retired) =
        daw_engine::engine_handle_for_command_capture(16).unwrap();
    for id in 0..CRUMBS_CAPTURE_RESERVE {
        engine.register_capture_consumer(id).unwrap();
    }
    while commands.pop().is_ok() {}
    *app.engine.lock().unwrap() = Some(engine);
    let mut registry = GraphRegistry::default();
    assert!(attach_dormant_crumbs(&state, &mut registry, &app.engine)
        .unwrap()
        .refusals
        .is_empty());
    assert_eq!(
        registry.fenced_batches(),
        1,
        "the accepted persistent-slot batch owns exactly one fence"
    );
    pop_create_commands(&mut commands);
    assert!(commands.pop().is_err());
}
