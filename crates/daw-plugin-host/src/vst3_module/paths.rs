use crate::vst3_module::ModuleError;
use std::path::{Path, PathBuf};

/// The bundle's own name without the VST3 suffix, which is also the name of
/// the executable inside it. A bundle whose name is not UTF-8 is refused rather
/// than lossily decoded: the probe would then look for a file that is not the
/// one on disk.
fn bundle_stem(bundle: &Path) -> Result<&str, ModuleError> {
    bundle
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| ModuleError::NoUsableName {
            bundle: bundle.to_path_buf(),
        })
}

/// Where a bundle may keep its class-description metadata, newest location first.
///
/// Both are probed because the location moved: VST 3.7.5 put it directly under
/// the bundle's contents, and 3.7.8 moved it into the resources directory. A
/// host that reads only the current location silently falls back to loading the
/// binary for every plugin built against the three versions in between.
pub fn module_info_paths(bundle: &Path) -> [PathBuf; 2] {
    [
        bundle
            .join("Contents")
            .join("Resources")
            .join("moduleinfo.json"),
        bundle.join("Contents").join("moduleinfo.json"),
    ]
}

/// The architecture directories a Windows host probes, in preference order.
///
/// The ARM64X directory comes first on ARM because it is the form Steinberg
/// recommends vendors ship, and a host that probes only the ARM64 directory
/// finds nothing in a bundle that took that advice. The ARM64EC directory is
/// deliberately absent: an
/// ARM64EC module exists to be loaded into an x64-emulated process, so a native
/// ARM64 host loading one would be running the wrong image.
pub fn windows_architecture_directories(target_arch: &str) -> &'static [&'static str] {
    match target_arch {
        "aarch64" => &["arm64x-win", "arm64-win"],
        "x86_64" => &["x86_64-win"],
        "x86" => &["x86-win"],
        _ => &[],
    }
}

/// Every module path a Windows host would try, in order: each architecture
/// directory under the bundle's contents, with the module named after the
/// bundle and the VST3 extension.
pub fn windows_module_paths(bundle: &Path, target_arch: &str) -> Result<Vec<PathBuf>, ModuleError> {
    let stem = bundle_stem(bundle)?;
    let module_file = format!("{stem}.vst3");
    Ok(windows_architecture_directories(target_arch)
        .iter()
        .map(|architecture| {
            bundle
                .join("Contents")
                .join(architecture)
                .join(&module_file)
        })
        .collect())
}

/// Every image a Windows host would try for a VST3 path: the path itself
/// when it is the single-file shape, otherwise the bundle's own modules.
pub fn windows_load_candidates(
    module: &Path,
    is_single_file: bool,
    target_arch: &str,
) -> Result<Vec<PathBuf>, ModuleError> {
    if is_single_file {
        return Ok(vec![module.to_path_buf()]);
    }
    windows_module_paths(module, target_arch)
}

/// The one candidate a Windows host opens: the first that exists as a file.
///
/// This is the rule the host vets by: same order, same `is_file` test. A loader
/// that went on to a later candidate when the first would not load would run a
/// file the host never authorized or fingerprinted.
pub fn first_existing_module(candidates: &[PathBuf]) -> Option<&Path> {
    candidates
        .iter()
        .find(|candidate| candidate.is_file())
        .map(PathBuf::as_path)
}

/// Load the [`first_existing_module`] and nothing else: when it fails to load,
/// that failure is the result, never a reason to try the next candidate.
pub fn load_first_existing<T>(
    bundle: &Path,
    candidates: &[PathBuf],
    load: impl FnOnce(&Path) -> Result<T, ModuleError>,
) -> Result<T, ModuleError> {
    let Some(module) = first_existing_module(candidates) else {
        return Err(ModuleError::NoModuleForArchitecture {
            bundle: bundle.to_path_buf(),
        });
    };
    load(module)
}

/// The `uname -m` spelling a Linux bundle names its architecture directory
/// with, or `None` for an architecture the VST3 layout has no name for.
///
/// Rust's own architecture names and `uname -m`'s agree on the two that matter
/// and disagree on 32-bit ARM, which is exactly the case a "just use ARCH"
/// shortcut gets wrong.
pub fn linux_machine_directory(target_arch: &str) -> Option<&'static str> {
    match target_arch {
        "x86_64" => Some("x86_64"),
        "aarch64" => Some("aarch64"),
        "x86" => Some("i386"),
        "arm" => Some("armv7l"),
        _ => None,
    }
}

/// The Linux module path under the bundle's contents, in the machine-named
/// directory, or `None` on an architecture the layout cannot name.
pub fn linux_module_path(bundle: &Path, target_arch: &str) -> Result<Option<PathBuf>, ModuleError> {
    let stem = bundle_stem(bundle)?;
    Ok(linux_machine_directory(target_arch).map(|machine| {
        bundle
            .join("Contents")
            .join(format!("{machine}-linux"))
            .join(format!("{stem}.so"))
    }))
}

/// The bundle's conventional executable path.
///
/// macOS loading goes through `CFBundleCreate` rather than this path, because
/// `bundleEntry` needs the `CFBundleRef`. It is still worth stating: a bundle
/// with no executable here has nothing CoreFoundation can load, and saying so
/// by name beats a CoreFoundation error code.
pub fn macos_executable_path(bundle: &Path) -> Result<PathBuf, ModuleError> {
    let stem = bundle_stem(bundle)?;
    Ok(bundle.join("Contents").join("MacOS").join(stem))
}
