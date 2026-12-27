//! `PluginRegistryStore`: lifecycle, hydrate, rescan, quarantine and persist API.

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

    /// How many roots and paths the unwritten completed-scan removals hold.
    #[cfg(test)]
    pub(super) fn pending_removal_extent(&self) -> (usize, usize) {
        let stored = self.lock_stored();
        (
            stored.pending_removals.roots.len(),
            stored.pending_removals.paths.len(),
        )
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

    /// Whether `path` is currently quarantined, and why.
    pub fn is_quarantined(&self, path: &Path) -> Option<PersistedQuarantineEntry> {
        self.lock_stored()
            .quarantine
            .get(&path.display().to_string())
            .cloned()
    }

    /// The quarantine a load must honour for `path` right now, whichever
    /// process wrote it and whenever this one hydrated.
    ///
    /// A key this process has decided about and not yet written answers from
    /// that decision. Every other key answers from the file's quarantine column,
    /// read fresh: the scan runs in another process, and a binary it quarantined
    /// after this process hydrated must not load here on the strength of an
    /// older view.
    /// Only when the registry file does not exist (`NotFound`) does this fall
    /// back to this process's in-memory record. Any existing file that cannot
    /// be read, is malformed or oversized, uses another schema, or lacks the
    /// quarantine column refuses the load with a distinct verification-failure
    /// reason rather than failing open.
    pub fn quarantine_in_force(&self, path: &Path) -> Option<PersistedQuarantineEntry> {
        self.quarantine_in_force_within_byte_bound(path, MAX_REGISTRY_FILE_BYTES)
    }

    pub(super) fn quarantine_in_force_within_byte_bound(
        &self,
        path: &Path,
        max_bytes: u64,
    ) -> Option<PersistedQuarantineEntry> {
        let key = path.display().to_string();
        let location = {
            let stored = self.lock_stored();
            match self.location.as_deref() {
                Some(location) if !stored.quarantine_touched.contains(&key) => location,
                _ => return stored.quarantine.get(&key).cloned(),
            }
        };
        let verification_refusal = |reason: String| {
            Some(PersistedQuarantineEntry {
                path: key.clone(),
                reason,
                quarantined_at_ms: 0,
            })
        };
        match read_registry_file_contents_within_byte_bound::<QuarantineColumn>(location, max_bytes)
        {
            RegistryFileContents::Missing => self.lock_stored().quarantine.get(&key).cloned(),
            RegistryFileContents::Unreadable(error) => verification_refusal(format!(
                "Cannot verify plugin quarantine: cannot read {}: {error}",
                location.display()
            )),
            RegistryFileContents::Malformed => verification_refusal(format!(
                "Cannot verify plugin quarantine: {} is malformed",
                location.display()
            )),
            RegistryFileContents::PastByteBound => verification_refusal(format!(
                "Cannot verify plugin quarantine: {} exceeds the maximum registry size",
                location.display()
            )),
            RegistryFileContents::Parsed(column)
                if column.schema_version != SCAN_REGISTRY_SCHEMA_VERSION =>
            {
                verification_refusal(format!(
                    "Cannot verify plugin quarantine: {} uses unsupported schema version {}",
                    location.display(),
                    column.schema_version
                ))
            }
            RegistryFileContents::Parsed(column) => match column.quarantine {
                Some(column) => column.get(&key).cloned(),
                None => verification_refusal(format!(
                    "Cannot verify plugin quarantine: {} is missing the quarantine column",
                    location.display()
                )),
            },
        }
    }

    /// Record a scan helper's process-level failure against `path`, replacing
    /// any earlier record for it.
    ///
    /// Called only for a crash or a timeout — see
    /// `ScanFailure::is_process_failure` — never for a data-level
    /// refusal, so a candidate that merely failed to parse is retried on every
    /// ordinary scan rather than blacklisted from one bad read.
    pub fn quarantine_failure(&self, path: &Path, reason: String, quarantined_at_ms: u64) {
        let key = path.display().to_string();
        let mut stored = self.lock_stored();
        stored.quarantine.insert(
            key.clone(),
            PersistedQuarantineEntry {
                path: key.clone(),
                reason,
                quarantined_at_ms,
            },
        );
        stored.quarantine_touched.insert(key);
    }

    /// Clear `path`'s quarantine record, if it has one.
    ///
    /// Called before a retry's helper runs — never after — so a fresh crash
    /// re-quarantines from a clean slate and a clean scan leaves nothing
    /// behind.
    pub fn clear_quarantine(&self, path: &Path) {
        let key = path.display().to_string();
        let mut stored = self.lock_stored();
        stored.quarantine.remove(&key);
        stored.quarantine_touched.insert(key);
    }

    /// Every currently quarantined binary, for the scan response.
    pub fn quarantined_snapshot(&self) -> Vec<PersistedQuarantineEntry> {
        self.lock_stored().quarantine.values().cloned().collect()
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

    /// Drop quarantine records this scan proves gone from disk.
    ///
    /// `keeps_quarantine_row` is deliberately not
    /// [`apply_completed_scan_removals`](Self::apply_completed_scan_removals)'s
    /// predicate reused: that one drops a registry entry the instant its root
    /// is scanned, which for a *skipped* quarantined candidate would clear the
    /// record on this very scan and let the next default scan retry the crash
    /// quarantine exists to stop retrying silently (AC-002). The caller's
    /// predicate must only say a path is gone when the scan actually walked
    /// its containing root and did not find it there.
    pub fn apply_quarantine_removals(&self, keeps_quarantine_row: impl Fn(&Path) -> bool) {
        let mut stored = self.lock_stored();
        let removed_keys: Vec<String> = stored
            .quarantine
            .iter()
            .filter(|(_, entry)| !keeps_quarantine_row(Path::new(&entry.path)))
            .map(|(key, _)| key.clone())
            .collect();
        stored
            .quarantine
            .retain(|_, entry| keeps_quarantine_row(Path::new(&entry.path)));
        stored.quarantine_touched.extend(removed_keys);
    }

    /// Claim the targeted rescan a registry key gets this process: one, and
    /// one more only when the first one's helper timed out, which decided
    /// nothing about the plugin. A key whose retry times out as well answers
    /// with a recorded refusal like any other.
    ///
    /// The in-memory registry is the only thing bounding how often activation
    /// asks for a plugin it cannot resolve, and it bounds nothing: the frontend
    /// rebuilds a project's live strip on every transport start and fires an
    /// activation per external device, so a project whose plugins have all
    /// moved asks again on every Play. Without this record each of those asks
    /// spawns its own scan-worker child process, up to the rescan timeout each,
    /// and `load_plugin` is holding a fair `RwLock` in read mode the whole time
    /// — one queued writer behind them stalls every later reader.
    ///
    /// A concurrent caller for the same key is told [`RescanClaim::InProgress`]
    /// and does not start a second rescan. It waits for the first one through
    /// [`Self::wait_for_rescan`] and then reads the answer that caller
    /// published: the same project activating the same plugin twice at once —
    /// two devices of one plugin, a strip rebuilt while an activation is in
    /// flight — must load both, not fail one because the other got there first.
    pub fn claim_rescan(&self, plugin_id: &str) -> RescanClaim<'_> {
        let mut stored = self.lock_stored();
        let after_timeout = match stored.resolutions.get(plugin_id) {
            Some(ResolutionOutcome::Refused(reason)) => {
                return RescanClaim::Refused(reason.clone())
            }
            Some(ResolutionOutcome::InProgress) => return RescanClaim::InProgress,
            Some(ResolutionOutcome::TimedOutOnce) => true,
            None => false,
        };
        stored
            .resolutions
            .insert(plugin_id.to_string(), ResolutionOutcome::InProgress);
        drop(stored);

        RescanClaim::Granted(RescanAttempt {
            store: self,
            plugin_id: plugin_id.to_string(),
            after_timeout,
            settled: false,
        })
    }

    /// Apply a completed scan's removals to the persisted view.
    ///
    /// `scope` is the scan publisher's own retention rule, and it has to run
    /// here as well as against the in-memory registry.
    /// [`persist`](Self::persist) unions the live registry over this view, so a
    /// row the scan legitimately dropped — a plugin uninstalled from a root the
    /// scan covered — would otherwise be written straight back out of the
    /// view's own copy and outlive the deletion forever.
    ///
    /// Recorded rescan refusals are dropped too. Every one of them predates
    /// this scan, and the scan is a fresh authoritative look at the same disk:
    /// a plugin that was missing an hour ago and is indexed now must not keep
    /// answering from the older verdict.
    ///
    /// A row whose path is quarantined is kept whatever the predicate says. A
    /// quarantined candidate is scanned but publishes nothing, so the
    /// predicate reads it as gone; dropping the row would erase the
    /// last-known location the activation miss path needs to refuse the load
    /// as quarantined rather than as unknown, and ordinary scans skip the
    /// candidate so nothing would ever restore it. Quarantine keys are the candidate path's display
    /// string, the same string a row stores as its `plugin.path`.
    ///
    /// The scope is also kept, folded into a bounded set of removed roots and
    /// paths, until the next successful [`persist`](Self::persist), which applies it to the rows the other process wrote to the file after
    /// this one hydrated: a row this view never held is still a row for a
    /// plugin this scan found gone.
    pub fn apply_completed_scan_removals(&self, scope: CompletedScanScope) {
        let disk_generation = self
            .location
            .as_deref()
            .and_then(read_registry_generation)
            .unwrap_or(0);
        let mut guard = self.lock_stored();
        let stored = &mut *guard;
        let cutoff_generation = disk_generation.max(stored.last_known_generation);
        let removed: Vec<String> = stored
            .entries
            .iter()
            .filter(|(_, entry)| {
                !stored.quarantine.contains_key(&entry.plugin.path)
                    && !scope.keeps(Path::new(&entry.plugin.path))
            })
            .map(|(key, _)| key.clone())
            .collect();
        for key in removed {
            stored.entries.remove(&key);
            stored.entries_touched.remove(&key);
        }
        stored.resolutions.clear();
        if self.location.is_some() {
            stored.pending_removals.record(&scope, cutoff_generation);
        }
        stored.snapshot_epoch = stored.snapshot_epoch.saturating_add(1);
    }

    /// Write these scan rows to the file, merged over what the file already
    /// holds.
    ///
    /// A union, not a replacement. What one caller scanned is not the whole
    /// truth about the file: hydration deliberately refuses stale rows while
    /// keeping them as last-known locations, and a targeted rescan publishes
    /// exactly one plugin. Replacing the document with one caller's rows alone
    /// deleted every row hydration had refused — so a user whose plugins had
    /// all been updated in place lost every last-known location the moment one
    /// of them resolved, and every other plugin's activation fell into the
    /// "no scanned location is recorded" dead end this module exists to close.
    ///
    /// The entries written are the file's current rows, read once, with this
    /// process's decisions not yet written laid over them: the rows it scanned
    /// and the removals
    /// [`apply_completed_scan_removals`](Self::apply_completed_scan_removals)
    /// made here, and then those scans' scopes applied to the file's rows that
    /// no decision here covers. Rows the other process wrote that this process
    /// has decided nothing about are kept, and a persist applies this process's
    /// completed-scan removals to them.
    ///
    /// A decision made here and not yet written outranks every file row for
    /// its key, including one the other process wrote after the decision,
    /// until this process writes: the file cannot say which came later. A
    /// successful write empties every decision — rows, removals, quarantine and
    /// consumption keys — so a value written once stops outranking the file and
    /// a later write by the other process stands.
    ///
    /// The read, merge, write and rename run under an exclusive advisory lock
    /// on a sidecar file beside the registry ([`lock_registry_file`]), which
    /// every store over the file takes, in this process or the other one.
    /// Without it both processes could read one version and the later rename
    /// would drop the earlier one's rows. Readers take no lock: the rename is
    /// atomic, so they see one whole version. Nothing is written when the lock
    /// cannot be taken or the file exists and cannot be read — a transient I/O
    /// failure must not write a file missing every row and quarantine record
    /// the other process owns. Memory then stays ahead of disk with every
    /// decision still pending, and the next persist writes them. A missing file
    /// is the first-run state and merges over nothing. A file that reads but is
    /// malformed, from another schema or oversized is a corrupt or foreign file
    /// rather than a sibling's half-written one, since every sibling write is
    /// an atomic rename under the lock, so it is replaced as before: by this
    /// process's view, over whatever keyed columns it still yields.
    ///
    /// Each row is written with the fingerprint it carries, and this function
    /// never stats the file itself: the caller fingerprinted the file while its
    /// helper read it, which is the only moment the fingerprint describes the
    /// file the row's answer came from (see [`ScanRow`]). It is the same value
    /// the caller published to the in-memory registry, so the two never
    /// disagree about which file a row describes.
    ///
    /// A row carrying no fingerprint is dropped, not kept: the scan publisher
    /// applies its removals before calling this, so the union source no longer
    /// holds a previous row for that key either. That is the intended outcome
    /// for the case that reaches it — the scanned path is not on disk — and it
    /// is why [`scanned_file_path`] falls back to the scanned path rather than
    /// reporting nothing whenever a *binary* inside it cannot be resolved.
    ///
    /// `rows` is ordered, and the order is what records each plugin's position
    /// in the file it came from — see [`PersistedPluginEntry::bundle_position`].
    ///
    /// Failure is reported and swallowed. A scan that found plugins has already
    /// succeeded for this session, and turning a full disk into a failed scan
    /// would take away the working half too.
    pub fn persist(&self, rows: &[ScanRow]) {
        let Some(location) = self.location.as_deref() else {
            return;
        };

        let mut plugins_seen_per_file: HashMap<&str, u32> = HashMap::new();
        let mut scanned_this_session = BTreeMap::new();
        for row in rows {
            let path = row.plugin.path.as_str();
            let Some(fingerprint) = row.fingerprint else {
                continue;
            };
            let bundle_position = plugins_seen_per_file.entry(path).or_insert(0);
            let entry = PersistedPluginEntry {
                plugin: row.plugin.clone(),
                bundle_position: *bundle_position,
                file_size_bytes: fingerprint.size_bytes,
                file_modified_ms: fingerprint.modified_ms,
                file_identity: Some(fingerprint.identity),
                written_generation: 0,
            };
            *bundle_position += 1;
            for key in &row.keys {
                scanned_this_session.insert(key.clone(), entry.clone());
            }
        }

        {
            let mut stored = self.lock_stored();
            stored
                .entries_touched
                .extend(scanned_this_session.keys().cloned());
            stored.entries.extend(scanned_this_session);
            stored.snapshot_epoch = stored.snapshot_epoch.saturating_add(1);
        }

        // Taken before `stored`, never under it: the other process can hold
        // the file lock for a whole write, and nothing in this process should
        // queue behind that for a lookup.
        let _write_lock = match lock_registry_file(location) {
            Ok(lock) => lock,
            Err(error) => {
                eprintln!(
                    "[Plugin] Could not save the plugin scan registry: cannot lock {}: {error}",
                    registry_lock_location(location).display()
                );
                return;
            }
        };
        let mut stored = self.lock_stored();
        let on_disk = match read_registry_file(location) {
            Ok(on_disk) => on_disk,
            Err(error) => {
                eprintln!(
                    "[Plugin] Could not save the plugin scan registry: cannot read {}: {error}",
                    location.display()
                );
                return;
            }
        };

        // The quarantine column gets the same "never resurrect what a sibling
        // removed, never erase what a sibling added" treatment as `entries`,
        // but by a different mechanism: quarantine decisions are keyed and
        // binary (present or absent), so a union of maps cannot express a
        // clear. Instead, re-read whatever the file currently holds and
        // overlay only the keys this process has itself decided about
        // (`quarantine_touched`) — every other key defers entirely to the
        // fresh disk read, which is how a sibling process's own quarantine or
        // clear survives a persist from this one.
        // `scan_consumption` is keyed the same way and merged the same way.
        let RegistryFileRead {
            generation: on_disk_generation,
            entries: on_disk_entries,
            mut quarantine,
            mut scan_consumption,
        } = on_disk;
        let next_generation = on_disk_generation
            .max(stored.last_known_generation)
            .saturating_add(1);
        let touched_keys: Vec<String> = stored.entries_touched.iter().cloned().collect();
        for key in touched_keys {
            if let Some(entry) = stored.entries.get_mut(&key) {
                entry.written_generation = next_generation;
            }
        }
        overlay_touched_keys(
            &mut quarantine,
            &stored.quarantine,
            &stored.quarantine_touched,
        );
        overlay_touched_keys(
            &mut scan_consumption,
            &stored.scan_consumption,
            &stored.scan_consumption_touched,
        );
        let entries = match on_disk_entries {
            Some(mut entries) => {
                remove_rows_of_completed_scans(&mut entries, &stored, &quarantine);
                overlay_touched_keys(&mut entries, &stored.entries, &stored.entries_touched);
                entries
            }
            None => stored.entries.clone(),
        };

        // This process's rows are already in `stored.entries`, so a failed write
        // leaves memory ahead of disk rather than behind it. That is the
        // recoverable direction: the next persist writes the same rows again,
        // while rolling memory back would drop this scan's rows for the session
        // that just produced them.
        let written = write_registry_document(
            location,
            &PersistedScanRegistryRef {
                schema_version: SCAN_REGISTRY_SCHEMA_VERSION,
                generation: next_generation,
                entries: &entries,
                quarantine: &quarantine,
                scan_consumption: &scan_consumption,
            },
        );
        match written {
            Ok(()) => {
                stored.entries = entries;
                stored.quarantine = quarantine;
                stored.scan_consumption = scan_consumption;
                stored.entries_touched.clear();
                stored.quarantine_touched.clear();
                stored.scan_consumption_touched.clear();
                stored.pending_removals.clear();
                stored.last_known_generation = next_generation;
                stored.snapshot_epoch = stored.snapshot_epoch.saturating_add(1);
            }
            Err(error) => eprintln!("[Plugin] Could not save the plugin scan registry: {error}"),
        }
    }

    /// Block until no rescan of `plugin_id` is in progress, or until `deadline`.
    ///
    /// Answers whether the key settled: `true` when the in-progress marker is
    /// gone — the rescan was refused, resolved, or dropped — and `false` when
    /// the deadline passed with it still in place. A caller that gets `true`
    /// resolves the key again and finds the first caller's answer.
    pub fn wait_for_rescan(&self, plugin_id: &str, deadline: Instant) -> bool {
        let mut stored = self.lock_stored();
        *stored
            .rescan_waiters
            .entry(plugin_id.to_string())
            .or_default() += 1;
        let settled = loop {
            if !matches!(
                stored.resolutions.get(plugin_id),
                Some(ResolutionOutcome::InProgress)
            ) {
                break true;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break false;
            }
            stored = match self.rescan_settled.wait_timeout(stored, remaining) {
                Ok((stored, _)) => stored,
                Err(poisoned) => poisoned.into_inner().0,
            };
        };
        if let Some(waiters) = stored.rescan_waiters.get_mut(plugin_id) {
            *waiters -= 1;
            if *waiters == 0 {
                stored.rescan_waiters.remove(plugin_id);
            }
        }
        settled
    }

    /// How many callers are waiting on `plugin_id`'s rescan right now.
    #[cfg(test)]
    pub(crate) fn rescan_waiters(&self, plugin_id: &str) -> usize {
        self.lock_stored()
            .rescan_waiters
            .get(plugin_id)
            .copied()
            .unwrap_or(0)
    }

    pub(super) fn lock_stored(&self) -> std::sync::MutexGuard<'_, StoredRegistry> {
        self.stored
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}
