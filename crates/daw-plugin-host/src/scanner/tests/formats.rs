use crate::scanner::format::{detect_format, detect_format_on};
use crate::scanner::{clap_bundle_executable_path, PluginFormat};
use std::path::{Path, PathBuf};

/// `ALL` is what every registry-wide check iterates, so a format missing
/// from it is a format those checks never look at. The match is exhaustive
/// and has no wildcard: a new variant stops this compiling until it is
/// listed.
#[test]
fn every_recognised_format_is_listed() {
    for format in PluginFormat::ALL {
        match format {
            PluginFormat::Clap
            | PluginFormat::Vst3
            | PluginFormat::Vst2
            | PluginFormat::AudioUnit => {}
        }
    }

    let mut wire_names: Vec<&str> = PluginFormat::ALL
        .iter()
        .map(|format| format.wire_name())
        .collect();
    wire_names.sort_unstable();
    wire_names.dedup();
    assert_eq!(
        wire_names.len(),
        PluginFormat::ALL.len(),
        "two formats sharing a wire name would make the registry ambiguous"
    );
}

/// The wire name is the only form that crosses the worker protocol and the
/// persisted registry, so a format that cannot be read back from its own name is
/// a row nothing can resolve.
#[test]
fn every_format_round_trips_through_its_wire_name() {
    for format in PluginFormat::ALL {
        assert_eq!(
            PluginFormat::from_wire_name(format.wire_name()),
            Some(format),
            "{} must read back as itself",
            format.wire_name()
        );
    }

    assert_eq!(PluginFormat::from_wire_name("mystery"), None);
    assert_eq!(PluginFormat::from_wire_name(""), None);
}

/// A bundle directory carrying the VST2 extension is plausibly a misplaced
/// VST2 plugin, and naming it beats passing it over.
#[test]
fn a_vst2_bundle_in_an_authorized_root_is_recognised_so_it_can_be_refused() {
    assert_eq!(
        detect_format(Path::new("/plugins/Vendor.vst"), true),
        Some(PluginFormat::Vst2)
    );
}

/// A bare DLL is not claimed as a VST2 plugin, and the reason is where
/// the walk actually meets one: in vendor subfolders of the Windows VST3
/// and CLAP roots, which are full of support and runtime DLLs, and in
/// whatever folder the user granted. Nothing short of loading a DLL tells a
/// VST2 plugin from those, so claiming they are VST2 plugins Sourdaw will
/// never load is a fabricated statement about a file that is not a plugin.
#[test]
fn a_bare_dll_is_not_claimed_to_be_a_vst2_plugin() {
    assert_eq!(detect_format(Path::new("/plugins/Vendor.dll"), false), None);
    assert_eq!(
        detect_format(Path::new("/plugins/Vendor Support.dll"), false),
        None
    );
}

/// A Windows plug-in installed in the pre-3.6.10 single-file shape is a
/// DLL carrying the VST3 extension, and the walk has to find it.
#[test]
fn a_single_file_vst3_is_a_vst3_module_where_the_platform_ships_one() {
    assert_eq!(
        detect_format_on(Path::new("/plugins/Vendor.vst3"), false, true),
        Some(PluginFormat::Vst3)
    );
}

/// Where the VST3 format has only ever been a bundle, a regular file with that extension
/// is not a plugin, and the bundle is recognised either way.
#[test]
fn a_single_file_vst3_is_refused_where_the_format_is_only_a_bundle() {
    assert_eq!(
        detect_format_on(Path::new("/plugins/Vendor.vst3"), false, false),
        None
    );
    for single_file_vst3_is_a_module in [false, true] {
        assert_eq!(
            detect_format_on(
                Path::new("/plugins/Vendor.vst3"),
                true,
                single_file_vst3_is_a_module
            ),
            Some(PluginFormat::Vst3)
        );
    }
}

/// The platform binding: Windows takes the single-file shape and macOS and
/// Linux keep refusing it.
#[test]
fn this_platform_applies_its_own_single_file_vst3_rule() {
    let expected = if cfg!(target_os = "windows") {
        Some(PluginFormat::Vst3)
    } else {
        None
    };
    assert_eq!(
        detect_format(Path::new("/plugins/Vendor.vst3"), false),
        expected
    );
}

#[test]
fn a_clap_bundle_directory_is_recognised_as_clap() {
    assert_eq!(
        detect_format(Path::new("/plugins/Vendor.clap"), true),
        Some(PluginFormat::Clap)
    );
}

#[test]
fn clap_bundle_executable_path_resolves_contents_macos() {
    assert_eq!(
        clap_bundle_executable_path(Path::new("/Library/Audio/Plug-Ins/CLAP/Surge XT.clap"))
            .expect("a named bundle should resolve"),
        PathBuf::from("/Library/Audio/Plug-Ins/CLAP/Surge XT.clap/Contents/MacOS/Surge XT")
    );
}

#[test]
fn clap_bundle_executable_path_fails_for_root() {
    assert!(clap_bundle_executable_path(Path::new("/")).is_err());
}
