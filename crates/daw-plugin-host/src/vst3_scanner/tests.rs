use super::*;
use crate::vst3_module_info::{ModuleInfoClass, ModuleInfoFactory};

fn categories(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| value.to_string()).collect()
}

fn live_parameter(step_count: u32, is_list: bool) -> crate::params::PluginParameter {
    crate::params::PluginParameter {
        id: 7,
        name: "Type".to_string(),
        value: 0.0,
        default_value: 0.0,
        min_value: 0.0,
        max_value: 1.0,
        unit: None,
        is_automatable: true,
        display_text: None,
        step_count,
        is_list,
        is_read_only: false,
    }
}

#[test]
fn a_stepped_list_parameter_scans_as_stepped_and_enum() {
    let list = scanned_parameter(live_parameter(3, true));
    assert!(list.is_stepped);
    assert!(list.is_enum);

    let toggle = scanned_parameter(live_parameter(1, false));
    assert!(toggle.is_stepped);
    assert!(!toggle.is_enum);

    let continuous = scanned_parameter(live_parameter(0, false));
    assert!(!continuous.is_stepped);
    assert!(!continuous.is_enum);
}

/// The scan publishes the bus totals it read and leaves the editor
/// question open, because it never asked one. A `Some(false)` here reaches
/// the rack as a queried "no editor" and removes the control that opens the
/// editor the runtime host does implement.
#[test]
fn an_inspected_instance_publishes_its_buses_and_leaves_its_editor_unqueried() {
    let channels = ScannedAudioChannelCounts {
        inputs: 2,
        outputs: 2,
    };

    let capabilities = vst3_instance_capabilities(channels);

    assert_eq!(capabilities.audio_channels, Some(channels));
    assert_eq!(capabilities.has_custom_ui, None);
}

/// The browser routes instruments differently from effects, so a synth that
/// reads as an effect lands in the wrong list.
#[test]
fn an_instrument_is_routed_as_one() {
    assert_eq!(
        category_from_vst3_sub_categories(&categories(&["Instrument", "Synth"])),
        "instrument"
    );
}

/// A plugin that both synthesises and processes is an instrument for routing.
#[test]
fn instrument_wins_over_a_co_listed_effect_category() {
    assert_eq!(
        category_from_vst3_sub_categories(&categories(&["Fx", "Instrument"])),
        "instrument"
    );
}

#[test]
fn an_analyzer_is_routed_as_one() {
    assert_eq!(
        category_from_vst3_sub_categories(&categories(&["Fx", "Analyzer"])),
        "analyzer"
    );
}

#[test]
fn anything_else_stays_an_effect() {
    assert_eq!(
        category_from_vst3_sub_categories(&categories(&["Fx", "Reverb"])),
        "effect"
    );
    assert_eq!(category_from_vst3_sub_categories(&[]), "effect");
}

/// `PClassInfo2` packs sub-categories into one pipe-separated field, so a
/// reader that treats it as a single category matches nothing.
#[test]
fn a_pipe_separated_field_splits_into_categories() {
    assert_eq!(
        split_sub_categories("Fx|Reverb"),
        vec!["Fx".to_string(), "Reverb".to_string()]
    );
    assert_eq!(split_sub_categories(""), Vec::<String>::new());
    assert_eq!(split_sub_categories("Fx||Delay").len(), 2);
}

/// The descriptor the class-description metadata yields must be the same
/// shape the load path yields, or a bundle's category and identity would
/// depend on whether it happened to ship the metadata.
#[test]
fn a_module_info_document_yields_a_complete_descriptor() {
    let document = r#"{
        "Factory Info": { "Vendor": "Bundle Vendor" },
        "Classes": [
            {
                "CID": "1234567890abcdef1234567890abcdef",
                "Category": "Audio Module Class",
                "Name": "Big Reverb",
                "Version": "2.1.0",
                "Sub Categories": [ "Fx", "Reverb" ]
            }
        ]
    }"#;
    let info = parse_module_info(document).expect("a JSON5 document should parse");

    let metadata = first_audio_module_class(&info).expect("the document declares one class");

    assert_eq!(metadata.class_id, "1234567890ABCDEF1234567890ABCDEF");
    assert_eq!(metadata.vendor, "Bundle Vendor");
    assert_eq!(metadata.version, "2.1.0");
    assert_eq!(
        metadata.clone().into_scanned_descriptor().category,
        "effect"
    );
    assert_eq!(
        metadata.into_scanned_descriptor().format,
        PluginFormat::Vst3.wire_name()
    );
}

/// A class that names its own vendor keeps it; only one that names none is
/// described by the bundle that ships it.
#[test]
fn a_class_vendor_outranks_the_factory_vendor() {
    let with_own = ModuleInfoClass {
        cid: "00".repeat(16),
        category: AUDIO_MODULE_CLASS.to_string(),
        name: "Plugin".to_string(),
        vendor: "Class Vendor".to_string(),
        version: String::new(),
        sub_categories: Vec::new(),
    };
    let info = ModuleInfo {
        factory_info: ModuleInfoFactory {
            vendor: "Bundle Vendor".to_string(),
        },
        classes: vec![
            ModuleInfoClass {
                vendor: String::new(),
                ..with_own.clone()
            },
            with_own.clone(),
        ],
    };

    assert_eq!(
        first_audio_module_class(&info)
            .expect("one class is declared")
            .vendor,
        "Bundle Vendor",
        "the first class names no vendor, so the bundle describes it"
    );

    let named_only = ModuleInfo {
        classes: vec![with_own],
        ..info
    };
    assert_eq!(
        first_audio_module_class(&named_only)
            .expect("one class is declared")
            .vendor,
        "Class Vendor"
    );
}

/// A scan publishes the identity a project stores, so the two spellings must
/// be the same one.
#[test]
fn a_module_info_class_id_is_normalised_to_the_stored_spelling() {
    let lowercase = ModuleInfo {
        factory_info: ModuleInfoFactory::default(),
        classes: vec![ModuleInfoClass {
            cid: "  abcdef0123456789abcdef0123456789  ".to_string(),
            category: AUDIO_MODULE_CLASS.to_string(),
            name: "Plugin".to_string(),
            vendor: "Vendor".to_string(),
            version: "1.0".to_string(),
            sub_categories: Vec::new(),
        }],
    };

    assert_eq!(
        first_audio_module_class(&lowercase)
            .expect("one class is declared")
            .class_id,
        "ABCDEF0123456789ABCDEF0123456789"
    );
}

#[test]
fn a_module_refusal_keeps_its_cause_and_its_text() {
    let refusal = Vst3ScanError::from(ModuleError::NoUsableName {
        bundle: std::path::PathBuf::from("/"),
    });

    assert!(matches!(
        refusal,
        Vst3ScanError::Module(ModuleError::NoUsableName { .. })
    ));
    assert_eq!(refusal.to_string(), "VST3 bundle has no usable name: /");
    assert_eq!(
        Vst3ScanError::NoAudioModuleClass.to_string(),
        "VST3 bundle declares no audio module class"
    );
}

fn canonical_temp_dir(test_name: &str) -> std::path::PathBuf {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("system clock after unix epoch")
        .as_nanos();
    let path = std::env::temp_dir().join(format!(
        "sourdaw-vst3-{test_name}-{}-{nanos}",
        std::process::id()
    ));
    std::fs::create_dir_all(&path).expect("temp dir created");
    std::fs::canonicalize(&path).expect("temp dir canonicalized")
}

fn module_info_json(vendor: &str) -> String {
    format!(
        r#"{{
            "Factory Info": {{ "Vendor": "{vendor}" }},
            "Classes": [
                {{
                    "CID": "1234567890abcdef1234567890abcdef",
                    "Category": "Audio Module Class",
                    "Name": "Fixture Reverb",
                    "Version": "1.0.0",
                    "Sub Categories": [ "Fx" ]
                }}
            ]
        }}"#
    )
}

#[test]
fn read_metadata_from_module_info_reads_non_symlinked_moduleinfo_json() {
    let temp = canonical_temp_dir("moduleinfo-plain");
    let bundle = temp.join("Bundle.vst3");
    let resources = bundle.join("Contents").join("Resources");
    std::fs::create_dir_all(&resources).expect("resources created");
    std::fs::write(
        resources.join("moduleinfo.json"),
        module_info_json("Real Vendor"),
    )
    .expect("moduleinfo written");

    let metadata = read_metadata_from_module_info(&bundle);
    let _ = std::fs::remove_dir_all(&temp);

    let metadata = metadata.expect("non-symlinked moduleinfo.json must load");
    assert_eq!(metadata.vendor, "Real Vendor");
    assert_eq!(metadata.class_id, "1234567890ABCDEF1234567890ABCDEF");
}

#[cfg(unix)]
#[test]
fn read_metadata_from_module_info_refuses_symlinked_moduleinfo_json() {
    let temp = canonical_temp_dir("moduleinfo-leaf-symlink");
    let bundle = temp.join("Bundle.vst3");
    let resources = bundle.join("Contents").join("Resources");
    let outside = temp.join("outside");
    std::fs::create_dir_all(&resources).expect("resources created");
    std::fs::create_dir_all(&outside).expect("outside created");
    let outside_info = outside.join("moduleinfo.json");
    std::fs::write(&outside_info, module_info_json("Outside Vendor"))
        .expect("outside moduleinfo written");
    std::os::unix::fs::symlink(&outside_info, resources.join("moduleinfo.json"))
        .expect("moduleinfo symlinked");

    let metadata = read_metadata_from_module_info(&bundle);
    let _ = std::fs::remove_dir_all(&temp);

    assert!(metadata.is_none(), "{metadata:?}");
}

#[cfg(unix)]
#[test]
fn read_metadata_from_module_info_refuses_symlinked_intermediate_bundle_directories() {
    let temp = canonical_temp_dir("moduleinfo-intermediate-symlink");
    let outside_resources = temp.join("outside_resources").join("Resources");
    std::fs::create_dir_all(&outside_resources).expect("outside resources created");
    std::fs::write(
        outside_resources.join("moduleinfo.json"),
        module_info_json("Outside Vendor"),
    )
    .expect("outside resources moduleinfo written");

    let resources_link_bundle = temp.join("ResourcesLink.vst3");
    std::fs::create_dir_all(resources_link_bundle.join("Contents"))
        .expect("resources link bundle contents created");
    std::os::unix::fs::symlink(
        &outside_resources,
        resources_link_bundle.join("Contents").join("Resources"),
    )
    .expect("Contents/Resources symlinked");

    let outside_contents = temp.join("outside_contents").join("Contents");
    std::fs::create_dir_all(outside_contents.join("Resources"))
        .expect("outside contents resources created");
    std::fs::write(
        outside_contents.join("Resources").join("moduleinfo.json"),
        module_info_json("Outside Vendor"),
    )
    .expect("outside contents moduleinfo written");

    let contents_link_bundle = temp.join("ContentsLink.vst3");
    std::fs::create_dir_all(&contents_link_bundle).expect("contents link bundle created");
    std::os::unix::fs::symlink(&outside_contents, contents_link_bundle.join("Contents"))
        .expect("Contents symlinked");

    let resources_link_metadata = read_metadata_from_module_info(&resources_link_bundle);
    let contents_link_metadata = read_metadata_from_module_info(&contents_link_bundle);
    let _ = std::fs::remove_dir_all(&temp);

    assert!(
        resources_link_metadata.is_none(),
        "{resources_link_metadata:?}"
    );
    assert!(
        contents_link_metadata.is_none(),
        "{contents_link_metadata:?}"
    );
}
