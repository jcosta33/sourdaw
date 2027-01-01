//! Shared in-process CLAP module (CLAP DSO) loading and `clap_entry.init` /
//! `deinit` lifecycle cache.
//!
//! CLAP specifies that `clap_entry.init(plugin_path)` initializes the shared
//! library once and `clap_entry.deinit()` must only be called **after every
//! plugin instance created from that entry has been destroyed**. Loading one
//! `Library` and calling `init` / `deinit` per `ClapWrapper` violates that
//! contract whenever two instances of the same bundle coexist (for example,
//! two tracks hosting the same CLAP plugin, a live track instance alongside an
//! offline-export instance, or an in-process scan while a live instance plays):
//! unloading one calls `deinit()` on the shared DSO under its siblings.
//!
//! [`ClapModule`] owns the DSO handle and pairs `clap_entry.init` / `deinit`
//! one-to-one with a reference-counted `Arc<ClapModule>` keyed by canonical
//! library path, with the same file-fingerprint checking the VST3 module cache uses.
//! Concurrent `open` and `Drop` operations on the same key are serialized via
//! per-key `Initializing` / `Loaded` / `Deinitializing` transitions so `init`
//! and `deinit` never overlap and a concurrent `open` never runs `init` before
//! a retiring module's `deinit` and `Library` unload finish.

use crate::scanner::clap_library_path;
use clap_sys::entry::clap_plugin_entry;
use std::path::Path;
use std::ptr;
use std::sync::{Arc, LazyLock};

mod cache;
mod error;
mod library;

pub use error::ClapModuleError;

use cache::{CacheRegistration, SharedModuleCache};
use error::{module_file_fingerprint, ModuleFileFingerprint};
use library::LoadedClapLibrary;

/// Every CLAP module currently open in this process, keyed by canonical
/// dynamic library path.
static LOADED_MODULES: LazyLock<Arc<SharedModuleCache<ClapModule, ModuleFileFingerprint>>> =
    LazyLock::new(SharedModuleCache::new);

/// One opened, initialized CLAP module shared by every live instance and
/// in-process scan of the same bundle.
///
/// `clap_entry.init(path)` runs once when the first `Arc<ClapModule>` is
/// created; `clap_entry.deinit()` and `Library` unload run once when the final
/// `Arc<ClapModule>` drops.
pub struct ClapModule {
    loaded: Option<LoadedClapLibrary>,
    registration: Option<CacheRegistration<Self, ModuleFileFingerprint>>,
}

// SAFETY: `ClapModule` holds a raw pointer into its own owned `Library` (kept
// mapped until `Drop`) and a thread-safe `CacheRegistration`. Wrappers retain
// `Arc<ClapModule>` solely to keep the DSO initialized and mapped; module
// open/teardown transitions are serialized per key by `LOADED_MODULES` and run
// on the control/UI thread or scan worker, never on the audio thread.
unsafe impl Send for ClapModule {}
// SAFETY: `&ClapModule` exposes only `entry()`, a read-only pointer to the
// bundle's immutable `clap_plugin_entry` symbol inside the mapped DSO; sharing
// `Arc<ClapModule>` across threads touches only Rust's atomic refcount.
unsafe impl Sync for ClapModule {}

impl ClapModule {
    /// Open and initialize a CLAP bundle, or return the already-initialized
    /// shared module for the same canonical binary path.
    pub fn open(bundle_path: &Path) -> Result<Arc<Self>, ClapModuleError> {
        let library_path = clap_library_path(bundle_path)?;
        // Identify the bundle by the canonical binary path so symlinks,
        // relative paths, and bundle-vs-executable spellings share one entry.
        let key = library_path
            .canonicalize()
            .unwrap_or_else(|_| library_path.clone());
        LOADED_MODULES.open(
            key,
            || module_file_fingerprint(&library_path),
            || LoadedClapLibrary::open(bundle_path, &library_path),
            |loaded, registration| Self {
                loaded: Some(loaded),
                registration: Some(registration),
            },
        )
    }

    /// Pointer to the bundle's initialized `clap_plugin_entry`.
    ///
    /// Valid for as long as any `Arc<ClapModule>` clone stays alive.
    pub fn entry(&self) -> *const clap_plugin_entry {
        self.loaded
            .as_ref()
            .map_or(ptr::null(), |loaded| loaded.entry)
    }

    /// Wrap an already-initialized static `clap_plugin_entry` for unit tests
    /// that drive `ClapWrapper` without loading a DSO from disk.
    ///
    /// # Safety
    /// `entry` must point to a valid, initialized `clap_plugin_entry` that
    /// outlives the returned `Arc<ClapModule>`.
    #[cfg(test)]
    pub(crate) unsafe fn from_initialized_entry_for_test(
        entry: *const clap_plugin_entry,
    ) -> Arc<Self> {
        Arc::new(Self {
            loaded: Some(LoadedClapLibrary {
                entry,
                _library: None,
            }),
            registration: None,
        })
    }
}

impl Drop for ClapModule {
    fn drop(&mut self) {
        let loaded = self.loaded.take();
        match self.registration.take() {
            Some(registration) => registration.teardown(|| drop(loaded)),
            None => drop(loaded),
        }
    }
}
