use super::support::fs_fixture::{canonical, unique_temp_scan_root};
use crate::scanner::walk::scan_directory;
use crate::scanner::{
    unsupported_format_refusal, FormatScanSupport, PluginFormat, AUDIO_UNIT_REFUSAL, VST2_REFUSAL,
};

#[test]
fn scan_directory_does_not_advertise_unsupported_native_bundles() {
    let temp_root = std::env::current_dir()
        .expect("current directory should resolve")
        .join("target")
        .join(
            unique_temp_scan_root("scanner-vst3-capabilities")
                .file_name()
                .expect("temp path should have a final component"),
        );
    let plugin_bundle = temp_root.join("Unmeasured.vst3");
    let audio_unit_bundle = temp_root.join("Unmeasured.component");
    let vst2_bundle = temp_root.join("Unmeasured.vst");
    std::fs::create_dir_all(&plugin_bundle).expect("VST3 placeholder should be created");
    std::fs::create_dir_all(&audio_unit_bundle).expect("Audio Unit placeholder should be created");
    std::fs::create_dir_all(&vst2_bundle).expect("VST2 placeholder should be created");

    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(
        &canonical(&temp_root),
        &mut plugins,
        &mut errors,
        &mut notices,
    );
    let _ = std::fs::remove_dir_all(&temp_root);

    assert_eq!(
        plugins
            .iter()
            .map(|candidate| candidate.format)
            .collect::<Vec<_>>(),
        vec![PluginFormat::Vst3],
        "only the hosted formats may be collected as candidates: {plugins:?}"
    );
    // Skipped in silence, an unloadable format is indistinguishable from an
    // empty folder. Each refusal names the format and why.
    assert!(notices.contains(&VST2_REFUSAL.to_string()), "{notices:?}");
    assert!(
        notices.contains(&AUDIO_UNIT_REFUSAL.to_string()),
        "{notices:?}"
    );
    // The whole point of the second channel: a folder of plugins Sourdaw
    // will not load is not a scan that went wrong.
    assert!(errors.is_empty(), "{errors:?}");
}

/// One line per format, not one per plugin. A user with a folder of VST2
/// bundles gets the reason once; this list is shown to them verbatim, and
/// repeating it two hundred times buries everything else in it.
#[test]
fn a_folder_of_refused_bundles_reports_its_format_once() {
    let temp_root = std::env::current_dir()
        .expect("current directory should resolve")
        .join("target")
        .join(
            unique_temp_scan_root("scanner-refusal-dedupe")
                .file_name()
                .expect("temp path should have a final component"),
        );
    for index in 0..5 {
        std::fs::create_dir_all(temp_root.join(format!("Vendor{index}.vst")))
            .expect("VST2 placeholder should be created");
    }

    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(
        &canonical(&temp_root),
        &mut plugins,
        &mut errors,
        &mut notices,
    );
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(plugins.is_empty());
    assert_eq!(notices, vec![VST2_REFUSAL.to_string()]);
    assert!(errors.is_empty(), "{errors:?}");
}

/// Sourdaw scans the roots of every format it recognises, so this is the
/// *ordinary* outcome for a user who owns any plugin in a refused format at
/// all. On the error channel it would render the scan destructively and
/// withhold the success badge forever, on every scan, for a run in which
/// nothing went wrong.
#[test]
fn a_scan_that_only_refused_formats_reports_no_error() {
    let temp_root = std::env::current_dir()
        .expect("current directory should resolve")
        .join("target")
        .join(
            unique_temp_scan_root("scanner-refusal-not-an-error")
                .file_name()
                .expect("temp path should have a final component"),
        );
    std::fs::create_dir_all(temp_root.join("Vendor.vst"))
        .expect("VST2 placeholder should be created");
    std::fs::create_dir_all(temp_root.join("Vendor.component"))
        .expect("Audio Unit placeholder should be created");

    let mut plugins = Vec::new();
    let mut errors = Vec::new();
    let mut notices = Vec::new();
    scan_directory(
        &canonical(&temp_root),
        &mut plugins,
        &mut errors,
        &mut notices,
    );
    let _ = std::fs::remove_dir_all(&temp_root);

    assert!(plugins.is_empty());
    assert!(
        errors.is_empty(),
        "a refusal is not a failure and may not ride the error channel: {errors:?}"
    );
    assert_eq!(notices.len(), 2, "{notices:?}");
}

/// Each refusal has to say which format it is about and why that format is
/// refused. "Unsupported" sends a user looking for a setting to turn on.
#[test]
fn every_refusal_names_its_format_and_its_reason() {
    let vst2 = unsupported_format_refusal("vst2").expect("VST2 must be refused, not loaded");
    assert!(vst2.contains("VST2"), "{vst2}");
    assert!(vst2.contains("October 2018"), "{vst2}");

    let audio_unit = unsupported_format_refusal("au").expect("AU must be refused, not loaded");
    assert!(audio_unit.contains("Audio Unit"), "{audio_unit}");
    assert!(audio_unit.contains("macOS-only"), "{audio_unit}");

    for hosted in ["clap", "vst3"] {
        assert_eq!(
            unsupported_format_refusal(hosted),
            None,
            "{hosted} is hosted, so it must not carry a refusal"
        );
    }
}

/// Which formats have a scan extractor, stated as a property of the registry
/// rather than of any one call site. Every other recognised format carries a
/// refusal, so the walk can never pass a file over in silence.
#[test]
fn only_the_hosted_formats_have_a_scan_extractor() {
    for format in PluginFormat::ALL {
        match format.scan_support() {
            FormatScanSupport::Extractor => assert!(
                matches!(format, PluginFormat::Clap | PluginFormat::Vst3),
                "{} gained an extractor without the packet that implements one",
                format.wire_name()
            ),
            FormatScanSupport::NoExtractor(refusal) => assert!(
                !refusal.is_empty(),
                "{} has no extractor and owes the user a reason",
                format.wire_name()
            ),
        }
    }
}
