//! Instance lifecycle: admission ceiling, duplicate ids, destroy outcomes
//! and the create lock section.

use super::support::*;
use super::*;

#[test]
fn create_crumbs_refuses_a_malformed_instance_id_before_creating_anything() {
    let state = CrumbsState::default();
    let app = AppState::default();

    for (instance_id, expected) in [
        (String::new(), "plugin instance id is empty"),
        (
            "x".repeat(257),
            "plugin instance id is longer than 256 characters",
        ),
    ] {
        let error = crate::block_on_test(create_crumbs(instance_id, &state, &app))
            .expect_err("a malformed instance id must refuse the create");

        assert_eq!(error, expected);
        assert!(
            state.instances.lock().unwrap().is_empty(),
            "a refused create leaves no instance"
        );
    }
}

/// Wiring: the ceiling the predicate states is the one `create_crumbs`
/// itself enforces, before any engine dependency — the check runs ahead
/// of the engine lock. A state at the ceiling must refuse with the
/// ceiling message; with the call unwired, this same state has no engine
/// and the create would succeed as a dormant instance, so the refusal
/// itself pins the call site. The ceiling counts dormant instances too:
/// each one may independently request a take after it attaches.
#[test]
fn create_crumbs_refuses_at_the_capture_ceiling_before_touching_the_engine() {
    let state = CrumbsState::default();
    {
        let mut instances = state
            .instances
            .lock()
            .expect("crumbs state lock should be available");
        for index in 0..CRUMBS_CAPTURE_RESERVE {
            let (instance, _commit_tx, _recycle_rx, _cmd_rx) = instance_with_rings();
            instances.insert(format!("instance-{index}"), instance);
        }
    }

    let app_state = AppState::default();
    let refusal = crate::block_on_test(create_crumbs(
        "instance-overflow".to_string(),
        &state,
        &app_state,
    ))
    .expect_err("a create at the capture ceiling must refuse");

    assert_eq!(
        refusal,
        format!("the session holds its maximum of {CRUMBS_CAPTURE_RESERVE} live crumbs instances"),
        "the refusal must be the ceiling's own message, not the missing engine's"
    );

    // Nothing was created past the refusal.
    let instances = state
        .instances
        .lock()
        .expect("crumbs state lock should be available");
    assert_eq!(instances.len(), CRUMBS_CAPTURE_RESERVE);
    assert!(!instances.contains_key("instance-overflow"));
}

/// A second create for the same UI/runtime id is refused while the
/// instances guard still owns the first entry. The original registration
/// survives unchanged, so the engine slot, effect-table ledger, capture
/// ledger, and command-side map cannot grow or leak a runtime that
/// destroy no longer reaches.
#[test]
fn create_crumbs_refuses_a_duplicate_id_without_registering_another_runtime() {
    let state = CrumbsState::default();
    let app_state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    {
        *app_state
            .engine
            .lock()
            .expect("engine lock should be available") = Some(engine);
    }

    let instance_id = "duplicate-crumbs";
    crate::block_on_test(create_crumbs(instance_id.to_string(), &state, &app_state))
        .expect("the first create should register its runtime");

    let original_engine_plugin_id = attached_plugin_id(&state, instance_id);
    let registered_engine_plugin_id = pop_create_commands(&mut command_rx);
    assert_eq!(
        registered_engine_plugin_id, original_engine_plugin_id,
        "the map entry must own the engine id carried by the registration command"
    );
    assert!(
        command_rx.pop().is_err(),
        "one successful create must queue exactly the slot and its capture registration"
    );

    let refusal = crate::block_on_test(create_crumbs(instance_id.to_string(), &state, &app_state))
        .expect_err("a duplicate create must be refused");
    assert_eq!(
        refusal,
        format!("Crumbs instance '{instance_id}' already exists")
    );

    assert_eq!(
        state
            .instances
            .lock()
            .expect("crumbs state lock should be available")
            .len(),
        1,
        "the duplicate must not grow the map"
    );
    assert_eq!(
        attached_plugin_id(&state, instance_id),
        original_engine_plugin_id,
        "the duplicate must not overwrite the first runtime entry"
    );

    assert!(
        command_rx.pop().is_err(),
        "the duplicate must not queue another engine/effect registration"
    );

    crate::block_on_test(destroy_crumbs(instance_id.to_string(), &state, &app_state))
        .expect("the original runtime must remain destroyable after the refusal");
    let removed_engine_plugin_id = match command_rx.pop() {
        Ok(daw_engine::scheduler::GraphCommand::RemovePlugin(id)) => id,
        Ok(_) => panic!("destroy must queue the plugin removal command"),
        Err(_) => panic!("destroy must queue one engine removal command"),
    };
    assert_eq!(
        removed_engine_plugin_id, registered_engine_plugin_id,
        "destroy must remove the exact engine id registered by the original create"
    );
    assert!(
        command_rx.pop().is_err(),
        "destroy must queue exactly one engine removal command"
    );
    assert!(
        !state
            .instances
            .lock()
            .expect("crumbs state lock should be available")
            .contains_key(instance_id),
        "destroy must remove the original map entry"
    );
}

/// A destroy takes the instance out of every chain that borrowed it before
/// it retires the runtime.
///
/// The strip splice is what makes this reachable: the instance now sits in
/// a track's chain, and a chain entry naming a retired effect is counted
/// nowhere — `run_device` and `run_generator` both return on a failed
/// effect-table lookup — so it would stand as a silent passthrough until a
/// topology replacement cleared it, and a rolling engine never gets one.
#[test]
fn destroying_a_spliced_instance_releases_its_chain_entries_before_removal() {
    const INSTANCE_ID: &str = "d-spliced-crumbs";

    let state = CrumbsState::default();
    let app_state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(256).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);

    crate::block_on_test(create_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("a create against a running engine attaches the slot");
    let plugin_id = attached_plugin_id(&state, INSTANCE_ID);

    crate::block_on_test(crate::commands::graph::apply_graph_commands(
        serde_json::json!({
            "schemaVersion": 1,
            "commands": [{
                "kind": "create-track-strip",
                "trackId": "pads",
                "name": "Pads",
                "state": { "gain": 0.8, "pan": 0, "muted": false,
                           "soloGated": false, "vcaMultiplier": 1 },
                "devices": [
                    { "id": INSTANCE_ID, "name": "Crumbs", "type": "builtin-crumbs",
                      "bypassed": false, "parameterValues": {} }
                ],
                "honorMuted": true,
                "contributesAudio": true
            }]
        }),
        &app_state,
        &state,
    ))
    .expect("the batch splices the instance onto the strip");

    // Everything up to here is setup; the destroy's own ops are what this
    // test reads.
    while command_rx.pop().is_ok() {}

    crate::block_on_test(destroy_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("the destroy is admitted");

    let mut ops = Vec::new();
    while let Ok(command) = command_rx.pop() {
        ops.push(command);
    }

    let released = ops
        .iter()
        .position(|op| {
            matches!(op, GraphCommand::RemoveTrackDevice { effect_id, .. }
                if *effect_id == plugin_id)
        })
        .expect("the destroy must take the instance off the chain that borrowed it");
    let retired = ops
        .iter()
        .position(|op| matches!(op, GraphCommand::RemovePlugin(id) if *id == plugin_id))
        .expect("the destroy must still retire the runtime");
    assert!(
        released < retired,
        "the chain release has to reach the ring ahead of the retirement, or a callback \
         between the two runs a chain entry whose effect is already gone"
    );
    assert!(
        !ops.iter()
            .any(|op| matches!(op, GraphCommand::RemoveTrackDeviceRetired { .. })),
        "the chain releases the entry; the retirement is the destroy's own, separate op"
    );
}

/// A full scheduler command ring refuses destruction before the runtime
/// ownership ledger is changed. Once capacity is available, the retry must
/// queue the exact original retirement once and only then erase ownership.
#[test]
fn destroy_crumbs_keeps_the_runtime_owned_until_removal_is_admitted() {
    const INSTANCE_ID: &str = "queue-full-destroy-crumbs";

    let state = CrumbsState::default();
    let app_state = AppState::default();
    // Idle create publishes a fence and slot. An explicit sentinel below
    // fills the remaining position without reallocating the channel.
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(3).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);

    crate::block_on_test(create_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("create should fill the scheduler ring");

    let original_engine_plugin_id = attached_plugin_id(&state, INSTANCE_ID);

    {
        let mut engine = app_state.engine.lock().unwrap();
        let engine = engine.as_mut().unwrap();
        engine
            .set_bypass(original_engine_plugin_id, false)
            .expect("the sentinel must fill the final scheduler position");
        assert_eq!(
            engine.set_bypass(original_engine_plugin_id, false),
            Err(daw_engine::CommandError::QueueFull),
            "a second sentinel independently proves admission is full"
        );
    }
    assert_eq!(command_rx.slots(), command_rx.buffer().capacity());

    let refusal = crate::block_on_test(destroy_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect_err("destroy must refuse while scheduler-removal admission is full");
    assert_eq!(refusal, "Audio command queue full");
    assert_eq!(
        attached_plugin_id(&state, INSTANCE_ID),
        original_engine_plugin_id,
        "failed admission must preserve the ownership entry"
    );

    let registered_engine_plugin_id = pop_create_commands(&mut command_rx);
    assert_eq!(registered_engine_plugin_id, original_engine_plugin_id);
    match command_rx.pop() {
        Ok(GraphCommand::SetBypass(id, false)) => assert_eq!(id, original_engine_plugin_id),
        _ => panic!("the saturation sentinel must follow the persistent slot"),
    }
    assert!(
        command_rx.pop().is_err(),
        "failed destroy must not queue a removal command"
    );

    crate::block_on_test(destroy_crumbs(INSTANCE_ID.to_string(), &state, &app_state))
        .expect("destroy should succeed after scheduler capacity is drained");

    let removed_engine_plugin_id = match command_rx.pop() {
        Ok(daw_engine::scheduler::GraphCommand::RemovePlugin(id)) => id,
        Ok(_) => panic!("retry must queue the plugin removal command"),
        Err(_) => panic!("retry must queue one engine removal command"),
    };
    assert_eq!(
        removed_engine_plugin_id, original_engine_plugin_id,
        "retry must remove the exact runtime registered by create"
    );
    assert!(
        command_rx.pop().is_err(),
        "retry must queue exactly one engine removal command"
    );
    assert!(
        !state
            .instances
            .lock()
            .expect("crumbs state lock should be available")
            .contains_key(INSTANCE_ID),
        "ownership entry may disappear only after removal admission succeeds"
    );
}

/// The first create holds the instances mutex while parked on engine
/// registration, observed directly with the `try_lock` probe below, and a
/// second create of the same id is refused rather than registering a
/// second runtime.
#[test]
fn concurrent_duplicate_create_holds_the_instances_lock_through_registration() {
    const INSTANCE_ID: &str = "concurrent-duplicate-crumbs";

    let state = Arc::new(CrumbsState::default());
    let app_state = Arc::new(AppState::default());
    let first_reached_engine_lock = state.observe_next_create_before_engine_lock();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *app_state
        .engine
        .lock()
        .expect("engine lock should be available") = Some(engine);

    // Park the first create at the engine lock. It must retain the
    // instances lock while parked; that is the ownership invariant under
    // test, observed directly with try_lock below.
    let engine_guard = app_state
        .engine
        .lock()
        .expect("engine lock should be available");
    let first_state = Arc::clone(&state);
    let first_app_state = Arc::clone(&app_state);
    let first_create = std::thread::spawn(move || {
        crate::block_on_test(create_crumbs(
            INSTANCE_ID.to_string(),
            &first_state,
            &first_app_state,
        ))
    });
    first_reached_engine_lock
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("first create should reach the engine lock within the bounded wait");
    match state.instances.try_lock() {
        Err(std::sync::TryLockError::WouldBlock) => {}
        Err(std::sync::TryLockError::Poisoned(_)) => {
            panic!("crumbs instances lock must not be poisoned")
        }
        Ok(_) => {
            panic!("the first create must hold the instances lock while blocked on the engine")
        }
    }

    let (second_started_tx, second_started_rx) = std::sync::mpsc::sync_channel(0);
    let second_state = Arc::clone(&state);
    let second_app_state = Arc::clone(&app_state);
    let second_create = std::thread::spawn(move || {
        second_started_tx
            .send(())
            .expect("second-create start receiver should remain alive");
        crate::block_on_test(create_crumbs(
            INSTANCE_ID.to_string(),
            &second_state,
            &second_app_state,
        ))
    });
    second_started_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .expect("second create should start within the bounded wait");

    drop(engine_guard);

    first_create
        .join()
        .expect("first create thread should not panic")
        .expect("the lock-owning first create must succeed");
    let second_refusal = second_create
        .join()
        .expect("second create thread should not panic")
        .expect_err("the concurrent duplicate create must be refused");
    assert_eq!(
        second_refusal,
        format!("Crumbs instance '{INSTANCE_ID}' already exists")
    );

    let registered_engine_plugin_id = pop_create_commands(&mut command_rx);
    assert!(
        command_rx.pop().is_err(),
        "the concurrent creates must queue exactly one create's engine commands"
    );
    assert_eq!(
        state
            .instances
            .lock()
            .expect("crumbs state lock should be available")
            .len(),
        1
    );
    assert_eq!(
        attached_plugin_id(&state, INSTANCE_ID),
        registered_engine_plugin_id,
        "the successful create must own one map entry"
    );
}
