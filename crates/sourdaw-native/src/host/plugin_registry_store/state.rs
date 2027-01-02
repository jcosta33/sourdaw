//! In-memory registry state, completed-scan retention and resolution outcomes.

use super::*;

/// What this process has already learned about a registry key the in-memory
/// registry does not hold.
#[derive(Debug)]
pub(super) enum ResolutionOutcome {
    /// A caller is inside this key's rescan right now.
    InProgress,
    /// The rescan's helper ran out of time once, which decided nothing about
    /// the plugin. The next claim is granted, and is the key's last.
    TimedOutOnce,
    /// The rescan ran and the plugin was not there, with the refusal it
    /// produced.
    Refused(String),
}

/// What a completed scan covered, as plain data: the question "does a row for
/// this path survive that scan" answered the same way for the in-memory
/// registry and for rows another process wrote to the file.
#[derive(Debug, Clone)]
pub struct CompletedScanScope {
    pub(super) complete: bool,
    pub(super) authorized_roots: Vec<PathBuf>,
    pub(super) scanned_paths: Vec<PathBuf>,
    pub(super) present_paths: Vec<PathBuf>,
}

impl CompletedScanScope {
    pub fn new(
        complete: bool,
        authorized_roots: Vec<PathBuf>,
        scanned_paths: Vec<PathBuf>,
    ) -> Self {
        Self {
            complete,
            authorized_roots,
            scanned_paths,
            present_paths: Vec::new(),
        }
    }

    pub fn with_present_paths(
        complete: bool,
        authorized_roots: Vec<PathBuf>,
        scanned_paths: Vec<PathBuf>,
        present_paths: Vec<PathBuf>,
    ) -> Self {
        Self {
            complete,
            authorized_roots,
            scanned_paths,
            present_paths,
        }
    }

    /// Whether a row for `path` survives this scan. A complete scan owns every
    /// authorized root, drops the chunk's `scanned_paths` (to be replaced), and
    /// preserves any `present_paths` still on disk from earlier chunks; a
    /// partial scan owns only the paths it scanned.
    pub fn keeps(&self, path: &Path) -> bool {
        if self.scanned_paths.iter().any(|scanned| scanned == path) {
            return false;
        }
        if !self.complete {
            return true;
        }
        if !self
            .authorized_roots
            .iter()
            .any(|root| path.starts_with(root))
        {
            return true;
        }
        self.present_paths.iter().any(|present| present == path)
    }
}

/// The removals of every completed scan this process has applied and not yet
/// written, folded into the sets that decide them.
///
/// A file row survives the queued scans in order only when every scan keeps
/// it, so it is removed exactly when some scan removes it: a complete scan
/// removes the rows under its roots (except `present_paths` from earlier
/// chunks recorded in `preserved_paths`), a partial one the rows at its scanned
/// paths. The union grows with the distinct roots and paths seen, not with the
/// number of scans.
#[derive(Debug, Default)]
pub(super) struct PendingRemovals {
    pub(super) roots: BTreeMap<PathBuf, u64>,
    pub(super) paths: BTreeMap<PathBuf, u64>,
    pub(super) preserved_paths: BTreeMap<PathBuf, u64>,
}

impl PendingRemovals {
    pub(super) fn record(&mut self, scope: &CompletedScanScope, cutoff_generation: u64) {
        if scope.complete {
            for root in &scope.authorized_roots {
                let cutoff = self.roots.entry(root.clone()).or_insert(cutoff_generation);
                *cutoff = (*cutoff).max(cutoff_generation);
            }
            let roots = &self.roots;
            self.paths.retain(|path, path_cutoff| {
                !roots.iter().any(|(root, root_cutoff)| {
                    path.starts_with(root) && *root_cutoff >= *path_cutoff
                })
            });
            self.preserved_paths.retain(|path, preserved_cutoff| {
                !scope
                    .authorized_roots
                    .iter()
                    .any(|root| path.starts_with(root))
                    || *preserved_cutoff > cutoff_generation
            });
            for path in &scope.present_paths {
                if !scope.scanned_paths.iter().any(|scanned| scanned == path) {
                    let cutoff = self
                        .preserved_paths
                        .entry(path.clone())
                        .or_insert(cutoff_generation);
                    *cutoff = (*cutoff).max(cutoff_generation);
                }
            }
            return;
        }
        for path in &scope.scanned_paths {
            if let Some(preserved_cutoff) = self.preserved_paths.get(path).copied() {
                if preserved_cutoff <= cutoff_generation {
                    self.preserved_paths.remove(path);
                }
            }
            let covered_by_root = self.roots.iter().any(|(root, root_cutoff)| {
                path.starts_with(root)
                    && *root_cutoff >= cutoff_generation
                    && !self.preserved_paths.contains_key(path)
            });
            if !covered_by_root {
                let cutoff = self.paths.entry(path.clone()).or_insert(cutoff_generation);
                *cutoff = (*cutoff).max(cutoff_generation);
            }
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.roots.is_empty() && self.paths.is_empty()
    }

    pub(super) fn keeps(&self, path: &Path, row_generation: u64) -> bool {
        if self
            .paths
            .get(path)
            .is_some_and(|cutoff| row_generation <= *cutoff)
        {
            return false;
        }
        !self.roots.iter().any(|(root, root_cutoff)| {
            if !path.starts_with(root) || row_generation > *root_cutoff {
                return false;
            }
            !self
                .preserved_paths
                .get(path)
                .is_some_and(|preserved_cutoff| *preserved_cutoff >= *root_cutoff)
        })
    }

    pub(super) fn clear(&mut self) {
        self.roots.clear();
        self.paths.clear();
        self.preserved_paths.clear();
    }
}

#[derive(Debug, Default)]
pub(super) struct StoredRegistry {
    /// Whether the file has been read this process. Read-once: hydration is a
    /// boot step, and re-reading it later would resurrect entries a completed
    /// scan has since removed.
    pub(super) hydrated: bool,
    /// Highest document generation observed from disk or written by this process.
    pub(super) last_known_generation: u64,
    /// In-memory epoch bumped on hydration, completed-scan removals, persist,
    /// and adoption state transitions so unlocked reads in
    /// `adopt_entry_written_elsewhere` cannot commit across a concurrent
    /// persist, removal, or adoption.
    pub(super) snapshot_epoch: u64,
    /// What this process last read from, or wrote to, the file: the rows the
    /// file carried, the rows adopted from it since, and the rows this process
    /// has written, minus the rows a completed scan removed. Rows hydration
    /// refused as stale stay — a refused row is still the plugin's last known
    /// location, which is what an activation miss needs in order to say where
    /// the plugin used to be.
    ///
    /// A row here is a record of the file, not a decision the file must not
    /// override: only `entries_touched` names the keys this process has decided
    /// and not yet written. [`PluginRegistryStore::persist`] overlays those on
    /// the file, so this map has to track removals: see
    /// [`PluginRegistryStore::apply_completed_scan_removals`].
    pub(super) entries: BTreeMap<String, PersistedPluginEntry>,
    /// The `entries` keys this process has decided about and not yet written:
    /// rows it scanned and rows a completed scan here removed.
    ///
    /// Note that completed-scan removals are bounded in `pending_removals` by
    /// generation rather than tombstoned here.
    ///
    /// The scan runs in a separate process with its own store, so the file
    /// gains rows after this process hydrated. Writing `entries` back whole
    /// would erase them, and an activation that only consulted `entries` would
    /// never find a plugin the user just scanned. So `persist` and
    /// [`PluginRegistryStore::adopt_entry_written_elsewhere`] defer to the file
    /// for every key outside this set. A successful write empties it: once the
    /// file carries the decision it is the file's row like any other, and a
    /// later write by the other process outranks it.
    pub(super) entries_touched: BTreeSet<String>,
    /// The completed scans' removals this process has applied to its own view
    /// and not yet written. `persist` applies them to the file's rows too, so a
    /// row the other process wrote after this one hydrated, for a plugin this
    /// scan found gone, does not outlive the scan.
    pub(super) pending_removals: PendingRemovals,
    /// One entry per registry key whose miss this process has already tried to
    /// resolve. Bounds the targeted rescan to once per key per process, plus
    /// one retry when the first attempt's helper timed out; see
    /// [`PluginRegistryStore::claim_rescan`].
    pub(super) resolutions: HashMap<String, ResolutionOutcome>,
    /// How many callers are parked in [`PluginRegistryStore::wait_for_rescan`]
    /// on each key right now.
    pub(super) rescan_waiters: HashMap<String, usize>,
    /// Binaries currently quarantined, keyed by path. Loaded from the file on
    /// hydration and mutated by [`PluginRegistryStore::quarantine_failure`],
    /// [`PluginRegistryStore::clear_quarantine`], and
    /// [`PluginRegistryStore::apply_quarantine_removals`].
    pub(super) quarantine: BTreeMap<String, PersistedQuarantineEntry>,
    /// Every key this process has explicitly decided about — quarantined,
    /// cleared, or dropped as proven gone — and not yet written, as opposed to
    /// a key it merely hydrated and never touched again.
    ///
    /// [`PluginRegistryStore::persist`] needs this distinction because the
    /// scan runs in a separate process with its own store, while the main
    /// process persists on its own paths (a targeted rescan, another scan): a
    /// straight replace of the quarantine column with this process's
    /// in-memory copy would erase a row a sibling process wrote or cleared
    /// after this one last read the file. This process's own decisions must
    /// still win over a stale or concurrent sibling write, so `persist` reads
    /// the file's current quarantine column fresh and overlays only the keys
    /// in this set from `quarantine` — a key this process never touched
    /// defers entirely to whatever is on disk. A successful write empties it,
    /// as it empties `entries_touched`: a decision kept after the file carries
    /// it would overwrite every later decision the other process makes about
    /// the same key, resurrecting a quarantine a retry cleared there or
    /// erasing a re-quarantine.
    pub(super) quarantine_touched: BTreeSet<String>,
    /// Each binary's largest recent run consumption, keyed by path. Loaded on
    /// hydration and mutated by [`PluginRegistryStore::record_scan_consumption`].
    pub(super) scan_consumption: BTreeMap<String, PersistedScanConsumption>,
    /// The `scan_consumption` keys this process recorded or expired and has not
    /// yet written, overlaid on the file's column at persist and emptied by a
    /// successful write the way `quarantine_touched` is.
    pub(super) scan_consumption_touched: BTreeSet<String>,
}
