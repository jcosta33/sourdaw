use crate::vst3_module::tests::support::FixtureDirectory;
use crate::vst3_module::{
    first_existing_module, linux_machine_directory, linux_module_path, load_first_existing,
    macos_executable_path, module_info_paths, windows_architecture_directories,
    windows_load_candidates, windows_module_paths, ModuleError,
};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const ARM64X_MODULE: &str = "Reverb.vst3/Contents/arm64x-win/Reverb.vst3";
const ARM64_MODULE: &str = "Reverb.vst3/Contents/arm64-win/Reverb.vst3";

fn arm_candidates(fixture: &FixtureDirectory) -> Vec<PathBuf> {
    windows_module_paths(&fixture.0.join("Reverb.vst3"), "aarch64")
        .expect("a named bundle should probe")
}

#[test]
fn a_windows_arm_host_probes_the_recommended_arm64x_directory_first() {
    let paths = windows_module_paths(Path::new("/plugins/Reverb.vst3"), "aarch64")
        .expect("a named bundle should probe");

    assert_eq!(
        paths,
        vec![
            PathBuf::from("/plugins/Reverb.vst3/Contents/arm64x-win/Reverb.vst3"),
            PathBuf::from("/plugins/Reverb.vst3/Contents/arm64-win/Reverb.vst3"),
        ],
        "a bundle that shipped only the recommended arm64x image must still be found"
    );
}

/// ARM64EC images exist to run inside an x64-emulated process. Loading one
/// into a native ARM64 host is the wrong image, not a fallback.
/// The single-file shape is its own module: the loader opens the file it
/// was handed rather than looking for a bundle layout inside it.
#[test]
fn a_single_file_windows_module_is_loaded_from_its_own_path() {
    assert_eq!(
        windows_load_candidates(Path::new(r"C:\plugins\Legacy.vst3"), true, "x86_64")
            .expect("a named module should resolve"),
        vec![PathBuf::from(r"C:\plugins\Legacy.vst3")]
    );
}

#[test]
fn a_windows_bundle_is_loaded_from_its_architecture_module() {
    assert_eq!(
        windows_load_candidates(Path::new("/plugins/Reverb.vst3"), false, "x86_64")
            .expect("a named bundle should resolve"),
        windows_module_paths(Path::new("/plugins/Reverb.vst3"), "x86_64")
            .expect("a named bundle should resolve")
    );
}

#[test]
fn a_windows_arm_host_never_probes_the_emulation_compatible_image() {
    assert!(!windows_architecture_directories("aarch64").contains(&"arm64ec-win"));
}

#[test]
fn a_windows_x86_64_host_probes_only_its_own_architecture() {
    let paths = windows_module_paths(Path::new("/plugins/Reverb.vst3"), "x86_64")
        .expect("a named bundle should probe");

    assert_eq!(
        paths,
        vec![PathBuf::from(
            "/plugins/Reverb.vst3/Contents/x86_64-win/Reverb.vst3"
        )]
    );
}

#[test]
fn an_unknown_windows_architecture_probes_nothing_rather_than_guessing() {
    assert!(
        windows_module_paths(Path::new("/plugins/Reverb.vst3"), "powerpc64")
            .expect("a named bundle should probe")
            .is_empty()
    );
}

/// The inner file carries the bundle's name and the VST3 suffix — a probe
/// that looked for a DLL finds nothing in any real bundle.
#[test]
fn the_windows_module_file_repeats_the_bundle_name_and_suffix() {
    let paths = windows_module_paths(Path::new("/plugins/My Synth.vst3"), "x86_64")
        .expect("a named bundle should probe");

    assert_eq!(
        paths[0].file_name().and_then(|name| name.to_str()),
        Some("My Synth.vst3")
    );
}

/// `uname -m` and Rust's own architecture names disagree here, and the
/// directory is named after the former.
#[test]
fn the_linux_directory_uses_the_uname_spelling_not_the_rust_one() {
    assert_eq!(linux_machine_directory("arm"), Some("armv7l"));
    assert_eq!(linux_machine_directory("x86"), Some("i386"));
    assert_eq!(linux_machine_directory("x86_64"), Some("x86_64"));
    assert_eq!(linux_machine_directory("aarch64"), Some("aarch64"));
    assert_eq!(linux_machine_directory("powerpc64"), None);
}

#[test]
fn the_linux_module_lives_under_a_machine_named_directory() {
    assert_eq!(
        linux_module_path(Path::new("/usr/lib/vst3/Reverb.vst3"), "x86_64")
            .expect("a named bundle should probe"),
        Some(PathBuf::from(
            "/usr/lib/vst3/Reverb.vst3/Contents/x86_64-linux/Reverb.so"
        ))
    );
    assert_eq!(
        linux_module_path(Path::new("/usr/lib/vst3/Reverb.vst3"), "powerpc64")
            .expect("a named bundle should probe"),
        None
    );
}

#[test]
fn the_macos_executable_lives_under_contents_macos() {
    assert_eq!(
        macos_executable_path(Path::new("/Library/Audio/Plug-Ins/VST3/Reverb.vst3"))
            .expect("a named bundle should probe"),
        PathBuf::from("/Library/Audio/Plug-Ins/VST3/Reverb.vst3/Contents/MacOS/Reverb")
    );
}

/// 3.7.5 through 3.7.7 wrote the metadata directly under the bundle's
/// contents; 3.7.8 moved it into the resources directory. Probing only one
/// loses every plugin built against the other.
#[test]
fn both_module_info_locations_are_probed_newest_first() {
    assert_eq!(
        module_info_paths(Path::new("/plugins/Reverb.vst3")),
        [
            PathBuf::from("/plugins/Reverb.vst3/Contents/Resources/moduleinfo.json"),
            PathBuf::from("/plugins/Reverb.vst3/Contents/moduleinfo.json"),
        ]
    );
}

#[test]
fn a_bundle_with_no_name_is_refused_rather_than_probed() {
    assert!(windows_module_paths(Path::new("/"), "x86_64").is_err());
    assert!(macos_executable_path(Path::new("/")).is_err());
}

#[test]
fn a_bundle_with_only_the_arm64x_module_opens_it() {
    let fixture = FixtureDirectory::new("only-arm64x");
    let arm64x = fixture.write(Path::new(ARM64X_MODULE), b"arm64x");

    assert_eq!(
        first_existing_module(&arm_candidates(&fixture)),
        Some(arm64x.as_path())
    );
}

#[test]
fn a_bundle_with_only_the_arm64_module_opens_it() {
    let fixture = FixtureDirectory::new("only-arm64");
    let arm64 = fixture.write(Path::new(ARM64_MODULE), b"arm64");

    assert_eq!(
        first_existing_module(&arm_candidates(&fixture)),
        Some(arm64.as_path())
    );
}

#[test]
fn a_bundle_with_both_arm_modules_opens_the_arm64x_one() {
    let fixture = FixtureDirectory::new("both-arm");
    let arm64x = fixture.write(Path::new(ARM64X_MODULE), b"arm64x");
    fixture.write(Path::new(ARM64_MODULE), b"arm64");

    assert_eq!(
        first_existing_module(&arm_candidates(&fixture)),
        Some(arm64x.as_path())
    );
}

/// A directory where the module belongs is not a module: selection tests
/// for a file, as the host does, not for any existing path.
#[test]
fn a_directory_at_the_arm64x_path_is_passed_over_for_the_arm64_module() {
    let fixture = FixtureDirectory::new("arm64x-directory");
    fs::create_dir_all(fixture.0.join(ARM64X_MODULE)).expect("the directory is creatable");
    let arm64 = fixture.write(Path::new(ARM64_MODULE), b"arm64");

    assert_eq!(
        first_existing_module(&arm_candidates(&fixture)),
        Some(arm64.as_path())
    );
}

#[test]
fn a_bundle_with_no_arm_module_opens_nothing() {
    let fixture = FixtureDirectory::new("no-arm");
    fs::create_dir_all(fixture.0.join("Reverb.vst3/Contents"))
        .expect("the bundle is creatable");

    assert_eq!(first_existing_module(&arm_candidates(&fixture)), None);
    assert!(
        load_first_existing(
            &fixture.0.join("Reverb.vst3"),
            &arm_candidates(&fixture),
            |_| Ok(())
        )
        .is_err(),
        "a bundle with nothing to open must not report a load"
    );
}

/// The host vets the first module that exists. When that one will not
/// load, opening the next would run a file the host never authorized.
#[test]
fn an_arm64x_module_that_fails_to_load_fails_the_open_rather_than_falling_through() {
    let fixture = FixtureDirectory::new("arm64x-unloadable");
    let arm64x = fixture.write(Path::new(ARM64X_MODULE), b"not a module");
    fixture.write(Path::new(ARM64_MODULE), b"arm64");
    let candidates = arm_candidates(&fixture);
    let attempted = Mutex::new(Vec::new());

    assert_eq!(
        first_existing_module(&candidates),
        Some(arm64x.as_path()),
        "selection must name the module the host vets, not a loadable one"
    );
    let opened = load_first_existing(&fixture.0.join("Reverb.vst3"), &candidates, |module| {
        attempted
            .lock()
            .expect("uncontended")
            .push(module.to_path_buf());
        if module == arm64x {
            Err(ModuleError::ModuleRefusedInitialization {
                module: module.to_path_buf(),
            })
        } else {
            Ok(module.to_path_buf())
        }
    });

    assert!(
        matches!(
            &opened,
            Err(ModuleError::ModuleRefusedInitialization { module }) if *module == arm64x
        ),
        "{opened:?}"
    );
    assert_eq!(
        attempted.into_inner().expect("uncontended"),
        vec![arm64x.clone()],
        "no candidate after the vetted one may be opened"
    );
}
