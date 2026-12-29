use crate::commands::graph::device::*;
use crate::commands::graph::live::*;
use crate::commands::graph::offline::*;
use crate::commands::graph::probe::*;
use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::graph_refusals::GraphRefusal;
use crate::commands::levain::LevainBankStore;
use crate::state::{AppState, TimelineSamplePool};
use daw_engine::scheduler::{GrandBoulePreviewEvent, GraphCommand};
use serde_json::json;
use serde_json::Value;
use crate::commands::graph::tests::support::{batch, registered_effect_ids, strip_with_device, track_strip};


#[test]
fn grand_boule_preview_targets_the_admitted_effect_across_same_id_replacement() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let (engine, mut command_rx, _adoption) =
        daw_engine::engine_handle_for_command_capture(128).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    let apply = |commands| {
        block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": commands }),
            &state,
            &crumbs,
        ))
        .unwrap()
    };
    let topology = strip_with_device("piano", "grand-boule", json!({}));
    let first = apply(topology.clone());
    assert_eq!(first["application"], "applied");
    let first_target = &first["reports"][0]["grandBoulePreviewTargets"][0];
    assert_eq!(first_target["deviceId"], "piano");
    let first_generation = first_target["generation"].as_str().unwrap();
    let mut first_ops = Vec::new();
    while let Ok(op) = command_rx.pop() {
        first_ops.push(op);
    }
    let first_effect = registered_effect_ids(&first_ops)[0];
    drop(first_ops);

    let with_insert = apply(json!([{
        "kind": "insert-device", "trackId": "t1", "index": 1,
        "device": { "id": "limiter", "type": "crust" }
    }]));
    assert_eq!(with_insert["application"], "applied");
    assert_eq!(
        with_insert["reports"][0]["grandBoulePreviewTargets"],
        json!([first_target])
    );
    while command_rx.pop().is_ok() {}

    let attack = |generation: &str| {
        json!({
            "kind": "start-grand-boule-preview", "trackId": "t1", "deviceId": "piano",
            "generation": generation, "strikeId": 9, "note": 60, "velocity": 0.375
        })
    };
    let release = |generation: &str| {
        json!({
            "kind": "release-grand-boule-preview", "trackId": "t1", "deviceId": "piano",
            "generation": generation, "strikeId": 9
        })
    };
    let remove = json!({ "kind": "remove-device", "trackId": "t1", "deviceId": "piano" });
    let result = apply(json!([attack(first_generation), remove]));
    assert_eq!(result["acceptance"], "rejected");
    assert!(
        command_rx.pop().is_err(),
        "the target must survive its own batch"
    );

    let result = apply(json!([attack(first_generation)]));
    assert_eq!(result["application"], "applied");
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::BeginBatch { commands: 1 })
    ));
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::SendGrandBoulePreview(
            id, GrandBoulePreviewEvent::Attack { strike_id, note: 60, velocity }
        )) if id == first_effect && strike_id.get() == 9 && velocity == 0.375
    ));

    let replacement = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "replaceTopology": true, "commands": topology }),
        &state,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(replacement["application"], "applied");
    let target = &replacement["reports"][0]["grandBoulePreviewTargets"][0];
    assert_eq!(target["deviceId"], "piano");
    let generation = target["generation"].as_str().unwrap();
    assert_ne!(generation, first_generation);
    let mut replacement_ops = Vec::new();
    while let Ok(op) = command_rx.pop() {
        replacement_ops.push(op);
    }
    let effect = registered_effect_ids(&replacement_ops)[0];
    assert_ne!(effect, first_effect);
    drop(replacement_ops);

    let result = apply(json!([attack(generation)]));
    assert_eq!(result["application"], "applied");
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::BeginBatch { commands: 1 })
    ));
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::SendGrandBoulePreview(
            id, GrandBoulePreviewEvent::Attack { strike_id, note: 60, velocity }
        )) if id == effect && strike_id.get() == 9 && velocity == 0.375
    ));

    let result = apply(json!([release(first_generation)]));
    assert_eq!(result["acceptance"], "rejected");
    assert_eq!(
        result["reason"],
        "Grand Boule preview target generation is stale"
    );
    assert!(
        command_rx.pop().is_err(),
        "an old release must not reach the replacement"
    );

    let result = apply(json!([release(generation)]));
    assert_eq!(result["application"], "applied");
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::BeginBatch { commands: 1 })
    ));
    assert!(matches!(
        command_rx.pop(),
        Ok(GraphCommand::SendGrandBoulePreview(
            id, GrandBoulePreviewEvent::Release { strike_id }
        )) if id == effect && strike_id.get() == 9
    ));
    assert!(command_rx.pop().is_err());
}


#[test]
fn grand_boule_preview_refuses_wrong_addresses_invalid_strikes_and_offline_commands() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    let (engine, mut command_rx, _adoption) =
        daw_engine::engine_handle_for_command_capture(128).unwrap();
    *state.engine.lock().unwrap() = Some(engine);
    let apply = |commands| {
        block_on_test(apply_graph_commands(
            json!({ "schemaVersion": 1, "commands": commands }),
            &state,
            &crumbs,
        ))
        .unwrap()
    };
    let mut topology = strip_with_device("piano", "grand-boule", json!({}));
    topology[0]["devices"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "id": "synth", "type": "fermenter" }));
    topology.as_array_mut().unwrap().push(track_strip("t2"));
    let created = apply(topology.clone());
    assert_eq!(created["application"], "applied");
    let targets = created["reports"][0]["grandBoulePreviewTargets"]
        .as_array()
        .unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0]["deviceId"], "piano");
    assert!(created["reports"][1]
        .get("grandBoulePreviewTargets")
        .is_none());
    let generation = targets[0]["generation"].as_str().unwrap();
    while command_rx.pop().is_ok() {}

    let attack = json!({
        "kind": "start-grand-boule-preview", "trackId": "t1", "deviceId": "piano",
        "generation": generation, "strikeId": 9, "note": 60, "velocity": 0.375
    });
    for (field, invalid) in [
        ("trackId", json!("t2")),
        ("deviceId", json!("synth")),
        ("strikeId", json!(0)),
        ("strikeId", json!(u64::from(u32::MAX) + 1)),
        ("note", json!(20)),
        ("note", json!(109)),
        ("velocity", json!(0)),
        ("velocity", json!(1.000000001)),
        ("velocity", Value::Null),
    ] {
        let mut invalid_attack = attack.clone();
        invalid_attack[field] = invalid;
        let result = apply(json!([invalid_attack]));
        assert_eq!(
            result["acceptance"], "rejected",
            "accepted {invalid_attack}"
        );
        assert!(
            command_rx.pop().is_err(),
            "rejected {field} reached the engine"
        );
    }

    let offline = block_on_test(map_graph_batch(
        json!([]),
        json!({ "schemaVersion": 1, "commands": topology }),
        48_000.0,
        None,
        &state,
    ))
    .unwrap();
    assert_eq!(offline["application"], "applied");
    assert!(offline["reports"][0]
        .get("grandBoulePreviewTargets")
        .is_none());
    let rejected = block_on_test(map_graph_batch(
        topology.clone(),
        json!({ "schemaVersion": 1, "commands": [attack] }),
        48_000.0,
        None,
        &state,
    ))
    .unwrap();
    assert_eq!(rejected["acceptance"], "rejected");
    assert_eq!(rejected["reason"], "Grand Boule preview is live-only");

    topology.as_array_mut().unwrap().push(attack.clone());
    let mut hosted = HostedInstances::offline(&state).unwrap();
    let refused = map_offline_batch(
        &batch(topology),
        &TimelineSamplePool::default(),
        &mut LevainBankStore::default(),
        48_000.0,
        &mut hosted,
    );
    assert!(matches!(refused, Err(GraphRefusal::PreviewLiveOnly)));
    assert!(
        matches!(refused, Err(reason) if reason.to_string() == "Grand Boule preview is live-only")
    );
    assert!(command_rx.pop().is_err());

    let empty = AppState::default();
    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [attack] }),
        &empty,
        &crumbs,
    ))
    .unwrap();
    assert_eq!(result["acceptance"], "rejected");
    assert_eq!(
        result["reason"],
        "Grand Boule preview target is not on the requested strip"
    );
    assert!(empty.engine.lock().unwrap().is_none());
}
