use crate::commands::graph::live::*;
use crate::block_on_test;
use crate::commands::crumbs::CrumbsState;
use crate::commands::plugins::serialize_against_exclusive_gate_holds;
use crate::state::AppState;
use daw_engine::scheduler::GraphCommand;
use daw_engine::timeline::DeviceKind;
use serde_json::json;
use serde_json::Value;
use crate::commands::graph::tests::support::{strip_state, track_strip};


/// A dormant hosted-plugin record, parked exactly as a load with no engine
/// parks one.
///
/// The instance id has to be unique across the tests that call this: the
/// per-instance lifecycle gates are process-global, keyed by id, and two
/// tests sharing one id contend for the same gate however separate their
/// `AppState`s are.
fn park_dormant_plugin(state: &AppState, instance_id: &str) {
    let wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
        "Dormant Fixture",
        vec![],
        false,
    );
    state.plugins.lock().expect("plugins lock").insert(
        instance_id.to_string(),
        crate::state::PluginInstanceData::dormant_fixture(wrapper.into()),
    );
}


/// A dormant record whose runtime never activated — a plugin whose
/// `activate` failed at load, parked all the same.
///
/// Its refusal lands *inside* the registration, past the ergonomic ceiling
/// check and past the removal from the command-owned store, which is the
/// only route to the re-parking branch.
fn park_unactivated_dormant_plugin(state: &AppState, instance_id: &str) {
    let mut wrapper = daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture(
        "Unactivated Fixture",
        vec![],
        false,
    );
    wrapper.deactivate_engine_owned_command_fixture();
    state.plugins.lock().expect("plugins lock").insert(
        instance_id.to_string(),
        crate::state::PluginInstanceData::dormant_fixture(wrapper.into()),
    );
}


/// Leave the session with no room for another engine-owned instance, so the
/// next attach is refused by the session ceiling rather than by anything
/// about the instance itself.
fn fill_hosted_plugin_reserve(state: &AppState) {
    let mut engine_plugins = state.engine_plugins.lock().expect("engine_plugins lock");
    for slot in 0..daw_engine::scheduler::HOSTED_PLUGIN_RESERVE {
        let runtime: daw_plugin_host::HostedRuntime =
            daw_plugin_host::ClapWrapper::new_engine_owned_command_fixture("Filler", vec![], false)
                .into();
        let parameter_events = daw_plugin_host::AudioPlugin::parameter_event_queue(&runtime);
        engine_plugins.insert(
            format!("filler-{slot}"),
            crate::state::EnginePluginInstanceData {
                engine_plugin_id: slot,
                runtime: std::sync::Arc::new(crate::host::native_bridge::SharedHostedPlugin::new(
                    runtime,
                )),
                name: "Filler".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
    }
}


/// The same moment as the crumbs slot above, for a hosted plugin. A plugin
/// loaded before the first Play is parked command-side with no engine
/// plugin id, and nothing used to move it out again: the relay answered
/// "No engine plugin for instance" for the rest of the session and the
/// device passed silence. The caller is told, because its own load reported
/// no engine and no later event corrects that.
#[test]
fn the_first_batch_attaches_dormant_plugins_and_reports_them() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    park_dormant_plugin(&state, "attached-on-first-play");

    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");

    assert_eq!(
        result["application"], "applied",
        "attaching the plugin is not the batch's business to fail over"
    );
    assert!(
        state.plugins.lock().expect("plugins lock").is_empty(),
        "an attached instance leaves the command-owned store"
    );
    assert!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key("attached-on-first-play"),
        "the batch that started the engine handed it the dormant instance"
    );
    let attached = result["attachedPlugins"]
        .as_array()
        .expect("an applied batch always carries the list");
    assert_eq!(attached.len(), 1, "got: {attached:?}");
    assert_eq!(attached[0]["instanceId"], "attached-on-first-play");
    assert_eq!(
        attached[0].as_object().expect("an object").len(),
        1,
        "the instance id is the whole payload: {:?}",
        attached[0]
    );
}


/// The lag the binding lookup is read with, made visible.
///
/// A plugin loaded before the first Play is attached by that batch, but the
/// attach runs *after* the fence — only an applied payload can report one —
/// so the lookup this batch mapped against did not hold the instance yet and
/// its device degrades. The next batch binds it. This is the whole of the
/// cost, and the producer resends its topology on every play, so a device
/// that missed here is spliced one play later rather than never.
#[test]
fn a_plugin_attached_by_a_batch_binds_on_the_next_one() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    park_dormant_plugin(&state, "bound-on-the-second-batch");

    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    // A silent strip, so the unbound first batch degrades the device rather
    // than refusing the batch that is about to attach the instance.
    let topology = || {
        json!({ "schemaVersion": 1, "replaceTopology": true, "commands": [{
            "kind": "create-track-strip",
            "trackId": "lead",
            "name": "Lead",
            "state": strip_state(1.0),
            "devices": [
                { "id": "d-plugin", "name": "Pro-Q", "type": "plugin", "bypassed": false,
                  "parameterValues": {},
                  "externalPluginId": "com.fabfilter.proq",
                  "externalInstanceId": "bound-on-the-second-batch" }
            ],
            "honorMuted": true,
            "contributesAudio": false
        }] })
    };

    let first = block_on_test(apply_graph_commands(
        topology(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(first["application"], "applied");
    assert_eq!(
        first["reports"][0]["deviceIds"],
        json!([]),
        "the instance was not engine-owned yet when this batch was mapped"
    );
    assert_eq!(
        first["attachedPlugins"][0]["instanceId"], "bound-on-the-second-batch",
        "and this is the batch that attached it"
    );

    let second = block_on_test(apply_graph_commands(
        topology(),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the second batch resolves to a result");
    assert_eq!(second["application"], "applied");
    assert_eq!(
        second["reports"][0]["deviceIds"],
        json!(["d-plugin"]),
        "the next batch reads the instance and splices it into the chain"
    );
}


/// A refusal is the instance's to carry, never the batch's. The instance
/// stays dormant with its runtime intact — the next batch tries again — and
/// the caller is told that nothing was attached rather than told a plugin
/// is processing audio when it is not.
#[test]
fn a_refused_attach_leaves_the_instance_dormant_and_the_batch_applied() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    fill_hosted_plugin_reserve(&state);
    park_dormant_plugin(&state, "refused-on-first-play");

    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");

    assert_eq!(
        result["application"], "applied",
        "a refused attach must not fail the batch"
    );
    assert_eq!(
        result["attachedPlugins"],
        json!([]),
        "nothing was attached, and the caller must not be told otherwise"
    );
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock")
            .contains_key("refused-on-first-play"),
        "a refused instance stays dormant, runtime and all, for the next batch"
    );
}


/// A batch the engine never took must not take a plugin either. The attach
/// hands the instance to the engine and removes it from the command-owned
/// store, and only an applied result carries `attachedPlugins` — so an
/// attach that ran before the batch was decided would leave a rejected
/// caller with a plugin that is engine-owned and rendering here, still
/// pending and degraded there, and absent from every later batch's answer.
#[test]
fn a_rejected_batch_leaves_a_dormant_plugin_for_the_next_one() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    park_dormant_plugin(&state, "attached-after-a-refused-batch");

    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    // Refused by the mapping, with the engine already running: the batch
    // names a track no strip ever created.
    let rejected = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [
            { "kind": "set-track-output", "trackId": "missing",
              "target": { "kind": "master" } }
        ] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("a refusal resolves to a result");

    assert_eq!(rejected["acceptance"], "rejected");
    assert!(
        rejected.get("attachedPlugins").is_none(),
        "only an applied batch answers about attachments: {rejected:?}"
    );
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock")
            .contains_key("attached-after-a-refused-batch"),
        "a batch that applied nothing must leave the instance dormant"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key("attached-after-a-refused-batch"),
        "and must not have handed it to the engine on the way"
    );

    let applied = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");

    assert_eq!(applied["application"], "applied");
    let attached = applied["attachedPlugins"]
        .as_array()
        .expect("an applied batch always carries the list");
    assert_eq!(attached.len(), 1, "got: {attached:?}");
    assert_eq!(attached[0]["instanceId"], "attached-after-a-refused-batch");
    assert!(
        state.plugins.lock().expect("plugins lock").is_empty(),
        "the batch that applied is the one that took the instance"
    );
}


/// A batch big enough to resize the command ring must still leave room for
/// the attach it is about to make.
///
/// `send_graph_batch` provisions exactly fence plus body and then fills every
/// slot, so on a ring it sized the following single push is refused as
/// "queue full" whatever it is. In production that is the 256-slot boot ring
/// and a project of some sixty tracks on its first Play; here the ring is
/// small and the batch modest, because the arithmetic that breaks is
/// `capacity == needed`, not the size either of them happens to be. The
/// plugin this whole path exists to unmute would go silent on exactly the
/// sessions large enough to notice.
#[test]
fn a_batch_that_fills_the_command_ring_still_attaches_its_dormant_plugin() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    park_dormant_plugin(&state, "attached-behind-a-full-batch");

    // Smaller than the batch below, so that batch is the one that sizes the
    // ring it then fills.
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let commands: Vec<Value> = (0..64)
        .map(|index| track_strip(&format!("t{index}")))
        .collect();
    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": commands }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");

    assert_eq!(result["application"], "applied", "got: {result:?}");
    let attached = result["attachedPlugins"]
        .as_array()
        .expect("an applied batch always carries the list");
    assert_eq!(
        attached.len(),
        1,
        "the ring the batch sized must have held a slot for the attach: {attached:?}"
    );
    assert_eq!(attached[0]["instanceId"], "attached-behind-a-full-batch");
    assert!(
        state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key("attached-behind-a-full-batch"),
        "and the engine must actually hold it"
    );
}


/// A batch with nothing parked reserves nothing, and so publishes onto the
/// ring it was handed rather than onto a replacement.
///
/// The reservation is the attach's, and a session with no dormant instance
/// has no attach to make. Reserving a fixed population instead would make
/// every start sequence provision a new channel — `startNativeLiveGraphSession`
/// sends its topology and its roll back to back, so that is two allocations,
/// two fence swaps and two audio-thread adoptions per Play, under the engine
/// and graph locks, for plugins that are not there. The consumer this test
/// holds is the one the engine was built with: a provisioned batch lands on
/// its replacement and this one drains nothing.
#[test]
fn a_batch_with_nothing_parked_publishes_onto_the_ring_it_was_given() {
    let state = AppState::default();
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let commands: Vec<Value> = (0..8)
        .map(|index| track_strip(&format!("t{index}")))
        .collect();
    let sent = commands.len();
    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": commands }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");

    assert_eq!(result["application"], "applied", "got: {result:?}");
    assert!(
        state.plugins.lock().expect("plugins lock").is_empty(),
        "the reservation under test is the one a session with no dormant \
         instance makes"
    );

    let mut drained = 0;
    let mut fences = 0;
    while let Ok(command) = command_rx.pop() {
        drained += 1;
        if matches!(command, GraphCommand::BeginBatch { .. }) {
            fences += 1;
        }
    }
    assert_eq!(
        fences, 1,
        "the fence must reach the ring the engine was built with"
    );
    assert!(
        drained > sent,
        "and the batch's own commands with it: {drained} drained behind one \
         fence, for {sent} commands sent"
    );
}


/// The refusal that arrives after the instance has left the command-owned
/// store. The runtime comes back out of the registration and the instance is
/// parked again, so the next batch tries it once more — the alternative is
/// an instance that exists in neither map, with a device in the rack and
/// nothing behind it.
///
/// Distinct from the ceiling refusal above, which is decided before the
/// removal and never reaches this branch at all.
#[test]
fn an_instance_refused_after_it_leaves_the_store_is_parked_again() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    park_unactivated_dormant_plugin(&state, "reparked-on-first-play");

    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let result = block_on_test(apply_graph_commands(
        json!({ "schemaVersion": 1, "commands": [track_strip("t1")] }),
        &state,
        &CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");

    assert_eq!(
        result["application"], "applied",
        "a refused attach must not fail the batch"
    );
    assert_eq!(
        result["attachedPlugins"],
        json!([]),
        "nothing was attached, and the caller must not be told otherwise"
    );
    assert!(
        state
            .plugins
            .lock()
            .expect("plugins lock")
            .contains_key("reparked-on-first-play"),
        "the instance is parked again, runtime and all, for the next batch"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock")
            .contains_key("reparked-on-first-play"),
        "and the engine holds no record of the registration it refused"
    );
}
