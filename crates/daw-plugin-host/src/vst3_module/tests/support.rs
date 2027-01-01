use crate::vst3_module::cache::{ModuleCache, ModuleFileFingerprint, ModuleResidency};
use crate::vst3_module::ModuleError;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};

/// Stands in for `Vst3Module`: the cache's rule is about `Arc` strength, and
/// nothing in it is VST3-specific. Counts its own unloads so a premature one
/// is visible.
pub(super) struct FakeModule {
    pub(super) unloads: Arc<AtomicUsize>,
}

impl Drop for FakeModule {
    fn drop(&mut self) {
        self.unloads.fetch_add(1, AtomicOrdering::SeqCst);
    }
}

impl ModuleResidency for FakeModule {
    fn stays_resident(&self) -> bool {
        false
    }
}

/// Stands in for a `kComponentNonDiscardable` module, whose image stays
/// mapped after its last holder lets go.
pub(super) struct ResidentFakeModule;

impl ModuleResidency for ResidentFakeModule {
    fn stays_resident(&self) -> bool {
        true
    }
}

pub(super) fn fake_cache() -> ModuleCache<FakeModule, ()> {
    Mutex::new(HashMap::new())
}

/// A fingerprint that never changes, for the cases about `Arc` strength
/// alone.
pub(super) fn unchanged() -> Result<(), ModuleError> {
    Ok(())
}

/// A fresh directory of this test's own, removed when dropped.
pub(super) struct FixtureDirectory(pub(super) PathBuf);

impl FixtureDirectory {
    pub(super) fn new(test_name: &str) -> Self {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock should be after unix epoch")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "sourdaw-vst3-module-{test_name}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("the fixture directory is creatable");
        Self(path)
    }

    pub(super) fn write(&self, relative: &Path, contents: &[u8]) -> PathBuf {
        let path = self.0.join(relative);
        let parent = path.parent().expect("a fixture file has a parent");
        fs::create_dir_all(parent).expect("the fixture parent is creatable");
        fs::write(&path, contents).expect("the fixture file is writable");
        path
    }

    /// Replace `path` the way an installer does: write the new build beside
    /// it and rename it over, so the path names a new file.
    pub(super) fn replace(&self, path: &Path, contents: &[u8]) {
        let staged = self.0.join("staged-update");
        fs::write(&staged, contents).expect("the staged build is writable");
        fs::rename(&staged, path).expect("the staged build replaces the old one");
    }
}

impl Drop for FixtureDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub(super) fn fingerprint_cache() -> ModuleCache<FakeModule, ModuleFileFingerprint> {
    Mutex::new(HashMap::new())
}

pub(super) fn resident_cache() -> ModuleCache<ResidentFakeModule, ModuleFileFingerprint> {
    Mutex::new(HashMap::new())
}
