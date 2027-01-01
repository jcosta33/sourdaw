//! Completed-scan removal application and atomic registry persistence.

use super::*;

impl PluginRegistryStore {
    /// How many roots and paths the unwritten completed-scan removals hold.
    #[cfg(test)]
    pub(super) fn pending_removal_extent(&self) -> (usize, usize) {
        let stored = self.lock_stored();
        (
            stored.pending_removals.roots.len(),
            stored.pending_removals.paths.len(),
        )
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
}
