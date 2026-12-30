use crate::vst3_module::{ModuleError, Vst3Module};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::SystemTime;

/// What a module file was when it was loaded: enough to tell that the file at
/// a path is no longer the one whose image is resident.
///
/// The identity is the unix device and inode, which a replacing install
/// (write elsewhere, rename over) always changes even when size and age match.
/// Windows has no stable std accessor for its file index, so there the size and
/// modification time decide alone: a replacement with the same size and the
/// same modification time goes undetected on Windows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ModuleFileFingerprint {
    size_bytes: u64,
    modified: SystemTime,
    identity: Option<(u64, u64)>,
}

/// The fingerprint of the module file at `path`, from one `stat` of it.
pub(super) fn module_file_fingerprint(path: &Path) -> Result<ModuleFileFingerprint, ModuleError> {
    let unreadable = |cause: std::io::Error| ModuleError::Unreadable {
        module: path.to_path_buf(),
        cause,
    };
    let metadata = fs::metadata(path).map_err(unreadable)?;
    Ok(ModuleFileFingerprint {
        size_bytes: metadata.len(),
        modified: metadata.modified().map_err(unreadable)?,
        identity: file_identity(&metadata),
    })
}

#[cfg(unix)]
fn file_identity(metadata: &fs::Metadata) -> Option<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Some((metadata.dev(), metadata.ino()))
}

#[cfg(not(unix))]
fn file_identity(_metadata: &fs::Metadata) -> Option<(u64, u64)> {
    None
}

/// A cached module and the fingerprint its file had when it was loaded.
struct CachedModule<Module, Fingerprint> {
    module: Weak<Module>,
    fingerprint: Fingerprint,
    /// Held strongly only for a module whose image can never be unloaded. That
    /// module has already run its entry point and published its factory, and
    /// `kComponentNonDiscardable` asks the host to keep both, so a reopen reuses
    /// it rather than entering the same image a second time. The sweep keeps the
    /// entry, and its fingerprint keeps describing the image the platform loader
    /// hands back for this path until the process exits.
    resident: Option<Arc<Module>>,
}

/// Whether a loaded module's image stays mapped after its last holder lets go.
pub(super) trait ModuleResidency {
    fn stays_resident(&self) -> bool;
}

impl ModuleResidency for Vst3Module {
    /// A `kComponentNonDiscardable` module's platform handle was forgotten at
    /// load, which is what keeps it resident.
    fn stays_resident(&self) -> bool {
        self.platform.is_none()
    }
}

pub(super) type ModuleCache<Module, Fingerprint> =
    Mutex<HashMap<PathBuf, CachedModule<Module, Fingerprint>>>;

/// Every VST3 module this process has open, by canonical bundle path.
///
/// A VST3 bundle's module is one shared library. Loading a bundle twice runs its entry point
/// twice and unloading either copy takes the image away from the other, while
/// two instances of one plugin — the second reverb on the second track — are
/// completely ordinary. So its module is loaded once and shared, and the image is
/// unloaded only when the last holder lets go.
///
/// An entry holds a discardable module only weakly, so it is never the thing
/// keeping a module loaded. A module that stays resident whatever happens is
/// held strongly: its image cannot go away, and dropping the factory would only
/// make the next open enter that image again.
pub(super) static LOADED_MODULES: LazyLock<ModuleCache<Vst3Module, ModuleFileFingerprint>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// The module already open for `key`, or one `load` produces and the cache
/// records.
///
/// A module is shared only while its file still has the fingerprint it was
/// loaded with. A file replaced while its old image is resident — a plugin
/// update installed mid-session — cannot be loaded beside it: the platform
/// loader hands back the resident image for that path. So the open is refused
/// rather than answered with the old build while the host has just vetted and
/// described the new one.
///
/// Generic over the module because the rule is about `Arc` strength and holds
/// nothing VST3-specific — which is what lets it be tested without a VST3
/// binary on disk, since CI has none and must not execute one.
///
/// `load` runs under the lock on purpose: two threads opening the same bundle at
/// once would otherwise both miss, both load the image, and one of them would
/// win the cache while the other's copy ran its entry point for nothing.
pub(super) fn shared_module<Module: ModuleResidency, Fingerprint: PartialEq>(
    cache: &ModuleCache<Module, Fingerprint>,
    key: PathBuf,
    fingerprint: impl FnOnce() -> Result<Fingerprint, ModuleError>,
    load: impl FnOnce() -> Result<Arc<Module>, ModuleError>,
) -> Result<Arc<Module>, ModuleError> {
    // A poisoned cache is a map of weak pointers, which no panic can leave
    // half-written; refusing to load plugins for the rest of the session would
    // be the larger failure.
    let mut open = cache
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    // Read before any load: a file replaced between this read and the load is
    // then recorded as the older build, and a later open is refused rather
    // than handed an image the record misdescribes.
    let current = fingerprint()?;
    if let Some(cached) = open.get(&key) {
        if let Some(module) = cached.resident.clone() {
            if cached.fingerprint != current {
                return Err(ModuleError::ResidentBuildOutdated { key });
            }
            return Ok(module);
        }
        if let Some(module) = cached.module.upgrade() {
            if cached.fingerprint != current {
                return Err(ModuleError::SharedBuildOutdated { key });
            }
            return Ok(module);
        }
    }

    // Entries for modules that have since been released. Swept here rather than
    // in `Drop`, which would have to take this same lock while it is held. A
    // resident entry is never swept: its image is still mapped.
    open.retain(|_, cached| cached.resident.is_some() || cached.module.strong_count() > 0);

    let module = load()?;
    open.insert(
        key,
        CachedModule {
            module: Arc::downgrade(&module),
            fingerprint: current,
            resident: module.stays_resident().then(|| Arc::clone(&module)),
        },
    );
    Ok(module)
}
