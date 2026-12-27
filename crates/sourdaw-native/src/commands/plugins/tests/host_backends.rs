use super::super::*;
use super::support::runtime::*;
use super::support::scan::*;
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::plugin_window::NoWindowHost;
use crate::state::AppState;
use crate::state::PluginRegistryEntry;
use daw_core::PluginId;
use daw_core::PluginInstanceId;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::scanner;
use daw_plugin_host::scanner::PluginFormat;
use std::path::Path;

/// A bypass toggle addressed to an instance the engine never took must say
/// so. Resolving it to a default id would silence, or un-silence, whichever
/// plugin happens to hold that id.
#[test]
fn bypassing_an_instance_with_no_engine_runtime_names_the_instance() {
    let state = AppState::default();

    let refusal = crate::block_on_test(set_plugin_bypass("never-loaded".to_string(), true, &state));

    assert_eq!(
        refusal,
        Err("No engine plugin for instance never-loaded".to_string())
    );
}

/// The instance resolves, so the refusal has to come from the next step —
/// there is no audio thread to carry the command. A single generic error
/// for both cases would leave a user unable to tell a missing plugin from a
/// stopped engine.
#[test]
fn bypassing_a_resolved_instance_without_a_running_engine_reports_the_engine() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-bypass", Vec::new());

    let refusal = crate::block_on_test(set_plugin_bypass(
        "instance-bypass".to_string(),
        true,
        &state,
    ));

    assert_eq!(refusal, Err("Native engine not running".to_string()));
}

/// Every command keyed by instance id must resolve the same engine plugin:
/// a bypass that resolved differently from a parameter write would mute a
/// plugin the user is still editing.
#[test]
fn every_command_resolves_one_instance_to_the_same_engine_plugin_id() {
    let state = AppState::default();
    insert_engine_owned_fixture(&state, "instance-shared-lookup", Vec::new());

    assert_eq!(
        engine_plugin_id_for_instance("instance-shared-lookup", &state)
            .map_err(|error| error.to_string()),
        Ok(17)
    );
}

#[test]
fn get_default_plugin_paths_returns_authorized_native_scan_roots() {
    let paths = crate::block_on_test(get_default_plugin_paths())
        .expect("default plugin paths should resolve");
    let scan_policy = PluginScanPolicy::platform_defaults();

    assert!(!paths.is_empty());
    for path in paths {
        assert!(scan_policy.authorize_scan_root(Path::new(&path)).is_ok());
    }
}

/// A VST3 descriptor id is the class CID, and the bundle's factory resolves
/// a class by it. An empty one means the scan of this file yielded nothing
/// usable, so the load refuses by name — before the bundle is opened, which
/// is what keeps a registry row pointing at a path that no longer exists
/// from executing anything.
#[test]
fn load_plugin_refuses_a_vst3_entry_with_no_descriptor_id() {
    let plugins = LoadFixtureRoot::create("load-plugin-refuses-a-vst3-entry-with-no-descriptor-id");
    let state = AppState::default();
    let path = plugins.insert_entry(
        &state,
        "vst3-fixture".to_string(),
        PluginRegistryEntry {
            path: "/plugins/should-not-be-loaded.vst3".to_string(),
            stable_id: "vst3-fixture".to_string(),
            descriptor_id: String::new(),
            format: "vst3".to_string(),
            name: "Nameless VST3".to_string(),
            num_inputs: 0,
            num_outputs: 0,
            has_custom_ui: false,
            capability_metadata_reason: Some(
                scanner::CAPABILITY_METADATA_UNAVAILABLE_REASON.to_string(),
            ),
            chain_kind: DeviceKind::Effect,
            scanned_fingerprint: None,
        },
    );

    let result = crate::block_on_test(load_plugin_with_backend(
        PluginId("vst3-fixture".to_string()),
        PluginInstanceId("vst3-instance".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        create_hosted_runtime,
    ));

    match result {
            Err(error) => assert_eq!(
                error.to_string(),
                format!("VST3 plugin {path} reports no descriptor id in the registry entry for vst3-fixture. Rescan the plugin directory.")
            ),
            Ok(instance) => panic!("a VST3 row with no class id unexpectedly loaded: {instance:?}"),
        }
    insert_engine_owned_fixture(&state, "vst3-instance", vec![1, 2, 3]);
    let duplicate = crate::block_on_test(load_plugin_with_backend(
        PluginId("vst3-fixture".to_string()),
        PluginInstanceId("vst3-instance".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        create_hosted_runtime,
    ));
    assert_eq!(
        duplicate.unwrap_err().to_string(),
        "Plugin instance already exists: vst3-instance"
    );
}

/// Activation refuses in the same words the scan skipped the file in, and
/// each one names the format and the reason. A user who is told "VST2 is
/// not supported" in one place and "unknown plugin format" in the other has
/// been given two different stories about one file.
#[test]
fn every_refused_format_names_itself_and_its_reason_at_activation() {
    let plugins =
        LoadFixtureRoot::create("every-refused-format-names-itself-and-its-reason-at-activati");
    for (plugin_id, path, format, expected) in [
        (
            "vst2-refusal",
            "/plugins/Vendor.vst",
            "vst2",
            scanner::VST2_REFUSAL,
        ),
        (
            "au-refusal",
            "/plugins/Vendor.component",
            "au",
            scanner::AUDIO_UNIT_REFUSAL,
        ),
    ] {
        let state = AppState::default();
        plugins.insert_entry(
            &state,
            plugin_id.to_string(),
            PluginRegistryEntry {
                path: path.to_string(),
                stable_id: plugin_id.to_string(),
                descriptor_id: String::new(),
                format: format.to_string(),
                name: "Refused".to_string(),
                num_inputs: 0,
                num_outputs: 0,
                has_custom_ui: false,
                capability_metadata_reason: Some(
                    scanner::CAPABILITY_METADATA_UNAVAILABLE_REASON.to_string(),
                ),
                chain_kind: DeviceKind::Effect,
                scanned_fingerprint: None,
            },
        );

        let result = crate::block_on_test(load_plugin_with_backend(
            PluginId(plugin_id.to_string()),
            PluginInstanceId(format!("{plugin_id}-instance")),
            &NoWindowHost,
            &state,
            plugins.scan_policy(),
            unexpected_rescan,
            create_hosted_runtime,
        ));

        match result {
            Err(error) => assert_eq!(error.to_string(), expected, "wrong refusal for {format}"),
            Ok(instance) => panic!("{format} unexpectedly loaded: {instance:?}"),
        }
    }
}

/// The instantiation switch is a registry lookup over `PluginFormat`, not a
/// comparison against format strings written out here.
///
/// Driven by `PluginFormat::ALL`, so it sees every recognised format rather
/// than the ones this test thought of. Two things fail if the inline string
/// match comes back: a recognised format that the match forgot falls into
/// its "unknown format" arm, which the second assertion catches; and a
/// refusal written out here instead of taken from the scanner diverges from
/// `unsupported_format_refusal`, which the first one catches.
#[test]
fn the_host_backend_lookup_answers_for_every_recognised_format() {
    for format in PluginFormat::ALL {
        let wire_name = format.wire_name();
        let looked_up = host_backend(wire_name);

        match scanner::unsupported_format_refusal(wire_name) {
            Some(refusal) => {
                let error = looked_up
                    .err()
                    .unwrap_or_else(|| panic!("{wire_name} must not be hostable"))
                    .to_string();
                assert_eq!(
                    error, refusal,
                    "{wire_name} must refuse in the scanner's own words"
                );
                assert!(
                        !error.starts_with("Unknown plugin format"),
                        "{wire_name} is a format Sourdaw recognises and must never be reported as unknown"
                    );
            }
            None => assert!(
                looked_up.is_ok(),
                "{wire_name} carries no refusal, so it must resolve to a host backend"
            ),
        }
    }
}

/// The other half: which formats are hostable, named. This fails the moment
/// a backend is registered, which is the point — registering one is a
/// packet, not an edit.
#[test]
fn only_the_implemented_formats_have_a_host_backend() {
    for format in PluginFormat::ALL {
        let hostable = host_backend(format.wire_name()).is_ok();
        assert_eq!(
            hostable,
            matches!(format, PluginFormat::Clap | PluginFormat::Vst3),
            "{} hostability disagrees with the registry",
            format.wire_name()
        );
    }
}

/// A format the registry has never carried is still not silently accepted.
#[test]
fn an_unrecognised_format_is_refused_by_name() {
    let plugins = LoadFixtureRoot::create("an-unrecognised-format-is-refused-by-name");
    let state = AppState::default();
    plugins.insert_entry(
        &state,
        "unknown-format".to_string(),
        PluginRegistryEntry {
            path: "/plugins/Vendor.mystery".to_string(),
            stable_id: "unknown-format".to_string(),
            descriptor_id: String::new(),
            format: "mystery".to_string(),
            name: "Mystery".to_string(),
            num_inputs: 0,
            num_outputs: 0,
            has_custom_ui: false,
            capability_metadata_reason: Some(
                scanner::CAPABILITY_METADATA_UNAVAILABLE_REASON.to_string(),
            ),
            chain_kind: DeviceKind::Effect,
            scanned_fingerprint: None,
        },
    );

    let result = crate::block_on_test(load_plugin_with_backend(
        PluginId("unknown-format".to_string()),
        PluginInstanceId("unknown-instance".to_string()),
        &NoWindowHost,
        &state,
        plugins.scan_policy(),
        unexpected_rescan,
        create_hosted_runtime,
    ));

    assert_eq!(
        result.unwrap_err().to_string(),
        "Unknown plugin format: mystery"
    );
}
