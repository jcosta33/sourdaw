use super::super::*;
use super::support::runtime::*;
use super::support::scan::*;
use crate::host::native_bridge::SharedHostedPlugin;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::scheduler::HOSTED_PLUGIN_RESERVE;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::AudioPlugin;
use daw_plugin_host::ClapWrapper;
use daw_plugin_host::HostedRuntime;
use std::sync::Arc;

/// The scan publisher recovers a poisoned registry lock, so the registry is
/// populated. The reader refused it, which turned the poison into "every
/// load fails forever with a lock error" — a state no user action clears.
#[test]
fn load_plugin_reads_past_a_poisoned_registry_lock() {
    let plugins = LoadFixtureRoot::create("load-plugin-reads-past-a-poisoned-registry-lock");
    let state = AppState::default();

    let poisoning = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = state
            .plugin_registry
            .lock()
            .expect("first lock should succeed");
        panic!("poison the registry lock");
    }));
    assert!(poisoning.is_err());
    assert!(state.plugin_registry.is_poisoned());

    let published = plugins.publish(&state, &[scanned("aaaa1111", "com.vendor.reverb", "clap")]);

    let error = crate::block_on_test(load_plugin_with_backend(
        PluginId("aaaa1111".to_string()),
        PluginInstanceId("poisoned-registry-instance".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        create_hosted_runtime,
    ))
    .expect_err("a fake plugin path cannot load")
    .to_string();

    assert!(
        error.starts_with(&format!(
            "Failed to load CLAP plugin at {}:",
            published[0].path
        )),
        "the load must get past the registry read and fail at the library, got: {error}"
    );
}

/// The session-limit predicate itself, at the ceiling, in the wording
/// that names it: past the limit the effect table's hosted-plugin reserve
/// has no slot left, and the audio thread's own
/// refusal is a counter nothing propagates — the plugin would load, open
/// its editor, and pass dry audio forever. The predicate is only part of
/// the guarantee: the load path's early call is pinned by
/// `load_plugin_refuses_at_the_hosted_session_ceiling_before_loading_the_library`,
/// and the insert section's re-decision of the ceiling by
/// `the_engine_plugin_insert_section_re_checks_the_ceiling_with_the_insert`.
#[test]
fn the_hosted_plugin_session_ceiling_predicate_refuses_with_the_limit_named() {
    let state = AppState::default();
    for index in 0..HOSTED_PLUGIN_RESERVE {
        insert_engine_owned_fixture(&state, &format!("instance-{index}"), Vec::new());
    }

    let refusal = {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available");
        ensure_hosted_plugin_session_headroom(&engine_plugins)
            .expect_err("a session at the ceiling must refuse the next instance")
            .to_string()
    };
    assert_eq!(
        refusal,
        format!("the session hosts its maximum of {HOSTED_PLUGIN_RESERVE} native plugin instances")
    );

    // Unloading is what makes room: one below the ceiling admits again.
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available")
        .remove("instance-0");
    {
        let engine_plugins = state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available");
        assert!(ensure_hosted_plugin_session_headroom(&engine_plugins).is_ok());
    }
}

/// The insert section re-decides the session ceiling under the same lock
/// it inserts against — the closure for the count-then-act race the
/// early check cannot close: it reads the count under a lock it drops,
/// so two concurrent loads at count N-1 both pass it. Tested at the seam
/// that carries the check because reaching `load_plugin`'s engine
/// section needs an activated plugin and a live engine handle;
/// `insert_engine_plugin_record` is deliberately engine-free and is the
/// only place a hosted-instance record is created. At the ceiling the
/// insert refuses with the ceiling's own message and the record never
/// lands; one below, it lands.
#[test]
fn the_engine_plugin_insert_section_re_checks_the_ceiling_with_the_insert() {
    fn record() -> crate::state::EnginePluginInstanceData {
        crate::state::EnginePluginInstanceData {
            engine_plugin_id: 4_096,
            runtime: Arc::new(SharedHostedPlugin::new(
                ClapWrapper::new_engine_owned_command_fixture(
                    "Re-check Fixture",
                    Vec::new(),
                    false,
                )
                .into(),
            )),
            name: "Re-check Fixture".to_string(),
            parameters: Vec::new(),
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            parameter_events: None,
            load_resolution: crate::commands::plugins::VettedRegistryEntry::fixture(),
        }
    }

    let state = AppState::default();
    for index in 0..HOSTED_PLUGIN_RESERVE {
        insert_engine_owned_fixture(&state, &format!("instance-{index}"), Vec::new());
    }

    let refusal = insert_engine_plugin_record(&state, "instance-overflow", record())
        .expect_err("the insert section must refuse at the ceiling")
        .to_string();
    assert_eq!(
        refusal,
        format!("the session hosts its maximum of {HOSTED_PLUGIN_RESERVE} native plugin instances")
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .contains_key("instance-overflow"),
        "a refused insert must leave no record behind"
    );

    // Unloading is what makes room, and then the insert lands.
    state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available")
        .remove("instance-0");
    insert_engine_plugin_record(&state, "instance-room", record())
        .expect("an insert one below the ceiling must land");
    assert!(state
        .engine_plugins
        .lock()
        .expect("engine_plugins lock should be available")
        .contains_key("instance-room"));
}

/// A refusal that arrives after the runtime has already moved into the
/// shared owner still hands it back. The engine took nothing — the insert
/// refused before a single command was pushed — so the alternative is a
/// device the renderer still shows with no native instance behind it, for
/// the rest of the session.
///
/// Driven at this seam because it is the only refusal past the move a test
/// can reach: `take_dormant_for_attach` checks the same ceiling before it
/// removes the instance, so the attach path refuses one step earlier.
#[test]
fn a_registration_refused_after_the_move_hands_the_runtime_back() {
    let state = AppState::default();
    for index in 0..HOSTED_PLUGIN_RESERVE {
        insert_engine_owned_fixture(&state, &format!("instance-{index}"), Vec::new());
    }

    let (mut engine, _command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();
    let runtime: HostedRuntime =
        ClapWrapper::new_engine_owned_command_fixture("Recovered Fixture", Vec::new(), false)
            .into();

    let refusal = register_runtime_with_engine(
        &mut engine,
        &state,
        "recovered-instance",
        runtime,
        RegisteredPlugin {
            name: "Recovered Fixture",
            parameters: &[],
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            latency_frames: 0,
            load_resolution: &VettedRegistryEntry::fixture(),
            reload_receipt: None,
            loading_document: None,
        },
    )
    .err()
    .expect("a session at its ceiling must refuse the record insert");

    assert_eq!(
        refusal.reason.to_string(),
        format!("the session hosts its maximum of {HOSTED_PLUGIN_RESERVE} native plugin instances")
    );
    let recovered = refusal
        .runtime
        .expect("a refusal the engine never acted on gives the runtime back to be parked");
    assert_eq!(
        AudioPlugin::get_name(&recovered),
        "Recovered Fixture",
        "the runtime handed back is the one that was handed in"
    );
    assert!(
        !state
            .engine_plugins
            .lock()
            .expect("engine_plugins lock should be available")
            .contains_key("recovered-instance"),
        "a refused registration leaves no record behind either"
    );
    // And it comes back clean. The host-request wake is a `OnceLock` — one
    // install for the instance's whole life, with no way to take it off —
    // and one installed on a parked instance would spend its re-raise where
    // the watcher, which walks only `engine_plugins`, never visits. A
    // successful install here is the proof that nothing was installed
    // before.
    assert!(
        recovered.set_plugin_host_request_notifier(Box::new(|_| {})),
        "a runtime handed back to be parked must carry no host-request wake"
    );
}

/// A plugin with a lookahead or an FFT window declares its latency at
/// activation and never flags a change afterwards, so the registration is
/// the only visit that can carry the figure to the graph. Without it the
/// effect registers at zero and every route parallel to the plugin stays
/// ahead of it for the rest of the session.
#[test]
fn registering_a_latent_plugin_publishes_its_declared_latency_with_a_dry_delay() {
    let state = AppState::default();
    let (mut engine, mut command_rx, _retired_adoption_rx) =
        daw_engine::engine_handle_for_command_capture(8).unwrap();

    let mut wrapper =
        ClapWrapper::new_engine_owned_command_fixture("Latent Fixture", Vec::new(), false);
    wrapper.set_engine_owned_command_fixture_latency_samples(512);
    let latency_frames = wrapper.latency_samples() as usize;
    let runtime: HostedRuntime = wrapper.into();

    let registration = register_runtime_with_engine(
        &mut engine,
        &state,
        "latent-instance",
        runtime,
        RegisteredPlugin {
            name: "Latent Fixture",
            parameters: &[],
            has_gui: false,
            chain_kind: DeviceKind::Effect,
            latency_frames,
            load_resolution: &VettedRegistryEntry::fixture(),
            reload_receipt: None,
            loading_document: None,
        },
    );
    let Ok(registration) = registration else {
        panic!("a fresh session registers the instance");
    };

    let mut published = Vec::new();
    while let Ok(command) = command_rx.pop() {
        if let daw_engine::scheduler::GraphCommand::SetEffectLatency {
            effect_id,
            latency_frames,
            dry_delay,
        } = command
        {
            published.push((effect_id, latency_frames, dry_delay.is_some()));
        }
    }

    assert_eq!(
        published,
        vec![(registration.engine_plugin_id, 512, true)],
        "the registration publishes the plugin's own declared latency, \
             and the dry line that holds a bypassed pass at it"
    );
}
