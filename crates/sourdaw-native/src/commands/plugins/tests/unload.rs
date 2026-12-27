use super::super::*;
use super::support::runtime::*;
use crate::commands::graph;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::testing::DedicatedUiWindowHost;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use crate::state::EnginePluginInstanceData;
use crate::state::PluginInstanceData;
use daw_core::PluginInstanceId;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;
use std::time::Duration;

#[test]
fn bulk_unload_waits_for_inflight_load_or_unload_access() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    crate::block_on_test(async {
        let state = AppState::default();
        let _runtime_operation = PLUGIN_RUNTIME_GATE.read().await;
        let blocked = tokio::time::timeout(
            Duration::from_millis(10),
            unload_all_plugin_runtimes(None, &state),
        )
        .await;
        assert!(blocked.is_err());
    });
}

#[test]
fn unload_preserves_failed_engine_owner_and_cleans_command_owner() {
    let _hint_guard = crate::host::hint_test_support::guard();
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "active-instance", vec![1, 2, 3]);
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Command Fixture", vec![], true);
    let instance = PluginInstanceData::dormant_fixture(HostedRuntime::from(wrapper));
    state
        .plugins
        .lock()
        .expect("plugins lock")
        .insert("command-instance".into(), instance);
    state
        .plugin_windows
        .lock()
        .expect("plugin_windows lock")
        .insert("command-instance".into(), "command-window".into());
    let unload_all = crate::block_on_test(unload_all_plugin_runtimes(None, &state));
    let unload_all = unload_all.expect("bulk inventory should complete");
    assert_eq!(unload_all.unloaded_instance_ids, ["command-instance"]);
    assert_eq!(unload_all.errors, ["Native engine not running"]);
    let windows = state.plugin_windows.lock().expect("plugin_windows lock");
    assert!(windows.is_empty());
}

/// Removing a device while its editor is open closes that editor, and the
/// close is the same thread-affine lifecycle a GUI command runs: it reaches
/// VST3 `removed` and CLAP `gui.destroy`. An unload that ran it on the
/// executor's worker un-parents an `NSView` off the main thread, which on
/// macOS is a crash rather than a mistake — and no GUI command is involved,
/// so nothing in `plugin_gui` covers this path.
#[test]
fn unloading_an_instance_closes_its_editor_on_the_shell_thread() {
    let state = AppState::default();
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Command Fixture", vec![], true);
    let gui_threads = wrapper
        .engine_owned_command_fixture_gui_threads()
        .expect("the command fixture records its editor lifecycle threads");
    state.plugins.lock().expect("plugins lock").insert(
        "command-instance".into(),
        PluginInstanceData::dormant_fixture(HostedRuntime::from(wrapper)),
    );
    let windows = DedicatedUiWindowHost::start();

    crate::block_on_test(unload_plugin(
        Some(PluginInstanceId("command-instance".to_string())),
        &windows,
        &state,
    ))
    .expect("the instance should unload");

    assert_eq!(
        gui_threads.lock().expect("gui thread log").clone(),
        [windows.thread_id],
        "the editor close an unload performs must run on the shell's thread"
    );
    assert_ne!(
        windows.thread_id,
        std::thread::current().id(),
        "the fake shell thread must not be this one, or this test proves nothing"
    );
}

#[test]
fn keyed_unload_is_idempotent_after_the_instance_is_already_absent() {
    let state = AppState::default();
    let wrapper = ClapWrapper::new_engine_owned_command_fixture("Command Fixture", vec![], true);
    state.plugins.lock().expect("plugins lock").insert(
        "command-instance".into(),
        PluginInstanceData::dormant_fixture(HostedRuntime::from(wrapper)),
    );

    let first = crate::block_on_test(unload_plugin_runtime("command-instance", None, &state));
    let retry = crate::block_on_test(unload_plugin_runtime("command-instance", None, &state));

    assert_eq!(first.map_err(|error| error.to_string()), Ok(Vec::new()));
    assert_eq!(retry.map_err(|error| error.to_string()), Ok(Vec::new()));
    assert!(!state
        .plugins
        .lock()
        .expect("plugins lock")
        .contains_key("command-instance"));
}

/// The unload-relevant commands the engine received, in ring order.
///
/// `GraphCommand` carries whole clips and has no `Debug`, so the shape is
/// reduced to names, and the fence beside them is dropped: what these
/// cases are about is which of the two arrived first.
fn released_then_retired(
    commands: &mut rtrb::Consumer<daw_engine::scheduler::GraphCommand>,
) -> Vec<&'static str> {
    let mut order = Vec::new();
    while let Ok(command) = commands.pop() {
        match command {
            daw_engine::scheduler::GraphCommand::RemoveTrackDevice { .. } => order.push("release"),
            daw_engine::scheduler::GraphCommand::RemovePlugin(_) => order.push("retire"),
            _ => {}
        }
    }
    order
}

/// One track strip whose only device borrows the engine-owned fixture.
fn strip_binding_the_fixture() -> serde_json::Value {
    serde_json::json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip", "trackId": "lead", "name": "Lead",
            "state": { "gain": 1.0, "pan": 0, "muted": false, "soloGated": false,
                       "vcaMultiplier": 1 },
            "devices": [
                { "id": "d-plugin", "name": "Engine Owned Fixture", "type": "plugin",
                  "bypassed": false, "parameterValues": {},
                  "externalPluginId": "com.fixture", "externalInstanceId": "inst-1" }
            ],
            "honorMuted": true, "contributesAudio": true
        }]
    })
}

/// The registry's count of fences the engine has been handed.
fn fenced_batches(state: &AppState) -> u64 {
    state
        .graph
        .lock()
        .expect("graph registry lock")
        .fenced_batches()
}

/// Build the strip that binds the fixture and drain what building it
/// pushed, so what stays on the ring afterwards is the unload's alone.
fn bind_the_fixture_to_a_strip(
    state: &AppState,
    commands: &mut rtrb::Consumer<daw_engine::scheduler::GraphCommand>,
) {
    let applied = crate::block_on_test(crate::commands::graph::apply_graph_commands(
        strip_binding_the_fixture(),
        state,
        &crate::commands::crumbs::CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(
        applied["application"], "applied",
        "the strip must bind the attached instance, or nothing is released later"
    );
    while commands.pop().is_ok() {}
}

/// Push empty batches until the engine's command ring holds only
/// `free_slots` free slots, so a batch needing more than that is refused
/// rather than queued.
fn leave_command_ring_with_free_slots(
    state: &AppState,
    commands: &rtrb::Consumer<daw_engine::scheduler::GraphCommand>,
    free_slots: usize,
) {
    let mut engine_guard = state.engine.lock().expect("engine lock");
    let engine = engine_guard.as_mut().expect("the engine is running");
    while commands.buffer().capacity() - commands.slots() > free_slots {
        engine
            .send_graph_batch_with_headroom(Vec::new(), 0)
            .expect("an empty batch fits while the ring still has room");
    }
}

/// An unload releases the instance's chain entry before it retires the
/// instance. A chain entry naming a retired effect is not counted anywhere
/// — the scheduler's `run_device` returns on a failed effect-table lookup
/// — and a rolling engine gets no topology replacement to clear it, so the
/// two commands are ordered rather than merely both present.
///
/// The release is its own fence, so the registry's count advances by one:
/// a release that reached the ring unnumbered would leave every later
/// batch's stamp held against a horizon the engine had already passed.
#[test]
fn unloading_a_bound_instance_releases_its_chain_entry_before_retiring_it() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "inst-1", vec![]);
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    bind_the_fixture_to_a_strip(&state, &mut command_rx);
    let fences_before = fenced_batches(&state);

    crate::block_on_test(unload_plugin_runtime("inst-1", None, &state))
        .expect("the bound instance unloads");

    assert_eq!(
        released_then_retired(&mut command_rx),
        vec!["release", "retire"],
        "the chain entry leaves the graph before the effect it names is retired"
    );
    assert_eq!(
        fenced_batches(&state),
        fences_before + 1,
        "the release the engine took is one fence, and the registry numbers it"
    );
}

/// An ask the plugin recorded while its unload was under way lost its wake
/// to the refused visit. When the unload is cancelled the instance is live
/// again, and the hint that brings the watcher to its recorded ask has to be
/// raised again, or the ask waits until the plugin asks a second time.
///
/// The cancel is the real one: no engine runs, so the scheduler removal
/// fails after `begin_unload` has already been called.
#[test]
fn a_cancelled_unload_raises_the_hints_its_refused_visits_spent() {
    let _hint = crate::host::hint_test_support::guard();
    let state = AppState::default();
    let wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Engine Owned Fixture", Vec::new(), true);
    wrapper
        .engine_owned_command_fixture_host_state()
        .mark_main_thread_callback_requested();
    let runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available")
        .insert(
            "inst-1".to_string(),
            EnginePluginInstanceData {
                engine_plugin_id: 17,
                runtime: Arc::clone(&runtime),
                name: "Engine Owned Fixture".to_string(),
                parameters: Vec::new(),
                has_gui: false,
                chain_kind: DeviceKind::Effect,
                parameter_events: None,
                load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
            },
        );
    runtime.begin_unload();
    // The watcher's visit while unloading: refused, and its wake spent.
    daw_plugin_host::take_pending_main_thread_callback_signal();

    let error = crate::block_on_test(unload_plugin_runtime("inst-1", None, &state))
        .expect_err("no engine runs, so the scheduler removal fails and the unload cancels");

    assert_eq!(error.to_string(), "Native engine not running");
    assert!(
        runtime.ensure_public_control_allowed().is_ok(),
        "the cancelled unload must return the instance to active"
    );
    assert!(
        daw_plugin_host::take_pending_main_thread_callback_signal(),
        "the cancel must raise the hint that carries the standing request_callback ask"
    );
}

/// No strip holds this instance, so there is nothing to release and the
/// unload is the retirement alone: the release must not manufacture a
/// chain command for a graph that never named the instance, nor number a
/// fence for a batch it never sent.
#[test]
fn unloading_an_unbound_instance_only_retires_it() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "inst-1", vec![]);
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    let fences_before = fenced_batches(&state);

    crate::block_on_test(unload_plugin_runtime("inst-1", None, &state))
        .expect("the unbound instance unloads");

    assert_eq!(
        released_then_retired(&mut command_rx),
        vec!["retire"],
        "an instance in no chain is retired without a release before it"
    );
    assert_eq!(
        fenced_batches(&state),
        fences_before,
        "no batch was sent, so no fence is numbered"
    );
}

/// A release the ring refuses is not a release, so the registry keeps the
/// device and the strip keeps its chain entry. Forgetting them here would
/// leave the engine's chain naming an effect the retirement is about to
/// free, with the next `remove-device` finding no device and doing
/// nothing — the entry would stand until a topology replacement a rolling
/// engine never gets.
#[test]
fn an_unload_whose_chain_release_is_refused_keeps_the_device_in_the_registry() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "inst-1", vec![]);
    let (engine, mut command_rx, retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    bind_the_fixture_to_a_strip(&state, &mut command_rx);
    let fences_before = fenced_batches(&state);

    // The release wants three slots: its one op, that batch's fence, and
    // the retirement's reservation. Two are left, and a reclaimer that is
    // gone refuses the channel swap that would otherwise make room.
    leave_command_ring_with_free_slots(&state, &command_rx, 2);
    drop(retired_adoption_rx);

    let reports = crate::block_on_test(unload_plugin_runtime("inst-1", None, &state))
        .expect("the unload still retires the instance");

    let registry = state.graph.lock().expect("graph registry lock");
    assert!(
        registry.holds_device("d-plugin"),
        "a release the engine refused must leave the device in the registry"
    );
    assert_eq!(
        registry.strip_chain("lead"),
        ["d-plugin"],
        "a release the engine refused must leave the entry in the strip's chain"
    );
    assert_eq!(
        registry.fenced_batches(),
        fences_before,
        "a batch the ring refused is not a fence"
    );
    drop(registry);
    assert_eq!(
        released_then_retired(&mut command_rx),
        vec!["retire"],
        "the refused release reached no ring, so only the retirement did"
    );
    assert!(
        reports.is_empty(),
        "a release the engine refused reports no strip, got: {:?}",
        reports
    );
}

/// One track strip whose chain binds three engine-owned fixtures, in
/// order — for a test that unloads the middle one and reads what the
/// other two leave behind.
fn strip_binding_three_fixtures() -> serde_json::Value {
    serde_json::json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip", "trackId": "lead", "name": "Lead",
            "state": { "gain": 1.0, "pan": 0, "muted": false, "soloGated": false,
                       "vcaMultiplier": 1 },
            "devices": [
                { "id": "d-comp", "name": "Comp", "type": "plugin",
                  "bypassed": false, "parameterValues": {},
                  "externalPluginId": "com.fixture", "externalInstanceId": "inst-comp" },
                { "id": "d-proq", "name": "Pro-Q", "type": "plugin",
                  "bypassed": false, "parameterValues": {},
                  "externalPluginId": "com.fixture", "externalInstanceId": "inst-proq" },
                { "id": "d-limiter", "name": "Limiter", "type": "plugin",
                  "bypassed": false, "parameterValues": {},
                  "externalPluginId": "com.fixture", "externalInstanceId": "inst-limiter" }
            ],
            "honorMuted": true, "contributesAudio": true
        }]
    })
}

/// One track strip whose chain binds two engine-owned fixtures — for a
/// test that unloads both in one cascade and reads the strip's one final
/// report.
fn strip_binding_two_fixtures() -> serde_json::Value {
    serde_json::json!({
        "schemaVersion": 1,
        "commands": [{
            "kind": "create-track-strip", "trackId": "lead", "name": "Lead",
            "state": { "gain": 1.0, "pan": 0, "muted": false, "soloGated": false,
                       "vcaMultiplier": 1 },
            "devices": [
                { "id": "d-a", "name": "A", "type": "plugin",
                  "bypassed": false, "parameterValues": {},
                  "externalPluginId": "com.fixture", "externalInstanceId": "inst-a" },
                { "id": "d-b", "name": "B", "type": "plugin",
                  "bypassed": false, "parameterValues": {},
                  "externalPluginId": "com.fixture", "externalInstanceId": "inst-b" }
            ],
            "honorMuted": true, "contributesAudio": true
        }]
    })
}

/// Build the strip that binds three fixtures and drain what building it
/// pushed, so what stays on the ring afterwards is the unload's alone.
fn bind_three_fixtures_to_a_strip(
    state: &AppState,
    commands: &mut rtrb::Consumer<daw_engine::scheduler::GraphCommand>,
) {
    let applied = crate::block_on_test(crate::commands::graph::apply_graph_commands(
        strip_binding_three_fixtures(),
        state,
        &crate::commands::crumbs::CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(
        applied["application"], "applied",
        "the strip must bind all three attached instances, or nothing is released later"
    );
    while commands.pop().is_ok() {}
}

/// Build the strip that binds two fixtures and drain what building it
/// pushed, so what stays on the ring afterwards is the cascade's alone.
fn bind_two_fixtures_to_a_strip(
    state: &AppState,
    commands: &mut rtrb::Consumer<daw_engine::scheduler::GraphCommand>,
) {
    let applied = crate::block_on_test(crate::commands::graph::apply_graph_commands(
        strip_binding_two_fixtures(),
        state,
        &crate::commands::crumbs::CrumbsState::default(),
    ))
    .expect("the batch resolves to a result");
    assert_eq!(
        applied["application"], "applied",
        "the strip must bind both attached instances, or nothing is released later"
    );
    while commands.pop().is_ok() {}
}

/// Like [`insert_engine_owned_fixture`], with an explicit engine plugin
/// id — needed once a test binds more than one fixture to the same
/// strip, where the fixture helper's fixed id would collide.
fn insert_engine_owned_fixture_with_id(
    state: &AppState,
    instance_id: &str,
    engine_plugin_id: usize,
) {
    let wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Engine Owned Fixture", Vec::new(), true);
    let parameters = wrapper.get_parameters();
    let runtime = Arc::new(SharedHostedPlugin::new(wrapper.into()));
    let mut engine_plugins = state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available");
    engine_plugins.insert(
        instance_id.to_string(),
        EnginePluginInstanceData {
            engine_plugin_id,
            runtime,
            name: "Engine Owned Fixture".to_string(),
            parameters,
            has_gui: true,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        },
    );
}

/// The reply's `reports` mirror what the strip's chain still holds after
/// one bound instance releases from it: the two devices this unload does
/// not touch, in their original chain order.
#[test]
fn unloading_a_bound_instance_reports_the_strips_released_chain() {
    let state = AppState::default();
    insert_engine_owned_fixture_with_id(&state, "inst-comp", 201);
    insert_engine_owned_fixture_with_id(&state, "inst-proq", 202);
    insert_engine_owned_fixture_with_id(&state, "inst-limiter", 203);
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    bind_three_fixtures_to_a_strip(&state, &mut command_rx);

    let unload_response = crate::block_on_test(unload_plugin(
        Some(PluginInstanceId("inst-proq".to_string())),
        &NoWindowHost,
        &state,
    ))
    .expect("the bound instance unloads");

    assert_eq!(
        unload_response.reports,
        vec![graph::StripReportPayload {
            kind: "track",
            id: "lead".to_string(),
            device_ids: vec!["d-comp".to_string(), "d-limiter".to_string()],
            grand_boule_preview_targets: Vec::new(),
        }],
        "the reply must report the strip's final chain with the unloaded \
             instance's device gone and the others in their original order, \
             got: {:?}",
        unload_response.reports
    );
}

/// An instance no strip holds releases no chain entry, so the reply
/// reports no strip.
#[test]
fn unloading_an_unbound_instance_reports_no_strip() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "inst-1", vec![]);
    let (engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);

    let unload_response = crate::block_on_test(unload_plugin(
        Some(PluginInstanceId("inst-1".to_string())),
        &NoWindowHost,
        &state,
    ))
    .expect("the unbound instance unloads");

    assert!(
        unload_response.reports.is_empty(),
        "an instance no strip holds must report no strip, got: {:?}",
        unload_response.reports
    );
}

/// A strip two cascade-unloaded instances share must appear once in the
/// reply, carrying its final chain — not once per instance that touched
/// it, each with an intermediate one.
#[test]
fn an_unkeyed_unload_reports_each_released_strip_once_with_its_final_chain() {
    let _gate_serial = serialize_against_exclusive_gate_holds();
    let state = AppState::default();
    insert_engine_owned_fixture_with_id(&state, "inst-a", 301);
    insert_engine_owned_fixture_with_id(&state, "inst-b", 302);
    let (engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(64).unwrap();
    *state.engine.lock().expect("the engine slot is free") = Some(engine);
    bind_two_fixtures_to_a_strip(&state, &mut command_rx);

    let cascade_response = crate::block_on_test(unload_plugin(None, &NoWindowHost, &state))
        .expect("the cascade call itself does not fail");

    assert_eq!(
        cascade_response.reports,
        vec![graph::StripReportPayload {
            kind: "track",
            id: "lead".to_string(),
            device_ids: Vec::new(),
            grand_boule_preview_targets: Vec::new(),
        }],
        "the strip both instances shared must appear exactly once, \
             carrying its final (empty) chain, got: {:?}",
        cascade_response.reports
    );
}

/// The wire reply is a hand-maintained mirror on the TypeScript side;
/// pin its spellings the way `graph`'s own result payload pins its own.
#[test]
fn the_unload_reply_serializes_with_the_contract_spellings() {
    let reply = serde_json::to_string(&PluginUnloadReply {
        unloaded_instance_ids: vec!["inst-1".to_string()],
        errors: vec!["inst-2: still mid-unload".to_string()],
        reports: vec![graph::StripReportPayload {
            kind: "track",
            id: "lead".to_string(),
            device_ids: vec!["d-comp".to_string()],
            grand_boule_preview_targets: Vec::new(),
        }],
    })
    .expect("the unload reply serializes");
    assert_eq!(
        reply,
        concat!(
            r#"{"unloadedInstanceIds":["inst-1"],"errors":["inst-2: still mid-unload"],"#,
            r#""reports":[{"kind":"track","id":"lead","deviceIds":["d-comp"]}]}"#
        )
    );
}
