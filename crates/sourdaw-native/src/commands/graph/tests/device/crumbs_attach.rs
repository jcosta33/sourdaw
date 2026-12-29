use crate::commands::graph::live::*;
use crate::commands::graph::registry::*;
use crate::block_on_test;
use crate::commands::crumbs::{self, CrumbsState};
use crate::state::AppState;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use std::collections::HashMap;
use crate::commands::graph::tests::device::{CRUMBS_PLUGIN_ID, attached_crumbs_lookup, crumbs_strip, inserted_chain_kinds, map_crumbs_batch};
use crate::commands::graph::tests::support::{batch, inserted_effect_ids, sample_pool, track_strip};


/// Issue #2265: the engine starts here, on the first batch, so this is the
/// only moment an instance created before it ran can take its slot. The
/// batch that starts the engine attaches it — the panel's sampler becomes
/// audible and recordable on the first play rather than staying dead for
/// the session — and the batch's own application is unaffected.
#[test]
fn the_first_batch_attaches_dormant_crumbs() {
    use crate::host::native_bridge::CrumbsPluginSlot;

    let state = AppState::default();
    let crumbs = CrumbsState::default();
    block_on_test(crumbs::create_crumbs(
        "before-first-play".to_string(),
        &crumbs,
        &state,
    ))
    .expect("a create before the engine runs holds a dormant instance");

    // Filling the slot first is what makes this a capture engine, exactly
    // as the lazy bootstrap's own tests do: the batch reuses this handle
    // rather than opening a device.
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        &state,
        &crumbs,
    ))
    .expect("the batch resolves to a result");
    assert_eq!(
        result["application"], "applied",
        "attaching the sampler is not the batch's business to fail over"
    );

    let mut crumbs_slots = 0;
    while let Ok(command) = command_rx.pop() {
        if let GraphCommand::AddHostedPlugin(_, plugin, _) = command {
            if plugin.as_any().downcast_ref::<CrumbsPluginSlot>().is_some() {
                crumbs_slots += 1;
            }
        }
    }
    assert_eq!(
        crumbs_slots, 1,
        "the batch that started the engine published the dormant instance's slot onto it"
    );
}


/// Issue #3807 (regression): the attach that installs a dormant crumbs
/// slot publishes its own fence, ahead of the batch that triggered it in
/// the same call — the two fences land on the ring attach-first, batch
/// second. The batch's own fence must therefore be numbered one past the
/// attach's, not on top of it. Before the fix, the attach never called
/// `record_fenced_batch`, so this batch's fence collided with the
/// attach's un-numbered one and reported 1 instead of 2.
#[test]
fn a_crumbs_attach_fence_counts_toward_the_batch_it_precedes() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    block_on_test(crumbs::create_crumbs(
        "before-first-play-fence-count".to_string(),
        &crumbs,
        &state,
    ))
    .expect("a create before the engine runs holds a dormant instance");

    // Filling the slot first is what makes this a capture engine, exactly
    // as the lazy bootstrap's own tests do: the batch reuses this handle
    // rather than opening a device.
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        &state,
        &crumbs,
    ))
    .expect("the batch resolves to a result");

    assert_eq!(
        result["admittedBatch"].as_u64(),
        Some(2),
        "the dormant crumbs attach fences the ring once before this batch's own fence"
    );
    assert_eq!(
        state
            .graph
            .lock()
            .expect("the registry is readable")
            .fenced_batches(),
        2,
        "the registry's own counter must agree with the reported fence"
    );
}


/// The splice itself. The device takes the instance's own engine plugin id
/// — nothing is registered and nothing is allocated — and it joins the
/// chain as a generator, because a sampler feeds its strip rather than
/// processing it.
///
/// Before this, `register_crumbs_slot` homed the instance on the master
/// insert chain, so the pads sounded outside the track's fader, pan, mute,
/// inserts and sends.
#[test]
fn a_crumbs_device_splices_the_attached_instance_as_a_strip_generator() {
    let mut registry = GraphRegistry::default();
    let mapped = map_crumbs_batch(
        &batch(crumbs_strip(true, false, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &attached_crumbs_lookup(),
    )
    .expect("an attached Crumbs instance splices onto a sounding strip");

    assert_eq!(mapped.reports[0].device_ids, vec!["d-crumbs".to_string()]);
    assert_eq!(inserted_effect_ids(&mapped.ops), vec![CRUMBS_PLUGIN_ID]);
    assert_eq!(
        inserted_chain_kinds(&mapped.ops),
        vec![DeviceKind::Generator],
        "spliced as an effect the sampler would process the strip instead of feeding it"
    );
    assert!(
        !mapped.ops.iter().any(|op| matches!(
            op,
            GraphCommand::AddPlugin(..)
                | GraphCommand::AddHostedPlugin(..)
                | GraphCommand::AddDetachedEffect(..)
        )),
        "the instance is borrowed, never registered a second time"
    );
    let entry = registry
        .devices
        .get("d-crumbs")
        .expect("the splice registers the device");
    assert_eq!(entry.origin, DeviceOrigin::Crumbs);
    assert!(
        entry.builtin().is_none(),
        "the entry has to read engine-owned, or the release, stamped-write and \
         parameter-vocabulary laws all fall to the built-in side"
    );
    // The registry never allocated for it, so the next built device still
    // takes the first graph effect id.
    assert_eq!(registry.next_effect_id, FIRST_GRAPH_EFFECT_ID);
}


/// A Crumbs device whose instance the engine does not hold takes the
/// degradation law every unbound device takes: a strip the mix is short of
/// refuses the batch whole, a silent one drops the device and reports the
/// gap.
///
/// The reason names the device and says what is missing, because a caller
/// that reads "no native realisation" would go looking for a body the
/// engine does have.
#[test]
fn a_crumbs_device_with_no_attached_instance_refuses_a_contributing_strip_and_degrades_a_silent_one(
) {
    const UNATTACHED: &str = "device 'd-crumbs' is a Crumbs sampler whose native instance is \
                              not attached to the engine";

    let refusal = map_crumbs_batch(
        &batch(crumbs_strip(true, false, json!({}))),
        &mut GraphRegistry::default(),
        &sample_pool(),
        48_000.0,
        &HashMap::new(),
    )
    .expect_err("a sounding strip is short of the sampler, so the batch refuses whole");
    assert!(
        refusal.contains(UNATTACHED),
        "the refusal must name the device and what is missing, got: {refusal}"
    );

    let mut registry = GraphRegistry::default();
    let degraded = map_crumbs_batch(
        &batch(crumbs_strip(false, false, json!({}))),
        &mut registry,
        &sample_pool(),
        48_000.0,
        &HashMap::new(),
    )
    .expect("a silent strip degrades the sampler rather than refusing the batch");
    assert_eq!(
        degraded.reports[0].device_ids,
        Vec::<String>::new(),
        "the report is an observation: the degraded device is visibly absent"
    );
    assert!(inserted_effect_ids(&degraded.ops).is_empty());
    assert!(!registry.devices.contains_key("d-crumbs"));
}


/// An instance this very batch took over binds in this very batch.
///
/// The attach runs ahead of the lookup `map_batch` is handed, so the
/// sampler a musician created before the engine started is audible on the
/// first batch that starts it — rather than silent for one batch and then
/// spliced by the next. The applied payload names the instance, which is
/// what corrects the `attached: false` its create reported.
#[test]
fn a_dormant_crumbs_instance_binds_in_the_batch_that_attaches_it() {
    use crate::host::native_bridge::CrumbsPluginSlot;

    let state = AppState::default();
    let crumbs = CrumbsState::default();
    block_on_test(crumbs::create_crumbs(
        "d-crumbs".to_string(),
        &crumbs,
        &state,
    ))
    .expect("a create before the engine runs holds a dormant instance");

    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(256).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": crumbs_strip(true, false, json!({})) }),
        &state,
        &crumbs,
    ))
    .expect("the batch resolves to a result");

    assert_eq!(
        result["application"], "applied",
        "the sounding strip would have refused had the sampler still been unattached"
    );
    assert_eq!(
        result["attachedCrumbs"],
        json!([{ "instanceId": "d-crumbs" }]),
        "the batch reports the instance it took over"
    );

    let mut attached_plugin_id = None;
    let mut spliced = Vec::new();
    while let Ok(command) = command_rx.pop() {
        match command {
            GraphCommand::AddHostedPlugin(id, plugin, _) => {
                if plugin.as_any().downcast_ref::<CrumbsPluginSlot>().is_some() {
                    attached_plugin_id = Some(id);
                }
            }
            GraphCommand::InsertTrackDevice { entry, .. } => spliced.push(entry),
            _ => {}
        }
    }

    let attached_plugin_id = attached_plugin_id.expect("the batch attached the dormant slot");
    assert_eq!(spliced.len(), 1, "the strip holds exactly the one device");
    assert_eq!(
        spliced[0].effect_id, attached_plugin_id,
        "the splice borrows the very id the attach registered in this same batch"
    );
    assert_eq!(spliced[0].kind, DeviceKind::Generator);
}


/// And a call that refuses its batch after the attach still reports it.
///
/// The attach has to precede `map_batch` for the binding above, so by the
/// time a mapping refusal is decided the instance is engine-owned and out
/// of the dormant set: no later batch will ever name it, `create_crumbs`
/// already answered `attached: false`, and no event follows. Silence here
/// would leave the caller refusing its own Crumbs strip for the engine's
/// whole life.
#[test]
fn a_batch_refused_after_a_dormant_crumbs_attach_still_reports_the_attach() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    block_on_test(crumbs::create_crumbs(
        "d-crumbs".to_string(),
        &crumbs,
        &state,
    ))
    .expect("a create before the engine runs holds a dormant instance");

    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(256).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    // Refused by the mapping, which runs after the attach: the batch names
    // a track no strip ever created.
    let rejected = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [
            { "kind": "set-track-output", "trackId": "missing",
              "target": { "kind": "master" } }
        ] }),
        &state,
        &crumbs,
    ))
    .expect("a refusal resolves to a result");

    assert_eq!(rejected["acceptance"], "rejected");
    assert_eq!(
        rejected["attachedCrumbs"],
        json!([{ "instanceId": "d-crumbs" }]),
        "the refusal names the instance it attached on the way: {rejected:?}"
    );
    assert!(
        !crumbs::attached_crumbs_instances(&crumbs).is_empty(),
        "and the instance really is attached, so no later batch would report it"
    );
}


/// And every batch names the instances it finds the engine already
/// holding, not just the ones its own pass attached.
///
/// A graph repair rebuilds the topology without releasing the engine, and
/// empties its own mirror on the way
/// (`src/modules/Transport/useCases/repairRuntimeGraphFromProject.ts`). No
/// attach can correct that: every slot is already `Attached`, so the pass
/// finds nothing to take. Reporting only the pass would leave the mirror
/// empty for the rest of the session, with every Crumbs strip falling back
/// to Web Audio on every later play.
#[test]
fn a_batch_that_splices_an_instance_it_finds_attached_reports_it_again() {
    let state = AppState::default();
    let crumbs = CrumbsState::default();
    block_on_test(crumbs::create_crumbs(
        "d-crumbs".to_string(),
        &crumbs,
        &state,
    ))
    .expect("a create before the engine runs holds a dormant instance");

    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(256).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let attaching = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": crumbs_strip(true, false, json!({})) }),
        &state,
        &crumbs,
    ))
    .expect("the batch resolves to a result");
    assert_eq!(attaching["application"], "applied");
    assert_eq!(
        attaching["attachedCrumbs"],
        json!([{ "instanceId": "d-crumbs" }]),
        "the batch that attached it names it"
    );

    // The rebuild a repair performs: the whole topology replaced, over an
    // engine that was never released and an instance that is still
    // `Attached`.
    let rebuilding = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "replaceTopology": true,
                "commands": crumbs_strip(true, false, json!({})) }),
        &state,
        &crumbs,
    ))
    .expect("the rebuild resolves to a result");

    assert_eq!(rebuilding["application"], "applied");
    assert_eq!(
        rebuilding["attachedCrumbs"],
        json!([{ "instanceId": "d-crumbs" }]),
        "the rebuild attached nothing, so only what it found can refill the mirror: \
         {rebuilding:?}"
    );
}


/// And a strip the mix does not carry still names the instance the engine
/// holds.
///
/// This is the pair of rules the repair refill actually runs on, because
/// every strip in a rebuild that follows a repair can be non-contributing:
/// the device is left off the chain (nothing may sound it twice) *and* the
/// instance is named all the same (nothing else will refill the caller's
/// mirror). Recording the hit only for a device that reaches the chain, or
/// omitting the strip before the lookup runs, would leave the report empty
/// exactly when it is the only thing that can answer.
#[test]
fn a_strip_the_mix_does_not_carry_still_names_the_instance_the_engine_holds() {
    use crate::host::native_bridge::CrumbsPluginSlot;

    let state = AppState::default();
    let crumbs = CrumbsState::default();
    block_on_test(crumbs::create_crumbs(
        "d-crumbs".to_string(),
        &crumbs,
        &state,
    ))
    .expect("a create before the engine runs holds a dormant instance");

    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(256).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let attaching = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": crumbs_strip(true, false, json!({})) }),
        &state,
        &crumbs,
    ))
    .expect("the batch resolves to a result");
    assert_eq!(attaching["application"], "applied");

    let mut attached_plugin_id = None;
    while let Ok(command) = command_rx.pop() {
        if let GraphCommand::AddHostedPlugin(id, plugin, _) = command {
            if plugin.as_any().downcast_ref::<CrumbsPluginSlot>().is_some() {
                attached_plugin_id = Some(id);
            }
        }
    }
    let attached_plugin_id = attached_plugin_id.expect("the first batch attached the instance");

    // The rebuild, with the strip left on Web Audio: the instance is
    // `Attached` and no pass can attach it again.
    let rebuilt = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "replaceTopology": true,
                "commands": crumbs_strip(false, false, json!({})) }),
        &state,
        &crumbs,
    ))
    .expect("the rebuild resolves to a result");

    assert_eq!(rebuilt["application"], "applied");
    assert_eq!(
        rebuilt["reports"][0]["deviceIds"],
        json!([]),
        "a strip the mix does not carry reports the sampler as absent: {rebuilt:?}"
    );
    assert_eq!(
        rebuilt["attachedCrumbs"],
        json!([{ "instanceId": "d-crumbs" }]),
        "and names it all the same, because nothing else refills the mirror: {rebuilt:?}"
    );

    let mut spliced = Vec::new();
    let mut bypasses = Vec::new();
    while let Ok(command) = command_rx.pop() {
        match command {
            GraphCommand::InsertTrackDevice { entry, .. } => spliced.push(entry.effect_id),
            GraphCommand::SetBypass(effect_id, bypassed) => bypasses.push((effect_id, bypassed)),
            _ => {}
        }
    }
    assert!(
        !spliced.contains(&attached_plugin_id),
        "the omitted device must reach no chain: {spliced:?}"
    );
    assert!(
        !bypasses.iter().any(|(id, _)| *id == attached_plugin_id),
        "and no write may address it at that id either: {bypasses:?}"
    );
}
