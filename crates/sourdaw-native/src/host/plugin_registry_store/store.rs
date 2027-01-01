//! `PluginRegistryStore`: lifecycle, hydrate, lookup, adoption, reuse and scan consumption.

use super::*;

/// The registry file, and what this process has read from it.
pub struct PluginRegistryStore {
    /// `None` for a store with no file behind it: every operation becomes a
    /// no-op and the registry lives and dies with the process.
    pub(super) location: Option<PathBuf>,
    pub(super) stored: Mutex<StoredRegistry>,
    /// Signalled whenever a [`RescanAttempt`] settles or is dropped, under
    /// `stored`'s lock: what [`PluginRegistryStore::wait_for_rescan`] parks on.
    pub(super) rescan_settled: Condvar,
}

impl PluginRegistryStore {
    /// The registry file in the platform's app-data directory, or the runtime
    /// scope's refusal.
    pub fn at_default_location() -> Result<Self, RuntimeScopeRefusal> {
        Ok(Self::new(default_registry_location()?))
    }

    /// A store over an explicit file.
    pub fn at(location: PathBuf) -> Self {
        Self::new(Some(location))
    }

    /// A store with no file: nothing is read, nothing is written.
    pub fn in_memory_only() -> Self {
        Self::new(None)
    }

    pub(super) fn new(location: Option<PathBuf>) -> Self {
        Self {
            location,
            stored: Mutex::new(StoredRegistry::default()),
            rescan_settled: Condvar::new(),
        }
    }

    /// Read the registry file into `plugin_registry`, once per process.
    ///
    /// Additive: an entry already in the registry — put there by a scan this
    /// session — is never displaced by the file's older view of it.
    ///
    /// Entries are admitted only if the policy still authorizes their path and
    /// the file on disk is the file the scan recorded, at the size and age it
    /// recorded, and its path is not quarantined: a quarantined row stays the
    /// last-known location but is never a registry hit, so a load misses and
    /// is refused as quarantined instead of loading a plugin whose helper just
    /// crashed.
    /// Anything else is a plugin that has been updated, replaced or removed
    /// since, and resolving it would hand activation a path whose contents no
    /// longer match the descriptor id recorded next to it.
    pub fn hydrate_into(
        &self,
        plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
        scan_policy: &PluginScanPolicy,
    ) {
        let mut stored = self.lock_stored();
        if stored.hydrated {
            return;
        }
        stored.hydrated = true;

        let Some(location) = self.location.as_deref() else {
            return;
        };
        let Some(document) = read_registry_document(location) else {
            return;
        };
        stored.entries = document.entries;
        stored.quarantine = document.quarantine;
        stored.scan_consumption = document.scan_consumption;
        stored.last_known_generation = stored.last_known_generation.max(document.generation);
        stored.snapshot_epoch = stored.snapshot_epoch.saturating_add(1);

        let unchanged_entries: Vec<(String, PluginRegistryEntry)> = stored
            .entries
            .iter()
            .filter(|(_, entry)| !stored.quarantine.contains_key(&entry.plugin.path))
            .filter(|(_, entry)| entry_is_still_the_scanned_file(entry, scan_policy))
            .map(|(key, entry)| (key.clone(), entry.as_registry_entry()))
            .collect();
        if unchanged_entries.is_empty() {
            return;
        }

        // Recovered rather than refused, for the reason the scan publisher
        // recovers: the registry is a derived lookup table, so a panic
        // elsewhere leaves nothing here a reader must distrust.
        let mut registry = plugin_registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for (key, entry) in unchanged_entries {
            registry.entry(key).or_insert(entry);
        }
    }

    /// Where the file last saw the plugin behind this registry key, whether or
    /// not hydration was willing to resolve it.
    pub fn last_known_entry(&self, plugin_id: &str) -> Option<PersistedPluginEntry> {
        self.lock_stored().entries.get(plugin_id).cloned()
    }

    /// Take the file's row for `plugin_id` unless this process has a decision
    /// about it that the file does not carry yet.
    ///
    /// The scan runs in its own process, so the file gains a row for a plugin
    /// the user just scanned, or rescanned at a new path, after this process
    /// hydrated. The file's row replaces whatever this process holds for the
    /// key — a hydrated row the file has since superseded included — as that
    /// plugin's last-known location, and joins `plugin_registry` too when it is
    /// not quarantined, in this process's view or the file's, and its plugin
    /// file is still the one the row recorded. A key in `entries_touched` is
    /// left alone: a decision made here and not yet written outranks the file,
    /// and so does a completed scan here whose removals cover the row's path.
    /// When the file has no row, nothing changes.
    pub fn adopt_entry_written_elsewhere(
        &self,
        plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
        scan_policy: &PluginScanPolicy,
        plugin_id: &str,
    ) {
        self.adopt_entry_written_elsewhere_inner(plugin_registry, scan_policy, plugin_id, || {});
    }

    #[cfg(test)]
    pub(super) fn adopt_entry_written_elsewhere_after_disk_read(
        &self,
        plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
        scan_policy: &PluginScanPolicy,
        plugin_id: &str,
        after_disk_read: impl FnOnce(),
    ) {
        let mut hook = Some(after_disk_read);
        self.adopt_entry_written_elsewhere_inner(
            plugin_registry,
            scan_policy,
            plugin_id,
            move || {
                if let Some(hook) = hook.take() {
                    hook();
                }
            },
        );
    }

    #[cfg(test)]
    pub(super) fn adopt_entry_written_elsewhere_on_every_disk_read(
        &self,
        plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
        scan_policy: &PluginScanPolicy,
        plugin_id: &str,
        after_disk_read: impl FnMut(),
    ) {
        self.adopt_entry_written_elsewhere_inner(
            plugin_registry,
            scan_policy,
            plugin_id,
            after_disk_read,
        );
    }

    pub(super) fn adopt_entry_written_elsewhere_inner(
        &self,
        plugin_registry: &Mutex<HashMap<String, PluginRegistryEntry>>,
        scan_policy: &PluginScanPolicy,
        plugin_id: &str,
        mut after_disk_read: impl FnMut(),
    ) {
        const MAX_ADOPTION_ATTEMPTS: usize = 4;

        let Some(location) = self.location.as_deref() else {
            return;
        };

        for _ in 0..MAX_ADOPTION_ATTEMPTS {
            let start_epoch = {
                let stored = self.lock_stored();
                if stored.entries_touched.contains(plugin_id) {
                    return;
                }
                stored.snapshot_epoch
            };
            let Some(document) = read_registry_document(location) else {
                return;
            };
            let Some(entry) = document.entries.get(plugin_id) else {
                return;
            };
            after_disk_read();

            let mut stored = self.lock_stored();
            if stored.snapshot_epoch != start_epoch {
                continue;
            }
            if document.generation < stored.last_known_generation {
                return;
            }
            if stored.entries_touched.contains(plugin_id) {
                return;
            }
            if stored
                .entries
                .get(plugin_id)
                .is_some_and(|existing| existing.written_generation > entry.written_generation)
            {
                return;
            }
            let quarantined = stored.quarantine.contains_key(&entry.plugin.path)
                || document.quarantine.contains_key(&entry.plugin.path);
            // A completed scan here found this plugin gone and the file does not
            // say so yet; persist removes the row, so adopting it now would undo
            // the scan. A quarantined row survives a scan, as in `persist`.
            if !quarantined
                && !stored
                    .pending_removals
                    .keeps(Path::new(&entry.plugin.path), entry.written_generation)
            {
                return;
            }
            let replaces_existing = stored
                .entries
                .get(plugin_id)
                .is_some_and(|existing| entry.written_generation > existing.written_generation);
            stored.entries.insert(plugin_id.to_string(), entry.clone());
            if document.generation > stored.last_known_generation {
                stored.last_known_generation = document.generation;
                stored.snapshot_epoch = stored.snapshot_epoch.saturating_add(1);
            }
            if quarantined || !entry_is_still_the_scanned_file(entry, scan_policy) {
                return;
            }
            let mut registry = plugin_registry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if replaces_existing {
                registry.insert(plugin_id.to_string(), entry.as_registry_entry());
            } else {
                registry
                    .entry(plugin_id.to_string())
                    .or_insert_with(|| entry.as_registry_entry());
            }
            return;
        }
    }

    #[cfg(test)]
    pub(super) fn has_unwritten_decision(&self, plugin_id: &str) -> bool {
        self.lock_stored().entries_touched.contains(plugin_id)
    }

    /// The rows a fresh scan of `path` would only reproduce, or nothing.
    ///
    /// `Some` means the file at `path` is the file the scan that wrote these
    /// rows recorded, at the size and age it recorded, the policy still
    /// authorizes it, and every row for it came from an instance inspection
    /// that ran and answered. A caller holding that may publish the rows, with
    /// the fingerprint returned beside them, instead of spawning the helpers
    /// again: the fingerprint is the one the rows recorded, which this check
    /// has just found the file still carries.
    ///
    /// The inspection condition is what makes the reuse converge rather than
    /// freeze. A row whose inspection was refused, or never ran at all, records
    /// less than a scan can learn about that file — so it is rescanned on every
    /// run until one of them answers, instead of pinning an incomplete answer
    /// for as long as the file sits still.
    ///
    /// All-or-nothing per file, because the rows of one bundle are one scan's
    /// output: reusing the answered half and re-inspecting the rest would
    /// publish a list assembled from two different reads of the same file.
    pub fn reusable_rows(
        &self,
        path: &Path,
        scan_policy: &PluginScanPolicy,
    ) -> Option<(Vec<ScannedPlugin>, FileFingerprint)> {
        let path_as_scanned = path.display().to_string();
        let stored = self.lock_stored();
        let mut rows: Vec<&PersistedPluginEntry> = stored
            .entries
            .values()
            .filter(|entry| entry.plugin.path == path_as_scanned)
            .collect();
        if rows.is_empty() {
            return None;
        }
        if !rows
            .iter()
            .all(|entry| entry_is_still_the_scanned_file(entry, scan_policy))
        {
            return None;
        }
        if !rows
            .iter()
            .all(|entry| entry.instance_inspection_answered())
        {
            return None;
        }

        rows.sort_by_key(|entry| entry.bundle_position);
        let fingerprint = rows[0].recorded_fingerprint()?;
        // One plugin holds a row under each key it answers to, and the scan
        // result carries it once.
        let mut published = BTreeSet::new();
        Some((
            rows.into_iter()
                .filter(|entry| published.insert(entry.plugin.id.clone()))
                .map(|entry| entry.plugin.clone())
                .collect(),
            fingerprint,
        ))
    }

    /// The most free space a recent scan helper run of `path` consumed, or
    /// `None` when no run inside [`SCAN_CONSUMPTION_WINDOW_MS`] of `now_ms` was
    /// measured.
    pub fn recent_scan_consumption(&self, path: &Path, now_ms: u64) -> Option<u64> {
        self.lock_stored()
            .scan_consumption
            .get(&path.display().to_string())
            .filter(|measured| measured.is_recent(now_ms))
            .map(|measured| measured.consumed_bytes)
    }

    /// Remember `consumed_bytes`, what a scan helper run of `path` measured at
    /// `now_ms` consumed, if it is the largest recent one for that binary.
    ///
    /// Every expired measurement is dropped on the way, so the column holds only
    /// binaries scanned inside the window.
    pub fn record_scan_consumption(&self, path: &Path, consumed_bytes: u64, now_ms: u64) {
        let key = path.display().to_string();
        let mut stored = self.lock_stored();
        let expired: Vec<String> = stored
            .scan_consumption
            .iter()
            .filter(|(_, measured)| !measured.is_recent(now_ms))
            .map(|(key, _)| key.clone())
            .collect();
        for expired_key in expired {
            stored.scan_consumption.remove(&expired_key);
            stored.scan_consumption_touched.insert(expired_key);
        }
        let earlier_had_more = stored
            .scan_consumption
            .get(&key)
            .is_some_and(|earlier| earlier.consumed_bytes >= consumed_bytes);
        if earlier_had_more {
            return;
        }
        stored.scan_consumption.insert(
            key.clone(),
            PersistedScanConsumption {
                consumed_bytes,
                observed_at_ms: now_ms,
            },
        );
        stored.scan_consumption_touched.insert(key);
    }

    pub(super) fn lock_stored(&self) -> std::sync::MutexGuard<'_, StoredRegistry> {
        self.stored
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
