//! Bundle binary resolution and the macOS VST3 executable layout..

use super::support::*;
use super::*;

/// A `.vst3` bundle as CoreFoundation reads one: the executables under
/// `Contents/MacOS`, and a property list naming which of them is the bundle's
/// own when `declared_executable` is given.
#[cfg(target_os = "macos")]
fn write_vst3_bundle(
    root: &Path,
    bundle_name: &str,
    declared_executable: Option<&str>,
    executables: &[&str],
) -> PathBuf {
    let bundle = root.join(bundle_name);
    let executable_directory = bundle.join("Contents").join("MacOS");
    fs::create_dir_all(&executable_directory)
        .expect("the bundle's executable directory should be created");
    for executable in executables {
        fs::write(executable_directory.join(executable), b"mach-o")
            .expect("a bundle executable should be written");
    }
    if let Some(declared) = declared_executable {
        fs::write(
                bundle.join("Contents").join("Info.plist"),
                format!(
                    r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>{declared}</string>
    <key>CFBundleIdentifier</key>
    <string>com.sourdaw.test.{declared}</string>
    <key>CFBundlePackageType</key>
    <string>BNDL</string>
</dict>
</plist>
"#
                ),
            )
            .expect("the bundle's Info.plist should be written");
    }
    bundle
}

/// The fingerprint has to follow the file the loader opens, and on macOS
/// that file is whichever one the plist names. A vendor is free to ship a
/// vendor-named executable in the bundle's executable directory beside a
/// stem-named stub, and fingerprinting the stub reads an update to the real
/// module as no change at all — so the
/// plugin is never rescanned and the stale row is reused forever.
///
/// Mutation this catches: resolving the stem-named path first instead of the
/// declared executable.
#[cfg(target_os = "macos")]
#[test]
fn a_macos_bundle_resolves_the_executable_its_plist_names() {
    let test_root = TestRegistryRoot::create("registry-macos-plist-executable");
    let bundle = write_vst3_bundle(
        &test_root.root.join("plugins"),
        "Reverb.vst3",
        Some("Renamed"),
        &["Renamed", "Reverb"],
    );

    assert_eq!(
        vst3_bundle_binary_location(&bundle),
        Some(bundle.join("Contents").join("MacOS").join("Renamed")),
        "the executable the bundle declares wins over the conventional name, \
             even when the conventional name is there"
    );
}

/// A bundle with no property list still resolves. CoreFoundation falls back to
/// the bundle's own name here exactly as the convention does, so this pins the
/// answer rather than the route to it: a resolver that stopped answering for a
/// plist-less bundle would leave it unfingerprintable, and its rows would never
/// be reused again.
#[cfg(target_os = "macos")]
#[test]
fn a_macos_bundle_with_no_plist_resolves_the_stem_named_executable() {
    let test_root = TestRegistryRoot::create("registry-macos-no-plist");
    let bundle = write_vst3_bundle(
        &test_root.root.join("plugins"),
        "Reverb.vst3",
        None,
        &["Reverb"],
    );

    assert_eq!(
        vst3_bundle_binary_location(&bundle),
        Some(bundle.join("Contents").join("MacOS").join("Reverb")),
        "a bundle with no declared executable still resolves by convention"
    );
}

/// Neither the plist nor the convention answers here: there is no plist to
/// read, and the file in `Contents/MacOS` is not named after the bundle.
/// The directory itself is the last answer, and it is the one CoreFoundation
/// would have opened — dropping it fingerprints the bundle directory
/// instead, which does not move when the module inside it is rewritten, so
/// an updated plugin reads as unchanged forever.
///
/// Mutation this catches: resolving through the declared and conventional
/// paths alone.
#[cfg(target_os = "macos")]
#[test]
fn a_macos_bundle_naming_neither_executable_resolves_the_file_that_is_there() {
    let test_root = TestRegistryRoot::create("registry-macos-unconventional");
    let bundle = write_vst3_bundle(
        &test_root.root.join("plugins"),
        "Reverb.vst3",
        None,
        &["Actual"],
    );

    assert_eq!(
        vst3_bundle_binary_location(&bundle),
        Some(bundle.join("Contents").join("MacOS").join("Actual")),
        "the only regular file in Contents/MacOS is the only module there is"
    );
}
