//! Shared in-process CLAP module (`.clap` DSO) loading and `clap_entry.init` /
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
//! library path, with file-fingerprint checking matching [`crate::vst3_module`].
//! Concurrent `open` and `Drop` operations on the same key are serialized via
//! per-key `Initializing` / `Loaded` / `Deinitializing` transitions so `init`
//! and `deinit` never overlap and a concurrent `open` never runs `init` before
//! a retiring module's `deinit` and `Library` unload finish.

use crate::scanner::{clap_library_path, ScanError};
use clap_sys::entry::clap_plugin_entry;
use libloading::Library;
use std::collections::HashMap;
use std::ffi::CString;
use std::fs;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, Weak};
use std::time::SystemTime;

// ── Errors ──────────────────────────────────────────────────────────────

/// Why a `.clap` bundle could not be resolved, fingerprinted, loaded, or shared.
///
/// Built only on the control/scan path; never on an audio thread.
#[derive(Debug)]
pub enum ClapModuleError {
    /// The bundle path does not resolve to a loadable library path.
    LibraryPath(ScanError),
    /// The module file's metadata could not be read for its fingerprint.
    Unreadable {
        module: PathBuf,
        cause: std::io::Error,
    },
    /// The dynamic loader refused the library.
    CannotLoad {
        bundle: PathBuf,
        cause: libloading::Error,
    },
    /// The library exports no `clap_entry`.
    NoEntrySymbol {
        bundle: PathBuf,
        cause: libloading::Error,
    },
    /// The library's `clap_entry` symbol is null.
    NullEntry { bundle: PathBuf },
    /// The bundle path contains a NUL byte.
    InvalidPath { bundle: PathBuf },
    /// `clap_entry.init` returned false.
    InitRefused { bundle: PathBuf },
    /// A live instance still holds an older build under the same key.
    SharedBuildOutdated { key: PathBuf },
}

impl std::fmt::Display for ClapModuleError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::LibraryPath(error) => write!(f, "{error}"),
            Self::Unreadable { module, cause } => {
                write!(f, "Cannot read CLAP module {}: {cause}", module.display())
            }
            Self::CannotLoad { bundle, cause } => {
                write!(
                    f,
                    "Failed to load CLAP plugin at {}: {cause}",
                    bundle.display()
                )
            }
            Self::NoEntrySymbol { bundle, cause } => {
                write!(f, "No clap_entry symbol in {}: {cause}", bundle.display())
            }
            Self::NullEntry { .. } => f.write_str("clap_entry symbol is null"),
            Self::InvalidPath { .. } => f.write_str("Invalid plugin path"),
            Self::InitRefused { .. } => f.write_str("clap_entry.init() returned false"),
            Self::SharedBuildOutdated { key } => write!(
                f,
                "An older build of {} is still loaded by another instance; remove those \
                 instances or restart Sourdaw to load the updated plugin",
                key.display()
            ),
        }
    }
}

impl std::error::Error for ClapModuleError {}

impl From<ScanError> for ClapModuleError {
    fn from(error: ScanError) -> Self {
        Self::LibraryPath(error)
    }
}

// ── File fingerprint ────────────────────────────────────────────────────

/// What a CLAP binary file was when it was loaded: enough to detect when the
/// file at a path has been replaced while an older image is still resident.
///
/// On Unix, device + inode catches atomic replace-by-rename even when size and
/// modification time match. On Windows, size and modification time decide.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ModuleFileFingerprint {
    size_bytes: u64,
    modified: SystemTime,
    identity: Option<(u64, u64)>,
}

fn module_file_fingerprint(path: &Path) -> Result<ModuleFileFingerprint, ClapModuleError> {
    let unreadable = |cause: std::io::Error| ClapModuleError::Unreadable {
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

// ── Synchronized per-key module cache ───────────────────────────────────

/// Per-key lifecycle state inside [`SharedModuleCache`].
enum EntryState<Module, Fingerprint> {
    /// A thread is currently running `Library::new` + `clap_entry.init` for
    /// this key. Concurrent `open` calls wait on the condvar until it finishes.
    Initializing,
    /// An initialized module is cached. If `module.upgrade()` returns `None`,
    /// its final `Arc` has just dropped and is entering `Deinitializing`;
    /// concurrent `open` calls wait until teardown completes and removes the key.
    Loaded {
        id: u64,
        module: Weak<Module>,
        fingerprint: Fingerprint,
    },
    /// The retiring module is currently running `clap_entry.deinit` and
    /// unloading its `Library`. Concurrent `open` calls wait until removal.
    Deinitializing { id: u64 },
}

struct CacheState<Module, Fingerprint> {
    entries: HashMap<PathBuf, EntryState<Module, Fingerprint>>,
    next_id: u64,
}

/// Process-wide cache of live modules keyed by canonical library path.
///
/// Serializes `init` and `deinit` per key without holding the global mutex
/// while third-party `init`, `deinit`, `dlopen`, or `dlclose` code executes.
struct SharedModuleCache<Module, Fingerprint> {
    state: Mutex<CacheState<Module, Fingerprint>>,
    cvar: Condvar,
}

impl<Module, Fingerprint> SharedModuleCache<Module, Fingerprint> {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(CacheState {
                entries: HashMap::new(),
                next_id: 1,
            }),
            cvar: Condvar::new(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, CacheState<Module, Fingerprint>> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn wait<'a>(
        &self,
        guard: MutexGuard<'a, CacheState<Module, Fingerprint>>,
    ) -> MutexGuard<'a, CacheState<Module, Fingerprint>> {
        self.cvar
            .wait(guard)
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Return the live module cached for `key`, or initialize one with `load`.
    ///
    /// Guarantees:
    /// - `load` runs at most once while any `Arc<Module>` for `key` is alive.
    /// - If a previous module for `key` is tearing down (`upgrade() == None`
    ///   or `Deinitializing`), this call waits until its `deinit` and `Library`
    ///   drop have completed before reading the fingerprint and calling `load`.
    /// - If `fingerprint` differs from the live cached module's fingerprint,
    ///   returns `Err(ClapModuleError::SharedBuildOutdated)` without dropping
    ///   the upgraded `Arc` under the cache mutex (preventing re-entrant drop
    ///   deadlock).
    /// - If `fingerprint` or `load` fails (or unwinds), the `Initializing`
    ///   reservation is cleared and waiters are notified so the cache is never
    ///   poisoned.
    fn open<Loaded>(
        self: &Arc<Self>,
        key: PathBuf,
        fingerprint: impl FnOnce() -> Result<Fingerprint, ClapModuleError>,
        load: impl FnOnce() -> Result<Loaded, ClapModuleError>,
        build: impl FnOnce(Loaded, CacheRegistration<Module, Fingerprint>) -> Module,
    ) -> Result<Arc<Module>, ClapModuleError>
    where
        Fingerprint: Clone + PartialEq,
    {
        let mut guard = self.lock();
        loop {
            match guard.entries.get(&key) {
                Some(EntryState::Initializing | EntryState::Deinitializing { .. }) => {
                    guard = self.wait(guard);
                }
                Some(EntryState::Loaded {
                    module,
                    fingerprint: cached_fingerprint,
                    ..
                }) => {
                    let Some(live) = module.upgrade() else {
                        // The last strong reference dropped and is entering
                        // `CacheRegistration::teardown` to transition this
                        // slot to `Deinitializing`, run `deinit`, and remove it.
                        guard = self.wait(guard);
                        continue;
                    };
                    let cached_fingerprint = cached_fingerprint.clone();
                    // Release the cache mutex BEFORE filesystem I/O or any
                    // possible drop of `live` (if all sibling refs drop in
                    // the meantime, dropping `live` runs `teardown` which
                    // locks this same mutex).
                    drop(guard);

                    let current = match fingerprint() {
                        Ok(current) => current,
                        Err(error) => {
                            drop(live);
                            return Err(error);
                        }
                    };
                    if cached_fingerprint != current {
                        drop(live);
                        return Err(ClapModuleError::SharedBuildOutdated { key });
                    }
                    return Ok(live);
                }
                None => {
                    guard.entries.insert(key.clone(), EntryState::Initializing);
                    let mut init_guard = InitSlotGuard::new(self, key.clone());
                    // Release the cache mutex before filesystem I/O, `dlopen`,
                    // and `clap_entry.init` so unrelated bundles never block.
                    drop(guard);

                    // Read fingerprint before loading: a file replaced between
                    // this read and `load` is recorded as the older build, so
                    // a later open refuses rather than misdescribing the image.
                    let current = fingerprint()?;
                    let loaded = load()?;

                    let mut guard = self.lock();
                    let id = guard.next_id;
                    guard.next_id = guard.next_id.wrapping_add(1);
                    let registration = CacheRegistration {
                        cache: Arc::clone(self),
                        key: key.clone(),
                        id,
                    };
                    let module = Arc::new(build(loaded, registration));
                    guard.entries.insert(
                        key,
                        EntryState::Loaded {
                            id,
                            module: Arc::downgrade(&module),
                            fingerprint: current,
                        },
                    );
                    init_guard.disarm();
                    self.cvar.notify_all();
                    drop(guard);
                    return Ok(module);
                }
            }
        }
    }
}

/// Removes an `Initializing` reservation if `open` returns `Err` or unwinds
/// before committing a `Loaded` entry.
struct InitSlotGuard<'a, Module, Fingerprint> {
    cache: &'a SharedModuleCache<Module, Fingerprint>,
    key: PathBuf,
    armed: bool,
}

impl<'a, Module, Fingerprint> InitSlotGuard<'a, Module, Fingerprint> {
    fn new(cache: &'a SharedModuleCache<Module, Fingerprint>, key: PathBuf) -> Self {
        Self {
            cache,
            key,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl<Module, Fingerprint> Drop for InitSlotGuard<'_, Module, Fingerprint> {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut guard = self.cache.lock();
        if matches!(guard.entries.get(&self.key), Some(EntryState::Initializing)) {
            guard.entries.remove(&self.key);
        }
        self.cache.cvar.notify_all();
    }
}

/// Ownership token held by each cached module so its `Drop` transitions the
/// slot to `Deinitializing`, runs `deinit` + unload outside the global mutex,
/// and removes the slot atomically afterward.
struct CacheRegistration<Module, Fingerprint> {
    cache: Arc<SharedModuleCache<Module, Fingerprint>>,
    key: PathBuf,
    id: u64,
}

impl<Module, Fingerprint> CacheRegistration<Module, Fingerprint> {
    fn begin_deinit(&self) {
        let mut guard = self.cache.lock();
        if matches!(
            guard.entries.get(&self.key),
            Some(EntryState::Loaded { id, .. }) if *id == self.id
        ) {
            guard
                .entries
                .insert(self.key.clone(), EntryState::Deinitializing { id: self.id });
        }
    }

    fn finish_deinit(&self) {
        let mut guard = self.cache.lock();
        if matches!(
            guard.entries.get(&self.key),
            Some(EntryState::Deinitializing { id }) if *id == self.id
        ) {
            guard.entries.remove(&self.key);
        }
        self.cache.cvar.notify_all();
    }

    /// Execute `run_deinit` while `key` is marked `Deinitializing`, then
    /// remove the entry and wake waiting `open` callers even on unwind.
    fn teardown(self, run_deinit: impl FnOnce()) {
        self.begin_deinit();
        let _finish = FinishDeinitGuard { registration: self };
        run_deinit();
    }
}

struct FinishDeinitGuard<Module, Fingerprint> {
    registration: CacheRegistration<Module, Fingerprint>,
}

impl<Module, Fingerprint> Drop for FinishDeinitGuard<Module, Fingerprint> {
    fn drop(&mut self) {
        self.registration.finish_deinit();
    }
}

// ── Loaded CLAP DSO handle ──────────────────────────────────────────────

/// Owns an initialized `clap_plugin_entry` and the `Library` that backs it.
///
/// `Drop::drop` runs `clap_entry.deinit()` strictly BEFORE `_library` drops
/// (Rust runs `Drop::drop` before dropping fields), so the DSO remains mapped
/// while `deinit` executes and is unloaded only after `deinit` returns.
struct LoadedClapLibrary {
    entry: *const clap_plugin_entry,
    /// `None` only for in-process static-entry test doubles.
    _library: Option<Library>,
}

impl LoadedClapLibrary {
    fn open(bundle_path: &Path, library_path: &Path) -> Result<Self, ClapModuleError> {
        // SAFETY: loading runs the bundle's initializers, which is what hosting
        // or scanning a CLAP bundle means; callers run this on the host's UI
        // thread or inside the bounded scan worker child process.
        let library =
            unsafe { Library::new(library_path) }.map_err(|cause| ClapModuleError::CannotLoad {
                bundle: bundle_path.to_path_buf(),
                cause,
            })?;

        let entry_ptr = {
            // SAFETY: CLAP defines `clap_entry` as an exported
            // `clap_plugin_entry` struct, so reading its symbol address as
            // `*const clap_plugin_entry` matches the ABI; `library` outlives
            // the `Symbol` borrow.
            let entry: libloading::Symbol<'_, *const clap_plugin_entry> = unsafe {
                library.get(b"clap_entry\0")
            }
            .map_err(|cause| ClapModuleError::NoEntrySymbol {
                bundle: bundle_path.to_path_buf(),
                cause,
            })?;
            *entry
        };

        if entry_ptr.is_null() {
            return Err(ClapModuleError::NullEntry {
                bundle: bundle_path.to_path_buf(),
            });
        }

        // SAFETY: `entry_ptr` is non-null (checked above) and points into
        // `library`, which stays loaded for the rest of this function.
        let entry_ref = unsafe { &*entry_ptr };

        let path_c = CString::new(bundle_path.to_string_lossy().as_bytes()).map_err(|_| {
            ClapModuleError::InvalidPath {
                bundle: bundle_path.to_path_buf(),
            }
        })?;

        if let Some(init_fn) = entry_ref.init {
            // SAFETY: `init_fn` is the entry's own `init`, matched as `Some`;
            // it receives the NUL-terminated bundle path kept alive by
            // `path_c`, while `library` stays loaded across the call.
            let ok = unsafe { init_fn(path_c.as_ptr()) };
            if !ok {
                // `init` returned false: the entry never entered the
                // initialized state, so `deinit` must NOT run. Dropping
                // `library` directly unloads the DSO without calling `deinit`.
                drop(library);
                return Err(ClapModuleError::InitRefused {
                    bundle: bundle_path.to_path_buf(),
                });
            }
        }

        Ok(Self {
            entry: entry_ptr,
            _library: Some(library),
        })
    }
}

impl Drop for LoadedClapLibrary {
    fn drop(&mut self) {
        if !self.entry.is_null() {
            // SAFETY: `self.entry` points to an initialized `clap_plugin_entry`
            // whose backing `_library` is still mapped (`Drop::drop` runs
            // before struct fields drop). Every `ClapWrapper` holding this
            // module has already destroyed its `clap_plugin` before dropping
            // its `Arc<ClapModule>`.
            let deinit = unsafe { (*self.entry).deinit };
            if let Some(deinit_fn) = deinit {
                // SAFETY: `deinit_fn` is the initialized entry's own callback,
                // matched as `Some`, called once while `_library` is live.
                unsafe { deinit_fn() };
            }
        }
    }
}

// ── Public shared CLAP module ───────────────────────────────────────────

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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicIsize, AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    struct FakePayload {
        on_drop: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    }

    impl FakePayload {
        fn empty() -> Self {
            Self {
                on_drop: Mutex::new(None),
            }
        }

        fn with_drop(on_drop: impl FnOnce() + Send + 'static) -> Self {
            Self {
                on_drop: Mutex::new(Some(Box::new(on_drop))),
            }
        }
    }

    impl Drop for FakePayload {
        fn drop(&mut self) {
            if let Some(on_drop) = self
                .on_drop
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .take()
            {
                on_drop();
            }
        }
    }

    struct FakeModule<F> {
        payload: Option<FakePayload>,
        registration: Option<CacheRegistration<Self, F>>,
    }

    impl<F> Drop for FakeModule<F> {
        fn drop(&mut self) {
            let payload = self.payload.take();
            match self.registration.take() {
                Some(registration) => registration.teardown(|| drop(payload)),
                None => drop(payload),
            }
        }
    }

    fn unchanged() -> Result<(), ClapModuleError> {
        Ok(())
    }

    fn open_fake<F: Clone + PartialEq>(
        cache: &Arc<SharedModuleCache<FakeModule<F>, F>>,
        key: PathBuf,
        fingerprint: impl FnOnce() -> Result<F, ClapModuleError>,
        load: impl FnOnce() -> Result<FakePayload, ClapModuleError>,
    ) -> Result<Arc<FakeModule<F>>, ClapModuleError> {
        cache.open(key, fingerprint, load, |payload, registration| FakeModule {
            payload: Some(payload),
            registration: Some(registration),
        })
    }

    // ── Basic sharing and refcounting ───────────────────────────────────

    #[test]
    fn a_second_instance_of_one_bundle_shares_the_module_the_first_loaded() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let unloads = Arc::new(AtomicUsize::new(0));
        let make_load = || {
            let loads = Arc::clone(&loads);
            let unloads = Arc::clone(&unloads);
            move || {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok(FakePayload::with_drop(move || {
                    unloads.fetch_add(1, Ordering::SeqCst);
                }))
            }
        };

        let first = open_fake(
            &cache,
            PathBuf::from("/plugins/Fx.clap"),
            unchanged,
            make_load(),
        )
        .expect("first open succeeds");
        let second = open_fake(
            &cache,
            PathBuf::from("/plugins/Fx.clap"),
            unchanged,
            make_load(),
        )
        .expect("second open shares");

        assert_eq!(loads.load(Ordering::SeqCst), 1);
        assert!(Arc::ptr_eq(&first, &second));

        drop(first);
        assert_eq!(
            unloads.load(Ordering::SeqCst),
            0,
            "dropping one sibling must not deinit/unload the shared module"
        );

        drop(second);
        assert_eq!(
            unloads.load(Ordering::SeqCst),
            1,
            "dropping the final sibling must deinit/unload the module once"
        );
    }

    #[test]
    fn reopening_after_the_last_holder_drops_loads_a_fresh_module() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let unloads = Arc::new(AtomicUsize::new(0));
        let make_load = || {
            let loads = Arc::clone(&loads);
            let unloads = Arc::clone(&unloads);
            move || {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok(FakePayload::with_drop(move || {
                    unloads.fetch_add(1, Ordering::SeqCst);
                }))
            }
        };

        let first = open_fake(
            &cache,
            PathBuf::from("/plugins/Fx.clap"),
            unchanged,
            make_load(),
        )
        .expect("first open succeeds");
        drop(first);
        assert_eq!(unloads.load(Ordering::SeqCst), 1);

        let second = open_fake(
            &cache,
            PathBuf::from("/plugins/Fx.clap"),
            unchanged,
            make_load(),
        )
        .expect("reload after drop succeeds");
        assert_eq!(loads.load(Ordering::SeqCst), 2);
        assert_eq!(Arc::strong_count(&second), 1);
        drop(second);
        assert_eq!(unloads.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn two_different_bundles_are_two_distinct_modules() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let make_load = || Ok(FakePayload::empty());

        let reverb = open_fake(
            &cache,
            PathBuf::from("/plugins/Reverb.clap"),
            unchanged,
            make_load,
        )
        .expect("reverb loads");
        let delay = open_fake(
            &cache,
            PathBuf::from("/plugins/Delay.clap"),
            unchanged,
            make_load,
        )
        .expect("delay loads");

        assert!(!Arc::ptr_eq(&reverb, &delay));
    }

    #[test]
    fn a_failed_init_does_not_poison_the_cache_and_never_calls_deinit() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let deinits = Arc::new(AtomicUsize::new(0));

        let refused = open_fake(
            &cache,
            PathBuf::from("/plugins/Broken.clap"),
            unchanged,
            || {
                Err(ClapModuleError::InitRefused {
                    bundle: PathBuf::from("/plugins/Broken.clap"),
                })
            },
        );
        assert!(matches!(refused, Err(ClapModuleError::InitRefused { .. })));
        assert_eq!(deinits.load(Ordering::SeqCst), 0);
        assert!(
            cache.lock().entries.is_empty(),
            "failed init must leave no reservation or dead entry behind"
        );

        let deinits_for_drop = Arc::clone(&deinits);
        let recovered = open_fake(
            &cache,
            PathBuf::from("/plugins/Broken.clap"),
            unchanged,
            || {
                Ok(FakePayload::with_drop(move || {
                    deinits_for_drop.fetch_add(1, Ordering::SeqCst);
                }))
            },
        )
        .expect("subsequent open after init refusal must succeed");
        drop(recovered);
        assert_eq!(deinits.load(Ordering::SeqCst), 1);
    }

    // ── Concurrency and drop-vs-open serialization ──────────────────────

    /// A concurrent `open` arriving while the last holder is mid-`deinit` must
    /// wait until `deinit` and `Library` unload finish before running `init`.
    #[test]
    fn concurrent_open_waits_for_in_flight_deinit_before_calling_init() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let (deinit_entered_tx, deinit_entered_rx) = mpsc::channel();
        let (allow_deinit_finish_tx, allow_deinit_finish_rx) = mpsc::channel();

        let events_first = Arc::clone(&events);
        let first = open_fake(
            &cache,
            PathBuf::from("/plugins/Race.clap"),
            unchanged,
            || {
                events_first.lock().unwrap().push("init:1");
                let events_drop = Arc::clone(&events_first);
                Ok(FakePayload::with_drop(move || {
                    events_drop.lock().unwrap().push("deinit_start:1");
                    deinit_entered_tx.send(()).unwrap();
                    allow_deinit_finish_rx.recv().unwrap();
                    events_drop.lock().unwrap().push("deinit_end:1");
                }))
            },
        )
        .expect("first open loads");

        let dropper = thread::spawn(move || drop(first));
        deinit_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("first module should enter deinit");

        let cache_reopen = Arc::clone(&cache);
        let events_second = Arc::clone(&events);
        let (reopen_started_tx, reopen_started_rx) = mpsc::channel();
        let (reopen_done_tx, reopen_done_rx) = mpsc::channel();
        let opener = thread::spawn(move || {
            reopen_started_tx.send(()).unwrap();
            let events_load = Arc::clone(&events_second);
            let reopened = open_fake(
                &cache_reopen,
                PathBuf::from("/plugins/Race.clap"),
                unchanged,
                || {
                    events_load.lock().unwrap().push("init:2");
                    let events_drop = Arc::clone(&events_load);
                    Ok(FakePayload::with_drop(move || {
                        events_drop.lock().unwrap().push("deinit:2");
                    }))
                },
            )
            .expect("reopen succeeds after first deinit finishes");
            reopen_done_tx.send(()).unwrap();
            drop(reopened);
        });

        reopen_started_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("opener thread should start");
        // Verify opener is blocked waiting on `Deinitializing` and has NOT
        // entered `init:2` yet.
        assert!(
            reopen_done_rx
                .recv_timeout(Duration::from_millis(50))
                .is_err(),
            "open must block while the previous module is still deinitializing"
        );
        assert_eq!(
            *events.lock().unwrap(),
            ["init:1", "deinit_start:1"],
            "init:2 must never run before deinit_end:1"
        );

        allow_deinit_finish_tx.send(()).unwrap();
        dropper.join().expect("dropper finishes cleanly");
        opener.join().expect("opener finishes cleanly");

        assert_eq!(
            *events.lock().unwrap(),
            [
                "init:1",
                "deinit_start:1",
                "deinit_end:1",
                "init:2",
                "deinit:2"
            ]
        );
    }

    /// Two threads opening the same bundle concurrently serialize on
    /// `Initializing`: only one runs `init`, and both receive the same `Arc`.
    #[test]
    fn concurrent_opens_of_the_same_bundle_run_init_once_and_share_the_module() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let (init_entered_tx, init_entered_rx) = mpsc::channel();
        let (allow_init_finish_tx, allow_init_finish_rx) = mpsc::channel();

        let cache_a = Arc::clone(&cache);
        let loads_a = Arc::clone(&loads);
        let thread_a = thread::spawn(move || {
            open_fake(
                &cache_a,
                PathBuf::from("/plugins/Sync.clap"),
                unchanged,
                || {
                    loads_a.fetch_add(1, Ordering::SeqCst);
                    init_entered_tx.send(()).unwrap();
                    allow_init_finish_rx.recv().unwrap();
                    Ok(FakePayload::empty())
                },
            )
            .expect("thread A loads")
        });

        init_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("thread A should enter init");

        let cache_b = Arc::clone(&cache);
        let loads_b = Arc::clone(&loads);
        let (b_done_tx, b_done_rx) = mpsc::channel();
        let thread_b = thread::spawn(move || {
            let module = open_fake(
                &cache_b,
                PathBuf::from("/plugins/Sync.clap"),
                unchanged,
                || {
                    loads_b.fetch_add(1, Ordering::SeqCst);
                    Ok(FakePayload::empty())
                },
            )
            .expect("thread B shares module from thread A");
            b_done_tx.send(()).unwrap();
            module
        });

        assert!(
            b_done_rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "thread B must wait while thread A is initializing the same key"
        );
        allow_init_finish_tx.send(()).unwrap();

        let mod_a = thread_a.join().expect("thread A finishes");
        let mod_b = thread_b.join().expect("thread B finishes");

        assert_eq!(loads.load(Ordering::SeqCst), 1);
        assert!(Arc::ptr_eq(&mod_a, &mod_b));
    }

    /// If the initializing thread fails, a concurrent waiter wakes up and runs
    /// its own load cleanly instead of hanging or observing a poisoned entry.
    #[test]
    fn waiter_on_failed_concurrent_init_wakes_and_loads_cleanly() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let (init_entered_tx, init_entered_rx) = mpsc::channel();
        let (allow_fail_tx, allow_fail_rx) = mpsc::channel();

        let cache_a = Arc::clone(&cache);
        let thread_a = thread::spawn(move || {
            open_fake(
                &cache_a,
                PathBuf::from("/plugins/Flaky.clap"),
                unchanged,
                || {
                    init_entered_tx.send(()).unwrap();
                    allow_fail_rx.recv().unwrap();
                    Err(ClapModuleError::InitRefused {
                        bundle: PathBuf::from("/plugins/Flaky.clap"),
                    })
                },
            )
        });

        init_entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("thread A enters init");

        let cache_b = Arc::clone(&cache);
        let (b_started_tx, b_started_rx) = mpsc::channel();
        let (b_done_tx, b_done_rx) = mpsc::channel();
        let thread_b = thread::spawn(move || {
            b_started_tx.send(()).unwrap();
            let result = open_fake(
                &cache_b,
                PathBuf::from("/plugins/Flaky.clap"),
                unchanged,
                || Ok(FakePayload::empty()),
            );
            b_done_tx.send(()).unwrap();
            result
        });

        b_started_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("thread B starts");
        assert!(
            b_done_rx.recv_timeout(Duration::from_millis(50)).is_err(),
            "thread B must wait while thread A is initializing the same key"
        );

        allow_fail_tx.send(()).unwrap();
        assert!(matches!(
            thread_a.join().expect("thread A joins"),
            Err(ClapModuleError::InitRefused { .. })
        ));
        let mod_b = thread_b
            .join()
            .expect("thread B joins")
            .expect("thread B succeeds after thread A fails");
        drop(mod_b);
        assert!(cache.lock().entries.is_empty());
    }

    /// Stress concurrent open/drop cycles across multiple threads on one key:
    /// active module count must stay strictly in {0, 1}, `init` and `deinit`
    /// must never overlap, and total inits must equal total deinits at rest.
    #[test]
    fn concurrent_open_and_drop_stress_never_double_inits_or_prematurely_deinits() {
        let cache = SharedModuleCache::<FakeModule<()>, ()>::new();
        let active_modules = Arc::new(AtomicIsize::new(0));
        let in_transition = Arc::new(AtomicUsize::new(0));
        let total_inits = Arc::new(AtomicUsize::new(0));
        let total_deinits = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..6 {
            let cache = Arc::clone(&cache);
            let active_modules = Arc::clone(&active_modules);
            let in_transition = Arc::clone(&in_transition);
            let total_inits = Arc::clone(&total_inits);
            let total_deinits = Arc::clone(&total_deinits);
            handles.push(thread::spawn(move || {
                for _ in 0..80 {
                    let active_for_load = Arc::clone(&active_modules);
                    let transition_for_load = Arc::clone(&in_transition);
                    let inits_for_load = Arc::clone(&total_inits);
                    let deinits_for_drop = Arc::clone(&total_deinits);

                    let module = open_fake(
                        &cache,
                        PathBuf::from("/plugins/Stress.clap"),
                        unchanged,
                        || {
                            assert_eq!(
                                transition_for_load.fetch_add(1, Ordering::SeqCst),
                                0,
                                "init overlapped with another init or deinit"
                            );
                            let prior = active_for_load.fetch_add(1, Ordering::SeqCst);
                            assert_eq!(prior, 0, "double init while module was already active");
                            inits_for_load.fetch_add(1, Ordering::SeqCst);
                            transition_for_load.fetch_sub(1, Ordering::SeqCst);

                            let active_for_drop = Arc::clone(&active_for_load);
                            let transition_for_drop = Arc::clone(&transition_for_load);
                            Ok(FakePayload::with_drop(move || {
                                assert_eq!(
                                    transition_for_drop.fetch_add(1, Ordering::SeqCst),
                                    0,
                                    "deinit overlapped with another init or deinit"
                                );
                                let prior = active_for_drop.fetch_sub(1, Ordering::SeqCst);
                                assert_eq!(prior, 1, "deinit ran without matching active init");
                                deinits_for_drop.fetch_add(1, Ordering::SeqCst);
                                transition_for_drop.fetch_sub(1, Ordering::SeqCst);
                            }))
                        },
                    )
                    .expect("stress open succeeds");

                    // Hold the module briefly while sibling threads churn.
                    assert_eq!(
                        active_modules.load(Ordering::SeqCst),
                        1,
                        "module must remain initialized while this holder is alive"
                    );
                    thread::yield_now();
                    drop(module);
                }
            }));
        }

        for handle in handles {
            handle.join().expect("stress worker must not panic");
        }

        assert_eq!(active_modules.load(Ordering::SeqCst), 0);
        assert_eq!(
            total_inits.load(Ordering::SeqCst),
            total_deinits.load(Ordering::SeqCst)
        );
        assert!(total_inits.load(Ordering::SeqCst) > 0);
        assert!(cache.lock().entries.is_empty());
    }

    // ── File fingerprint semantics (matching vst3_module.rs) ────────────

    struct FixtureDirectory(PathBuf);

    impl FixtureDirectory {
        fn new(test_name: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system clock should be after unix epoch")
                .as_nanos();
            let path = std::env::temp_dir().join(format!(
                "sourdaw-clap-module-{test_name}-{}-{unique}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("fixture directory is creatable");
            Self(path)
        }

        fn write(&self, relative: &Path, contents: &[u8]) -> PathBuf {
            let path = self.0.join(relative);
            let parent = path.parent().expect("fixture file has a parent");
            fs::create_dir_all(parent).expect("fixture parent is creatable");
            fs::write(&path, contents).expect("fixture file is writable");
            path
        }

        fn replace(&self, path: &Path, contents: &[u8]) {
            let staged = self.0.join("staged-update");
            fs::write(&staged, contents).expect("staged build is writable");
            fs::rename(&staged, path).expect("staged build replaces the old one");
        }
    }

    impl Drop for FixtureDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn an_unchanged_module_file_is_shared() {
        let fixture = FixtureDirectory::new("unchanged-file");
        let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
        let cache =
            SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let make_load = || {
            let loads = Arc::clone(&loads);
            move || {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok(FakePayload::empty())
            }
        };

        let first = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .expect("first loads");
        let second = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .expect("unchanged file shares module");

        assert_eq!(loads.load(Ordering::SeqCst), 1);
        assert!(Arc::ptr_eq(&first, &second));
    }

    #[test]
    fn a_module_file_replaced_while_its_old_image_is_held_is_refused() {
        let fixture = FixtureDirectory::new("replaced-held");
        let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
        let cache =
            SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let unloads = Arc::new(AtomicUsize::new(0));
        let make_load = || {
            let loads = Arc::clone(&loads);
            let unloads = Arc::clone(&unloads);
            move || {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok(FakePayload::with_drop(move || {
                    unloads.fetch_add(1, Ordering::SeqCst);
                }))
            }
        };

        let old_build = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .expect("old build loads");
        fixture.replace(&module_file, b"build 2, rebuilt");

        let refusal = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .err()
        .expect("a replaced file must not be answered with the resident old image");

        assert!(
            matches!(&refusal, ClapModuleError::SharedBuildOutdated { key } if *key == module_file),
            "{refusal:?}"
        );
        assert_eq!(
            refusal.to_string(),
            format!(
                "An older build of {} is still loaded by another instance; remove those \
                 instances or restart Sourdaw to load the updated plugin",
                module_file.display()
            )
        );
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        assert_eq!(unloads.load(Ordering::SeqCst), 0);
        drop(old_build);
        assert_eq!(unloads.load(Ordering::SeqCst), 1);
    }

    #[cfg(unix)]
    #[test]
    fn a_same_size_same_age_replacement_is_told_apart_by_file_identity() {
        let fixture = FixtureDirectory::new("replaced-same-size");
        let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
        let cache =
            SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let make_load = || {
            let loads = Arc::clone(&loads);
            move || {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok(FakePayload::empty())
            }
        };

        let old_build = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .expect("old build loads");
        let original_modified = fs::metadata(&module_file)
            .and_then(|metadata| metadata.modified())
            .expect("original age is readable");
        let staged = fixture.write(Path::new("staged-update"), b"build 2");
        fs::File::options()
            .write(true)
            .open(&staged)
            .and_then(|file| file.set_modified(original_modified))
            .expect("replacement takes original age");
        fs::rename(&staged, &module_file).expect("replacement replaces original");

        let reopened = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        );
        assert!(
            matches!(reopened, Err(ClapModuleError::SharedBuildOutdated { .. })),
            "same-size same-age replacement must be detected via Unix dev+ino"
        );
        assert_eq!(loads.load(Ordering::SeqCst), 1);
        drop(old_build);
    }

    #[test]
    fn a_replaced_module_file_loads_fresh_once_the_old_image_is_released() {
        let fixture = FixtureDirectory::new("replaced-released");
        let module_file = fixture.write(Path::new("Fx.clap"), b"build 1");
        let cache =
            SharedModuleCache::<FakeModule<ModuleFileFingerprint>, ModuleFileFingerprint>::new();
        let loads = Arc::new(AtomicUsize::new(0));
        let make_load = || {
            let loads = Arc::clone(&loads);
            move || {
                loads.fetch_add(1, Ordering::SeqCst);
                Ok(FakePayload::empty())
            }
        };

        let old_build = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .expect("old build loads");
        fixture.replace(&module_file, b"build 2, rebuilt");
        drop(old_build);

        let new_build = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .expect("new build loads after old build drops");
        let shared = open_fake(
            &cache,
            module_file.clone(),
            || module_file_fingerprint(&module_file),
            make_load(),
        )
        .expect("new build is now shared");

        assert_eq!(loads.load(Ordering::SeqCst), 2);
        assert!(Arc::ptr_eq(&new_build, &shared));
    }

    /// Dropping the original holder while a second caller is inside the
    /// fingerprint-mismatch check must not deadlock when the second caller
    /// drops the upgraded `Arc`.
    #[test]
    fn dropping_the_last_sibling_during_fingerprint_mismatch_does_not_deadlock() {
        let cache = SharedModuleCache::<FakeModule<u32>, u32>::new();
        let unloads = Arc::new(AtomicUsize::new(0));
        let unloads_drop = Arc::clone(&unloads);

        let old = open_fake(
            &cache,
            PathBuf::from("/plugins/DeadlockProbe.clap"),
            || Ok(1),
            || {
                Ok(FakePayload::with_drop(move || {
                    unloads_drop.fetch_add(1, Ordering::SeqCst);
                }))
            },
        )
        .expect("old build loads");

        let mut old_slot = Some(old);
        let refusal = open_fake(
            &cache,
            PathBuf::from("/plugins/DeadlockProbe.clap"),
            || {
                // Drop the original holder right after `open` upgraded the Arc
                // and released the cache mutex — making `open`'s local `live`
                // the final Arc!
                drop(old_slot.take());
                Ok(2)
            },
            || Ok(FakePayload::empty()),
        );

        assert!(matches!(
            refusal,
            Err(ClapModuleError::SharedBuildOutdated { .. })
        ));
        assert_eq!(unloads.load(Ordering::SeqCst), 1);
        assert!(cache.lock().entries.is_empty());
    }
}
