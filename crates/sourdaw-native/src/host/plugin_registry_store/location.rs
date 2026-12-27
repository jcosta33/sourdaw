//! Registry location, file identity and plugin fingerprint resolution.

use super::*;

pub(super) const REGISTRY_FILE_NAME: &str = "plugin-registry.json";

pub(super) fn default_registry_location() -> Result<Option<PathBuf>, RuntimeScopeRefusal> {
    if let Some(data) = crate::host::runtime_scope::RuntimeScope::path("native/data")? {
        return Ok(Some(data.join(REGISTRY_FILE_NAME)));
    }
    Ok(dirs::data_dir().map(|data| data.join(APP_DIR_NAME).join(REGISTRY_FILE_NAME)))
}

#[test]
pub(super) fn scoped_plugin_registry_location() {
    crate::host::runtime_scope::RuntimeScope::test_in_process(
        concat!(module_path!(), "::scoped_plugin_registry_location"),
        |root| {
            assert_eq!(
                default_registry_location().unwrap().unwrap(),
                root.join("native/data").join(REGISTRY_FILE_NAME)
            );
        },
    );
}

/// Whether the file this entry describes is still the file that was scanned.
pub(super) fn entry_is_still_the_scanned_file(
    entry: &PersistedPluginEntry,
    scan_policy: &PluginScanPolicy,
) -> bool {
    let path = Path::new(&entry.plugin.path);
    if !path.is_absolute() {
        return false;
    }
    if scan_policy.authorize_scan_root(path).is_err() {
        return false;
    }

    let recorded = entry.recorded_fingerprint();
    recorded.is_some() && scanned_file_fingerprint(&entry.plugin) == recorded
}

/// Which file a path names, as opposed to what is written in it.
///
/// Device and inode on unix; volume serial number and file index on Windows.
/// A file renamed over the scanned one carries a new identity even when its
/// size and timestamps were made to match, which size and age alone cannot see.
/// An in-place rewrite keeps the identity and is caught by size or age instead.
/// On a volume whose file index is not unique or not reported — ReFS with its
/// 128-bit ids, FAT, some network shares — the identity adds less, and size and
/// age remain the fingerprint's whole check.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub struct FileIdentity {
    pub device: u64,
    pub file: u64,
}

/// What a plugin's file looked like when it was checked: its size, its
/// modification time and which file it was.
///
/// The ctime is deliberately absent. Gatekeeper and Spotlight write extended
/// attributes onto plugin bundles, and every such write moves the ctime: a
/// fingerprint carrying it would read an untouched plugin as changed and spend
/// a scan-worker child process on its next load.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct FileFingerprint {
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub identity: FileIdentity,
}

/// The fingerprint of the file this plugin is actually loaded from, or nothing.
///
/// The one reader and writer of a row's fingerprint. Both sides go through it
/// so that a stored fingerprint and a compared fingerprint always describe the
/// same file: a capture that stats one file and a comparison that stats another
/// answers "unchanged" about a question nobody asked.
///
/// `None` means the scanned path is not there at all, and that is a refusal on
/// both sides — the row is not written with a fingerprint it could never be
/// checked against, and a row already holding one is neither hydrated nor
/// reused. Skipping is right in exactly that case, because the plugin is gone.
pub(crate) fn scanned_file_fingerprint(plugin: &ScannedPlugin) -> Option<FileFingerprint> {
    file_fingerprint(&scanned_file_path(plugin)?)
}

/// [`scanned_file_fingerprint`] for a plugin known by its path and format
/// alone — a registry entry about to be loaded — through the same binary
/// resolution, so the fingerprint a load compares is taken from the same file
/// the scan's was.
pub(crate) fn plugin_file_fingerprint(path: &Path, format: &str) -> Option<FileFingerprint> {
    file_fingerprint(&plugin_file_path(path, format)?)
}

/// The file whose fingerprint stands for this plugin's version.
///
/// The resolved binary when there is one, and the scanned path itself when
/// there is not. The fallback is what keeps a bundle this build cannot resolve
/// a module inside — a VST3 whose `Info.plist` names an executable by some
/// other route, a layout added after this code was written — exactly as
/// fingerprintable as it was before any of it was resolved: its row is written,
/// hydrated and compared against the bundle directory, which is the weaker
/// answer the store gave every plugin until now. Weaker, because a directory
/// does not change when a file inside it is rewritten, so such a bundle's rows
/// are reused until something about the directory itself moves. Losing the row
/// instead would be worse than weak reuse: the scan would find the plugin,
/// publish it, persist nothing, and the next launch could not activate it.
pub(crate) fn scanned_file_path(plugin: &ScannedPlugin) -> Option<PathBuf> {
    plugin_file_path(Path::new(&plugin.path), &plugin.format)
}

/// [`scanned_file_path`] for a plugin known by its path and format alone: a
/// registry entry about to be loaded is fingerprinted and authorized through
/// the same resolution its scan was.
pub(crate) fn plugin_file_path(candidate: &Path, format: &str) -> Option<PathBuf> {
    let resolved = plugin_binary_location(candidate, format).filter(|location| location.is_file());
    if let Some(binary) = resolved {
        return Some(binary);
    }
    fs::metadata(candidate)
        .is_ok()
        .then(|| candidate.to_path_buf())
}

/// Where this plugin's binary belongs, whether or not it is there yet.
///
/// A scanned path is the candidate the walk found, and for both hosted formats
/// that candidate is a bundle *directory* on at least one platform. A directory
/// carries the size and modification time of its own listing, and rewriting a
/// binary inside it moves neither: fingerprinting the candidate would read an
/// in-place plugin update as unchanged for as long as the bundle's own entries
/// stayed put, which on macOS is forever. So the fingerprint follows the file
/// the loader opens, resolved through the same public resolvers the loaders
/// themselves use rather than a second copy of each layout.
///
/// Separate from [`scanned_file_path`] because existence is a different
/// question from location: a bundle whose executable is missing still has a
/// place that executable belongs, which is what a fixture needs to know and
/// what a fingerprint must not be taken from.
pub(super) fn plugin_binary_location(candidate: &Path, format: &str) -> Option<PathBuf> {
    if !candidate.is_dir() {
        return Some(candidate.to_path_buf());
    }
    match PluginFormat::from_wire_name(format)? {
        PluginFormat::Clap => scanner::clap_library_path(candidate).ok(),
        PluginFormat::Vst3 => vst3_bundle_binary_location(candidate),
        PluginFormat::Vst2 | PluginFormat::AudioUnit => None,
    }
    .filter(|location| !location.is_dir())
}

/// [`plugin_binary_location`] for a scanned plugin, which a fixture reads to
/// learn where a bundle's module belongs.
#[cfg(test)]
pub(crate) fn scanned_binary_location(plugin: &ScannedPlugin) -> Option<PathBuf> {
    plugin_binary_location(Path::new(&plugin.path), &plugin.format)
}

/// The VST3 module inside a bundle, by this platform's layout.
///
/// macOS loads a bundle through `CFBundleCreate`, which takes its executable
/// from `Info.plist`'s `CFBundleExecutable` and is under no obligation to name
/// it after the bundle. So the plist's answer is asked for first, through the
/// same CoreFoundation call the loader makes: a bundle whose executable is
/// named for the vendor rather than for the bundle is fingerprinted from the
/// file the loader opens, not from a conventional name that is not there.
///
/// The remaining two answers are for a bundle CoreFoundation will not name an
/// executable for — no `Info.plist`, and nothing where it infers the executable
/// to be. The stem-named path is the convention, and when it is absent the one
/// regular file in `Contents/MacOS` is the only candidate left. Lowest path
/// wins among several, so repeated runs resolve the same file — `read_dir`
/// order is not stable, and an unstable pick would read as a plugin that
/// changes every scan.
#[cfg(target_os = "macos")]
pub(super) fn vst3_bundle_binary_location(bundle: &Path) -> Option<PathBuf> {
    let declared = vst3_module::bundle_executable_path(bundle);
    if let Some(executable) = declared.filter(|executable| executable.is_file()) {
        return Some(executable);
    }

    let stem_named = vst3_module::macos_executable_path(bundle).ok()?;
    if stem_named.is_file() {
        return Some(stem_named);
    }
    lowest_regular_file(&bundle.join("Contents").join("MacOS")).or(Some(stem_named))
}

/// The lexicographically lowest regular file directly inside `directory`,
/// ignoring the dot-prefixed ones.
///
/// Finder leaves `.DS_Store` behind and AppleDouble leaves `._Name`, and both
/// sort below every executable name a vendor would choose. An unfiltered
/// minimum would fingerprint a sidecar the loader never opens — and then an
/// update that rewrote the real module would read as unchanged, because the
/// sidecar had not moved.
#[cfg(target_os = "macos")]
pub(super) fn lowest_regular_file(directory: &Path) -> Option<PathBuf> {
    fs::read_dir(directory)
        .ok()?
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .min()
}

/// The VST3 module inside a bundle, by this platform's layout.
///
/// Windows names several architecture directories a host tries in order, so an
/// existing module decides; with none present the preferred one is still the
/// place the module belongs, and the existence gate above rejects it.
#[cfg(target_os = "windows")]
pub(super) fn vst3_bundle_binary_location(bundle: &Path) -> Option<PathBuf> {
    let candidates = vst3_module::windows_module_paths(bundle, std::env::consts::ARCH).ok()?;
    candidates
        .iter()
        .find(|path| path.is_file())
        .or_else(|| candidates.first())
        .cloned()
}

/// The VST3 module inside a bundle, by this platform's layout.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(super) fn vst3_bundle_binary_location(bundle: &Path) -> Option<PathBuf> {
    vst3_module::linux_module_path(bundle, std::env::consts::ARCH)
        .ok()
        .flatten()
}

/// The fingerprint of the file at `path`, or `None` when any part of it —
/// size, age or identity — cannot be read. A fingerprint missing a part is
/// one no recorded fingerprint can be compared against, so it is no
/// fingerprint at all.
///
/// Every part comes from one lookup of the file, so the three describe the
/// same file: two lookups by path could each find a different one if the
/// path were replaced between them. On unix that lookup is the one `stat`.
#[cfg(unix)]
pub(super) fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    use std::os::unix::fs::MetadataExt;

    let metadata = fs::metadata(path).ok()?;
    Some(FileFingerprint {
        size_bytes: metadata.len(),
        modified_ms: modified_ms(&metadata)?,
        identity: FileIdentity {
            device: metadata.dev(),
            file: metadata.ino(),
        },
    })
}

/// [`file_fingerprint`] on Windows, where the identity lives behind a handle:
/// std's `file_index` and `volume_serial_number` are unstable. So the file is
/// opened once, for no access — attributes only, the same open std's own
/// `fs::metadata` makes — and the size, the age and the identity are all read
/// from that one handle. `FILE_FLAG_BACKUP_SEMANTICS` lets the open succeed on
/// a bundle directory, which is what a bundle with no resolvable module
/// fingerprints.
#[cfg(windows)]
pub(super) fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };

    let file = fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
        .open(path)
        .ok()?;
    let metadata = file.metadata().ok()?;
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is `file`'s own, open for the whole call, and
    // `information` is a live, writable struct of the type the call fills.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut information) }.ok()?;
    Some(FileFingerprint {
        size_bytes: metadata.len(),
        modified_ms: modified_ms(&metadata)?,
        identity: FileIdentity {
            device: u64::from(information.dwVolumeSerialNumber),
            file: (u64::from(information.nFileIndexHigh) << 32)
                | u64::from(information.nFileIndexLow),
        },
    })
}

/// A file's modification time in milliseconds since the unix epoch.
pub(super) fn modified_ms(metadata: &fs::Metadata) -> Option<u64> {
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    u64::try_from(modified).ok()
}
