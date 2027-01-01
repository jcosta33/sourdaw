//! Quarantine queries, mutations, disk verification and removal sweeps.

use super::*;

impl PluginRegistryStore {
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
}
