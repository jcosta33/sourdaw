//! Process-wide CLAP module cache and the per-key init/deinit lifecycle.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};

use super::error::ClapModuleError;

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
pub(super) struct SharedModuleCache<Module, Fingerprint> {
    state: Mutex<CacheState<Module, Fingerprint>>,
    cvar: Condvar,
}

impl<Module, Fingerprint> SharedModuleCache<Module, Fingerprint> {
    pub(super) fn new() -> Arc<Self> {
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
    pub(super) fn open<Loaded>(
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
pub(super) struct CacheRegistration<Module, Fingerprint> {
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
    pub(super) fn teardown(self, run_deinit: impl FnOnce()) {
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

#[cfg(test)]
mod tests;
