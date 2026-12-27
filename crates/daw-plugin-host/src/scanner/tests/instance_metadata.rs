use super::super::clap_metadata::{
    audio_channel_count, extract_from_factory, extract_instance_metadata_from_factory,
    extract_parameters_from_extension,
};
use super::super::error::{ParameterTextDefect, ParameterTextField, ScanError};
use super::super::types::{
    ClapDescriptorMetadata, ScannedAudioChannelCounts, ScannedInstanceCapabilities,
    ScannedParameterDescriptor,
};
use super::super::{
    bundle_sibling_id, scanned_bundle_plugins, scanned_plugin, stable_id,
    AUDIO_PORTS_EXTENSION_ABSENT_REASON, CAPABILITY_METADATA_UNAVAILABLE_REASON,
    EDITOR_SUPPORT_UNQUERIED_REASON,
};
use super::support::clap_bundle::{
    bundle_entry_factory, bundle_factory_descriptor, LAST_CREATED_ID,
};
use super::support::clap_capabilities::{
    test_audio_port_get, AUDIO_PORT_QUERY_CALLS, GUI_QUERY_CALLS,
};
use super::support::clap_fixture::{
    bare_entry_factory, entry_over, lock_fixture, test_entry_factory, ACTIVATE_CALLS, CREATE_CALLS,
    DESTROY_CALLS, INIT_CALLS, PARAM_QUERY_CALLS, TEST_PLUGIN_ID,
};
use super::support::clap_parameters::{DUPLICATE_PARAMETERS, UNBOUNDED_PARAMETERS};
use clap_sys::ext::audio_ports::clap_plugin_audio_ports;
use clap_sys::factory::plugin_factory::clap_plugin_factory;
use clap_sys::plugin::clap_plugin;
use std::ffi::{c_char, c_void};
use std::path::Path;
use std::sync::atomic::Ordering;

#[test]
fn every_plugin_a_bundle_declares_is_read_not_just_the_first() {
    let _fixture = lock_fixture();
    let entry = entry_over(bundle_entry_factory);

    // SAFETY: `entry` is a local fixture over static factories and descriptors, with no
    // library to unload.
    let metadata = unsafe { extract_from_factory(&entry) }
        .expect("a two-plugin bundle is a legal bundle, not a scan failure");

    let ids: Vec<&str> = metadata.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(
        ids,
        [TEST_PLUGIN_ID, "org.example.scan-safe-b"],
        "factory order is the order the factory declared, and index 1 must not be dropped"
    );
    assert_eq!(metadata[1].name, "Second Plugin");
}

/// The whole point of the fix this pins: a bundle whose factory claims more
/// plugins than the scanner will walk must be refused by name, not walked
/// until the worker's deadline kills it.
#[test]
fn an_unbounded_bundle_plugin_count_is_refused_rather_than_walked() {
    unsafe extern "C" fn unbounded_plugin_count(_factory: *const clap_plugin_factory) -> u32 {
        u32::MAX
    }
    static UNBOUNDED_FACTORY: clap_plugin_factory = clap_plugin_factory {
        get_plugin_count: Some(unbounded_plugin_count),
        get_plugin_descriptor: Some(bundle_factory_descriptor),
        create_plugin: None,
    };
    unsafe extern "C" fn unbounded_entry_factory(_factory_id: *const c_char) -> *const c_void {
        &raw const UNBOUNDED_FACTORY as *const c_void
    }
    let entry = entry_over(unbounded_entry_factory);

    // SAFETY: `entry` is a local fixture over static factories and descriptors, with no
    // library to unload.
    let error = unsafe { extract_from_factory(&entry) }
        .expect_err("an absurd bundle plugin count must fail closed");
    assert!(matches!(error, ScanError::FactoryPluginCountExceedsBounds));
    assert_eq!(
        error.to_string(),
        "CLAP bundle plugin count exceeds scanner bounds"
    );
}

/// Instance inspection instantiates the plugin its id names. The id is the
/// descriptor pass's answer, so the second plugin of a bundle gets its own
/// parameters rather than the first plugin's.
#[test]
fn instance_inspection_creates_the_plugin_its_id_names_not_the_bundles_first() {
    let _fixture = lock_fixture();
    DESTROY_CALLS.store(0, Ordering::Relaxed);
    let entry = entry_over(bundle_entry_factory);

    // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
    let metadata =
        unsafe { extract_instance_metadata_from_factory(&entry, "org.example.scan-safe-b") }
            .expect("inspecting the second plugin of a bundle should succeed");

    assert_eq!(
        *LAST_CREATED_ID.lock().unwrap(),
        "org.example.scan-safe-b",
        "create_plugin must receive the requested plugin's id, not index 0's"
    );
    assert_eq!(
        metadata.parameters.len(),
        1,
        "the requested plugin's parameter contract is the one reported"
    );
    assert_eq!(DESTROY_CALLS.load(Ordering::Relaxed), 1);
}

#[test]
fn a_bundle_sibling_gets_its_own_registry_id_and_its_own_name() {
    let path = Path::new("/plugins/TwoPlugins.clap");
    let bundle = vec![
        ClapDescriptorMetadata {
            name: "First Plugin".to_string(),
            id: TEST_PLUGIN_ID.to_string(),
            ..ClapDescriptorMetadata::default()
        }
        .into_scanned_descriptor(),
        ClapDescriptorMetadata {
            name: "Second Plugin".to_string(),
            id: "org.example.scan-safe-b".to_string(),
            ..ClapDescriptorMetadata::default()
        }
        .into_scanned_descriptor(),
    ];

    let scanned = scanned_bundle_plugins(path, bundle);

    // The first plugin keeps the path's own id — the one every saved
    // project recorded while the bundle appeared to hold one plugin.
    assert_eq!(scanned[0].id, stable_id(path));
    assert_ne!(scanned[1].id, scanned[0].id);
    assert_eq!(
        scanned[1].id,
        bundle_sibling_id(path, "org.example.scan-safe-b")
    );
    assert_eq!(
        (scanned[0].name.as_str(), scanned[1].name.as_str()),
        ("First Plugin", "Second Plugin"),
        "two plugins in one file cannot both be named after the file"
    );
}

/// A descriptor that claims no name falls back to the file stem, which is
/// what every single-plugin bundle has always shown.
#[test]
fn a_plugin_with_no_descriptor_name_keeps_the_file_stem_name() {
    let scanned = scanned_plugin(
        Path::new("/plugins/Bare.clap"),
        ClapDescriptorMetadata::default().into_scanned_descriptor(),
    );

    assert_eq!(scanned.name, "Bare");
}

#[test]
fn scanner_creates_initializes_queries_and_destroys_parameter_metadata_without_activation() {
    let _fixture = lock_fixture();
    CREATE_CALLS.store(0, Ordering::Relaxed);
    INIT_CALLS.store(0, Ordering::Relaxed);
    PARAM_QUERY_CALLS.store(0, Ordering::Relaxed);
    DESTROY_CALLS.store(0, Ordering::Relaxed);
    ACTIVATE_CALLS.store(0, Ordering::Relaxed);
    let entry = entry_over(test_entry_factory);

    // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
    let metadata = unsafe { extract_instance_metadata_from_factory(&entry, TEST_PLUGIN_ID) }
        .expect("parameter scan should succeed");

    assert_eq!(CREATE_CALLS.load(Ordering::Relaxed), 1);
    assert_eq!(INIT_CALLS.load(Ordering::Relaxed), 1);
    assert_eq!(PARAM_QUERY_CALLS.load(Ordering::Relaxed), 1);
    assert_eq!(DESTROY_CALLS.load(Ordering::Relaxed), 1);
    assert_eq!(ACTIVATE_CALLS.load(Ordering::Relaxed), 0);
    assert_eq!(
        metadata.parameters,
        vec![ScannedParameterDescriptor {
            id: 7,
            name: "Gain".to_string(),
            module: Some("Dynamics".to_string()),
            min_value: -12.0,
            max_value: 12.0,
            default_value: 0.0,
            is_automatable: true,
            is_modulatable: true,
            is_stepped: true,
            is_enum: false,
        }]
    );
}

// ── Capabilities are queried, not assumed ───────────────────────────
//
// Every indexed plugin used to be published with `num_inputs: 0`,
// `num_outputs: 0` and `has_custom_ui: false`, hardcoded in `scanned_plugin`
// and presented to the browse list as fact. These two tests are what fails
// if that returns: the fixture declares 3 in / 2 out and an editor, and no
// hardcoded value can produce those numbers.

#[test]
fn a_plugin_implementing_the_capability_extensions_reports_its_own_ports_and_editor() {
    let _fixture = lock_fixture();
    AUDIO_PORT_QUERY_CALLS.store(0, Ordering::Relaxed);
    GUI_QUERY_CALLS.store(0, Ordering::Relaxed);
    ACTIVATE_CALLS.store(0, Ordering::Relaxed);
    DESTROY_CALLS.store(0, Ordering::Relaxed);
    let entry = entry_over(test_entry_factory);

    // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
    let metadata = unsafe { extract_instance_metadata_from_factory(&entry, TEST_PLUGIN_ID) }
        .expect("capability scan should succeed");

    // Stereo main plus a mono sidechain in, stereo out: summed from the
    // plugin's own port list, not from any per-plugin assumption.
    assert_eq!(
        metadata.capabilities.audio_channels,
        Some(ScannedAudioChannelCounts {
            inputs: 3,
            outputs: 2
        })
    );
    assert_eq!(metadata.capabilities.has_custom_ui, Some(true));
    assert_eq!(
        AUDIO_PORT_QUERY_CALLS.load(Ordering::Relaxed),
        3,
        "each declared port must be described by the plugin, not assumed"
    );
    assert_eq!(
        GUI_QUERY_CALLS.load(Ordering::Relaxed),
        1,
        "editor support must come from asking the plugin"
    );
    // The isolation shape does not change to buy the answers: the instance
    // is inspected without ever being activated, and it is destroyed inside
    // the worker rather than handed back.
    assert_eq!(ACTIVATE_CALLS.load(Ordering::Relaxed), 0);
    assert_eq!(DESTROY_CALLS.load(Ordering::Relaxed), 1);

    let scanned = scanned_plugin(
        Path::new("/plugins/Sidechain.clap"),
        ClapDescriptorMetadata {
            capabilities: Some(metadata.capabilities),
            ..ClapDescriptorMetadata::default()
        }
        .into_scanned_descriptor(),
    );
    assert_eq!(scanned.num_inputs, 3);
    assert_eq!(scanned.num_outputs, 2);
    assert!(scanned.has_custom_ui);
    assert_eq!(scanned.capability_metadata_reason, None);
}

#[test]
fn a_plugin_implementing_neither_extension_gets_defaults_with_a_recorded_reason() {
    // Held even though nothing here reads a counter: this fixture still
    // drives the shared init/destroy callbacks, and a test that perturbs
    // them without the lock breaks the tests that do read them.
    let _fixture = lock_fixture();
    let entry = entry_over(bare_entry_factory);

    // SAFETY: `entry` is a local fixture over static factories and plugins; no library to unload.
    let metadata = unsafe { extract_instance_metadata_from_factory(&entry, TEST_PLUGIN_ID) }
        .expect("a plugin with no extensions is a legal plugin, not a scan failure");

    assert_eq!(metadata.capabilities.audio_channels, None);
    assert_eq!(metadata.capabilities.has_custom_ui, Some(false));

    let scanned = scanned_plugin(
        Path::new("/plugins/Bare.clap"),
        ClapDescriptorMetadata {
            capabilities: Some(metadata.capabilities),
            ..ClapDescriptorMetadata::default()
        }
        .into_scanned_descriptor(),
    );
    assert_eq!(scanned.num_inputs, 0);
    assert_eq!(scanned.num_outputs, 0);
    assert!(!scanned.has_custom_ui);
    assert_eq!(
        scanned.capability_metadata_reason.as_deref(),
        Some(AUDIO_PORTS_EXTENSION_ABSENT_REASON),
        "zeros from a plugin that declares no ports must carry the declaration as their reason"
    );
}

/// An inspected instance the worker could not ask about its editor is a
/// fourth state, and publishing it as the third would throw away the port
/// counts the worker did measure. `false` here is the wire's only shape for
/// "no answer", so the reason beside it is the whole of what tells a caller
/// the field is a default — without it the browse list reads a fabricated
/// "no editor" and hides a control the runtime host can operate.
#[test]
fn an_inspected_plugin_the_scanner_could_not_ask_about_its_editor_says_so() {
    let scanned = scanned_plugin(
        Path::new("/plugins/Unasked.vst3"),
        ClapDescriptorMetadata {
            capabilities: Some(ScannedInstanceCapabilities {
                audio_channels: Some(ScannedAudioChannelCounts {
                    inputs: 1,
                    outputs: 2,
                }),
                has_custom_ui: None,
            }),
            ..ClapDescriptorMetadata::default()
        }
        .into_scanned_descriptor(),
    );

    assert!(!scanned.has_custom_ui);
    assert_eq!(scanned.num_inputs, 1);
    assert_eq!(scanned.num_outputs, 2);
    assert_eq!(
        scanned.capability_metadata_reason.as_deref(),
        Some(EDITOR_SUPPORT_UNQUERIED_REASON),
        "an unasked editor question must be published as a default with its reason, \
         never as a queried absence"
    );
}

/// The worker not running at all is a third state, and it may not look like
/// either of the two above: nothing was measured, so nothing is claimed.
#[test]
fn a_plugin_the_scanner_never_inspected_says_so_rather_than_reporting_zeros() {
    let scanned = scanned_plugin(
        Path::new("/plugins/Uninspected.clap"),
        ClapDescriptorMetadata::default().into_scanned_descriptor(),
    );

    assert_eq!(scanned.num_inputs, 0);
    assert_eq!(scanned.num_outputs, 0);
    assert!(!scanned.has_custom_ui);
    assert_eq!(
        scanned.capability_metadata_reason.as_deref(),
        Some(CAPABILITY_METADATA_UNAVAILABLE_REASON)
    );
}

/// `count` is a plugin-supplied loop bound, and the worker's deadline is not
/// a substitute for checking it: a plugin that claims four billion ports
/// would otherwise be reported as timed out rather than as malformed.
#[test]
fn an_unbounded_port_count_is_refused_rather_than_walked() {
    // Held like every other test that drives the shared fixture. Nothing
    // here reads a counter today only because the bound is checked before
    // `test_audio_port_get` is ever called — that ordering is an
    // implementation detail of `audio_channel_count`, and a refactor that
    // moved the check after the first `get` would silently start
    // perturbing `AUDIO_PORT_QUERY_CALLS` under the tests that do read it.
    let _fixture = lock_fixture();
    unsafe extern "C" fn unbounded_port_count(_plugin: *const clap_plugin, _is_input: bool) -> u32 {
        u32::MAX
    }
    static UNBOUNDED_PORTS: clap_plugin_audio_ports = clap_plugin_audio_ports {
        count: Some(unbounded_port_count),
        get: Some(test_audio_port_get),
    };

    // SAFETY: the callbacks in `UNBOUNDED_PORTS` never dereference `plugin`, so a null
    // instance stands in for one.
    let error = unsafe { audio_channel_count(std::ptr::null(), &UNBOUNDED_PORTS, true) }
        .expect_err("an absurd port count must fail closed");
    assert!(matches!(error, ScanError::AudioPortCountExceedsBounds));
    assert_eq!(
        error.to_string(),
        "CLAP audio port count exceeds scanner bounds"
    );
}

#[test]
fn scanner_rejects_unbounded_or_duplicate_parameter_metadata() {
    // SAFETY: the callbacks in `UNBOUNDED_PARAMETERS` never dereference `plugin`, so a null
    // instance stands in for one.
    let unbounded =
        unsafe { extract_parameters_from_extension(std::ptr::null(), &UNBOUNDED_PARAMETERS) }
            .expect_err("an unterminated parameter name must fail closed");
    assert!(matches!(
        unbounded,
        ScanError::ParameterText {
            field: ParameterTextField::Name,
            defect: ParameterTextDefect::NotNullTerminated,
        }
    ));
    assert_eq!(
        unbounded.to_string(),
        "CLAP parameter name is not null terminated"
    );

    // SAFETY: the callbacks in `DUPLICATE_PARAMETERS` never dereference `plugin`, so a null
    // instance stands in for one.
    let duplicate =
        unsafe { extract_parameters_from_extension(std::ptr::null(), &DUPLICATE_PARAMETERS) }
            .expect_err("duplicate parameter ids must fail closed");
    assert!(matches!(duplicate, ScanError::ParameterIdsInvalid));
    assert_eq!(
        duplicate.to_string(),
        "CLAP parameter metadata has duplicate or invalid ids"
    );
}
