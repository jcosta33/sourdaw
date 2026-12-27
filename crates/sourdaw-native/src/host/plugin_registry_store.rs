//! The plugin scan registry's file.
//!
//! Scanning is expensive, and its result is the table plugin activation
//! resolves against. Holding that table in memory only meant every relaunch
//! started with an empty registry, so reopening a saved project failed every
//! plugin it contained until the user ran a scan by hand (#2271). This module
//! is the durable half: written after a scan, read back before the first
//! plugin-touching command.
//!
//! The file is not authority. Nothing in it widens what may be loaded — every
//! entry is re-checked against [`PluginScanPolicy`] on the way in, so a
//! hand-edited file can still only describe plugins the live policy would
//! authorize anyway, and the path it names is re-checked for absoluteness and
//! symlink components at that moment rather than trusted from when it was
//! written.
//!
//! What the file *is* trusted for, verbatim, is everything a scan learned about
//! a plugin: the path and descriptor identity activation resolves by, and the
//! metadata a scan would otherwise re-read — which the walk republishes for an
//! unchanged file rather than spawning its helpers again ([`ScanRow`],
//! [`PluginRegistryStore::reusable_rows`]). The stored fingerprint gates
//! staleness, not authenticity: it can tell that the file at that path has
//! changed since the scan, and it can tell nothing whatsoever about whether the
//! bytes there were ever the plugin the row claims. An attacker who can write
//! this file can point an authorized key at any other policy-authorized plugin,
//! and describe it to the browser however they like, and the fingerprint will
//! agree. What they cannot do through it is make a plugin loadable that the
//! live policy would refuse. Anything stronger — a content hash, a signature —
//! would be a different mechanism; do not build on the weaker one as if it were
//! that.
//!
//! A file this build cannot parse, or one carrying a different schema version,
//! is treated as absent: the registry stays empty and a scan refills it, which
//! is exactly the state a first run is in. Reading half of it is never an
//! option — a partially populated lookup table is indistinguishable, from the
//! user's side, from the missing-plugin bug this module exists to fix.
//!
//! Registry I/O is control-side only. Every entry point here touches the
//! filesystem and must never be reached from the audio callback.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, Mutex};
use std::time::{Instant, UNIX_EPOCH};

use daw_plugin_host::scanner::{self, PluginFormat, ScannedPlugin};
use daw_plugin_host::vst3_module;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::commands::filesystem::APP_DIR_NAME;
use crate::commands::plugins::{MAX_SCAN_CANDIDATES, SCANNED_PLUGIN_KEY_CAPACITY};
use crate::host::plugin_scan_policy::PluginScanPolicy;
use crate::host::runtime_scope::RuntimeScopeRefusal;
use crate::state::PluginRegistryEntry;

/// Schema version of the persisted registry document.
///
/// Whole-document, not per entry, and deliberately so: a mismatch has to mean
/// "read nothing". A per-entry version would license a partial load, which is
/// the half-populated registry that reports "plugin not found" for a plugin the
/// user has already scanned.
///
/// Bumped to 2 when the row gained the scanned capability fields. A version 1
/// document carries no record of whether its zeros were queried or assumed, and
/// there is no migration that can invent one: the whole document reads as
/// absent and the next scan refills it, which is the policy every other row
/// change here follows.
///
/// Bumped to 3 when `clap_id` became `descriptor_id`: the column holds the same
/// move-survivable identity, now named for the concept rather than for the one
/// format that had it. `descriptor_id` carries no serde default, so a version 2
/// document actually fails to deserialize at all — `read_registry_document`
/// discards the whole document before the schema check ever runs. The version
/// gate is belt-and-braces here, not the mechanism that drops the secondary key
/// a moved plugin resolves by.
///
/// Bumped to 4 when the document gained `quarantine`: binaries whose scan
/// helper crashed or timed out, kept out of the candidate loop until an
/// explicit retry clears them (#2911). Same policy as every earlier bump —
/// `quarantine` carries no serde default, so a version 3 document fails to
/// deserialize outright rather than hydrate with an empty quarantine map that
/// would misreport every previously-quarantined binary as healthy.
///
/// Bumped to 5 when the row started carrying the scan's whole `ScannedPlugin`
/// rather than the handful of columns activation reads. A version 4 row has no
/// vendor, category, version or parameter contract, so it cannot stand in for
/// the scan that produced it — which is exactly what the walk now asks of an
/// unchanged file's row. Same policy as every earlier bump: the document reads
/// as absent, and the next scan refills it in full.
///
/// Bumped to 6 because a version 5 row persisted a fabricated `has_custom_ui:
/// false` with no reason beside it for every inspected VST3 plugin: the scan
/// answered a question it had never asked. `reusable_rows` republishes an
/// inspected row for as long as its file is unchanged, so those rows would
/// outlive the fix and keep hiding the editor control the runtime host can
/// operate. Same policy as every earlier bump: the document reads as absent,
/// and the next scan refills it.
///
/// Not bumped when the row gained `file_identity`, and the difference from
/// every bump above is what a version-6 row without it still knows. Its scanned
/// answer is not wrong, only unverifiable against the new fingerprint, so the
/// column defaults to absent, an absent identity never matches a live file,
/// and the row is kept as the plugin's last known location: the next
/// activation rescans that one file once and persists a row with the identity.
/// A bump would instead have discarded every last known location, and every
/// saved project's plugins would refuse until the user scanned by hand.
///
/// Not bumped when the document gained `scan_consumption` either: a version-6
/// document without the column has simply measured no scan helper runs, so it
/// defaults to empty, which is what a fresh install has.
const SCAN_REGISTRY_SCHEMA_VERSION: u32 = 6;

const REGISTRY_FILE_NAME: &str = "plugin-registry.json";
const REGISTRY_TEMPORARY_FILE_STEM: &str = "plugin-registry.json";

/// Refuse a document carrying more rows than a completed scan could index.
///
/// Every factor, because every one of them multiplies: a walk indexes at most
/// [`MAX_SCAN_CANDIDATES`] files, each file may declare up to
/// [`scanner::MAX_SCANNED_BUNDLE_PLUGINS`] plugins, and each plugin is stored
/// under [`SCANNED_PLUGIN_KEY_CAPACITY`] keys. Counting candidates alone was
/// wrong by the whole bundle factor — one two-plugin bundle in an otherwise
/// full folder writes more rows than such a bound admits — and the reader would
/// then refuse, at every launch, a file this build's own writer produced.
///
/// Each factor is read from the code that enforces it rather than restated
/// here. A restated bound is a second opinion that can fall behind the first,
/// and falling behind means refusing documents this build wrote.
///
/// Bounding the row count as well as the byte count matters because the two
/// costs are different: deeply repetitive JSON well inside the byte bound still
/// expands into a map far larger than any scan can produce.
const MAX_REGISTRY_ENTRIES: usize = MAX_SCAN_CANDIDATES
    * scanner::MAX_SCANNED_BUNDLE_PLUGINS as usize
    * SCANNED_PLUGIN_KEY_CAPACITY;

/// Refuse to parse a registry file larger than a scan could have written.
///
/// Derived from [`MAX_REGISTRY_ENTRIES`] and the largest row this build can
/// write: a whole [`ScannedPlugin`] at the scanner's own caps — 256 parameter
/// descriptors with names and modules at the per-parameter byte cap — which
/// serialises to a little over 100 KB. The bound is the next power of two above
/// that product.
///
/// It is deliberately enormous, and that is the right shape for it. This is the
/// ceiling a pathological plugin folder could write, not a description of a
/// real registry: an actual musician's file is under a megabyte, because real
/// bundles declare a handful of plugins with a handful of parameters. The bound
/// exists so the reader never refuses a document the writer produced — that
/// failure is unrecoverable without deleting the file by hand, and it repeats
/// at every launch. What it screens out is a file that is not this file at all,
/// and one of those is orders of magnitude away from either number.
///
/// `the_byte_bound_admits_a_registry_full_of_maximal_rows` measures the row
/// rather than trusting this arithmetic, and fails if either side moves.
const MAX_REGISTRY_FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// Distinguishes one process's temporary registry file from another's.
///
/// Two Sourdaw instances writing the registry at the same time is not exotic —
/// they share one app-data directory. A fixed temporary name lets each truncate
/// the other's half-written bytes and then rename the result over the registry,
/// publishing a document that is neither process's. The pid separates
/// instances; this counter separates writes inside one instance, which
/// `resolve_registry_entry` can issue concurrently with a scan's own save.
static TEMPORARY_FILE_NONCE: AtomicU64 = AtomicU64::new(0);

/// The persisted registry document.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistedScanRegistry {
    pub schema_version: u32,
    /// Monotonic document generation incremented on every successful persist.
    #[serde(default)]
    pub(crate) generation: u64,
    /// The lookup table verbatim: one row per key activation resolves, which is
    /// both the path hash and the CLAP descriptor id of every scanned CLAP
    /// plugin. Ordered, so a rewrite that changed nothing produces the same
    /// bytes.
    pub entries: BTreeMap<String, PersistedPluginEntry>,
    /// Binaries a scan helper crashed or timed out on, keyed by path. Ordered
    /// for the same byte-stability reason as `entries`.
    pub quarantine: BTreeMap<String, PersistedQuarantineEntry>,
    /// The most free space one recent scan helper run of each binary consumed,
    /// keyed by path; see [`PersistedScanConsumption`].
    #[serde(default)]
    pub scan_consumption: BTreeMap<String, PersistedScanConsumption>,
}

/// The document as it is written: the same columns as
/// [`PersistedScanRegistry`], borrowed rather than owned.
///
/// A persist writes the whole registry, and the whole registry is already in
/// memory under the store's lock. Building an owned document to serialize would
/// hold a second copy of every row for the length of the write, on a table
/// whose ceiling is [`MAX_REGISTRY_ENTRIES`] rows.
///
/// The field names are the schema and must stay identical to
/// [`PersistedScanRegistry`]'s: this writes what that reads.
#[derive(Serialize)]
struct PersistedScanRegistryRef<'a> {
    schema_version: u32,
    generation: u64,
    entries: &'a BTreeMap<String, PersistedPluginEntry>,
    quarantine: &'a BTreeMap<String, PersistedQuarantineEntry>,
    scan_consumption: &'a BTreeMap<String, PersistedScanConsumption>,
}

/// The keyed columns — `quarantine` and `scan_consumption` — out of a document at
/// this build's own schema whose `entries` this build may not be able to read.
///
/// Every field but `schema_version` and the keyed columns is ignored rather than
/// validated: the column survives an unreadable *row* in a sibling column of
/// a same-schema document. It does not survive a document from another
/// schema at all — `schema_version` carries no default, so a document that
/// predates it already fails to deserialize, and [`read_registry_file`]
/// additionally refuses a parsed value whose version does not match
/// [`SCAN_REGISTRY_SCHEMA_VERSION`]. That is the same whole-document rule
/// [`SCAN_REGISTRY_SCHEMA_VERSION`] states for `entries`: a schema mismatch
/// has to mean "no quarantine", never rows read out of a schema this build
/// did not write and copied verbatim into one it did.
///
/// `quarantine` still defaults, but not for a before-the-column document —
/// the column has existed since version 4 and this struct only ever accepts
/// version [`SCAN_REGISTRY_SCHEMA_VERSION`], so that document cannot
/// reach here. The default instead covers a same-schema file that was
/// hand-edited or truncated before the key was written: it reads as "nothing
/// quarantined" rather than as unreadable. `scan_consumption` defaults for that
/// reason and because a version-6 document may predate it.
///
/// `entries` is carried unparsed so one read of the file yields both the keyed
/// columns and, when its rows parse, the rows: see [`read_registry_file`]. A
/// missing `quarantine` is the one difference from the columns' defaults — it
/// reads as an empty column but leaves the document itself unreadable, as it
/// does for [`PersistedScanRegistry`].
#[derive(Default, Deserialize)]
struct KeyedColumns {
    schema_version: u32,
    #[serde(default)]
    generation: u64,
    #[serde(default)]
    entries: Option<serde_json::Value>,
    #[serde(default)]
    quarantine: Option<BTreeMap<String, PersistedQuarantineEntry>>,
    #[serde(default)]
    scan_consumption: BTreeMap<String, PersistedScanConsumption>,
}

/// One persisted quarantine row: a binary a scan will not spawn a helper for
/// again until an explicit retry clears it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PersistedQuarantineEntry {
    pub path: String,
    /// The process-level failure that triggered quarantine, verbatim from the
    /// scan helper — see `ScanFailure::is_process_failure`.
    pub reason: String,
    pub quarantined_at_ms: u64,
}

/// How long a scan helper run's consumption keeps attributing a later full
/// disk to the binary it ran: seven days.
///
/// A plugin that fills most of the volume on one scan and the rest on a later
/// one must find its earlier run still recorded (#6943). Only a run's own fall
/// in free space is recorded, so a user filling the disk between scans blames
/// no binary, however recently it was scanned. The window bounds the other
/// cost: a run another process wrote a gibibyte during counts against that
/// binary only this long. A patient plugin can wait the window out, but only
/// by leaving the volume within a gigabyte of full for a week, which the user
/// sees and the operating system warns about long before.
pub const SCAN_CONSUMPTION_WINDOW_MS: u64 = 7 * 24 * 60 * 60 * 1000;

/// The most free space one scan helper run of a binary consumed between its
/// spawn and its exit, and when that run was measured.
///
/// One value per binary rather than a history: a larger consumption replaces
/// it, a smaller one inside [`SCAN_CONSUMPTION_WINDOW_MS`] leaves it, and once
/// the window has passed the next measurement replaces it whatever its size.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PersistedScanConsumption {
    pub consumed_bytes: u64,
    pub observed_at_ms: u64,
}

impl PersistedScanConsumption {
    /// Whether this run was measured inside the window ending at `now_ms`. A
    /// measurement stamped in the future is not: the clock moved back, and
    /// the window cannot be measured from it.
    fn is_recent(&self, now_ms: u64) -> bool {
        now_ms
            .checked_sub(self.observed_at_ms)
            .is_some_and(|age| age <= SCAN_CONSUMPTION_WINDOW_MS)
    }
}

/// One scanned plugin, every registry key it answers to, and the fingerprint
/// of the file it was read from, which is what [`PluginRegistryStore::persist`]
/// turns into rows.
///
/// The keys travel with the row rather than being derived here, because the
/// caller knows things this store does not: a scan publishes a plugin under its
/// path hash and its descriptor id, and an activation rescan additionally
/// publishes it under the stale key the saved project actually recorded.
///
/// The fingerprint travels with it for the same reason. Only the caller saw
/// the file while its helper read it: a scan fingerprints each candidate
/// before its descriptor helper runs and again after its last inspection, and
/// a targeted rescan around its one read. A fingerprint taken later — when the
/// rows are written, after the whole walk — would describe whatever sits at the
/// path by then, and record a file no helper ever read as the one that was
/// scanned. `None` is a file that could not be fingerprinted, and its row is
/// not written.
#[derive(Debug, Clone)]
pub struct ScanRow {
    pub keys: Vec<String>,
    pub plugin: ScannedPlugin,
    pub(crate) fingerprint: Option<FileFingerprint>,
}

/// One persisted registry row: what the scan learned, plus the fingerprint of
/// the file it learned it from.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistedPluginEntry {
    /// The scan's whole answer for this plugin, verbatim.
    ///
    /// Stored whole rather than as the columns activation happens to read,
    /// because the scan walk now reuses an unchanged file's rows in place of
    /// re-running its helpers: a row that dropped the vendor, the category, the
    /// version or the parameter contract could not stand in for the scan that
    /// produced it, and the browse list would lose a field on every run that
    /// did not re-inspect the plugin.
    pub plugin: ScannedPlugin,
    /// Where this plugin sat among the plugins its file declares.
    ///
    /// A bundle's plugins are ordered by its factory, and that order is not
    /// recoverable from the rows themselves — they are keyed by identity, not
    /// by position. Recorded so a reused file comes back in the order a fresh
    /// scan of it would have produced.
    pub bundle_position: u32,
    /// Size, in bytes, of the binary this plugin loads from — which is the file
    /// inside the bundle, not the bundle directory the walk found. See
    /// [`plugin_binary_location`].
    pub file_size_bytes: u64,
    /// Modification time of that same binary when it was scanned, in
    /// milliseconds since the unix epoch.
    ///
    /// Millisecond resolution is this column's floor, and it is why the
    /// fingerprint does not stop here: a different file written within the
    /// same millisecond at exactly the same size, or one whose timestamps were
    /// set back to the original's, reads as unchanged on size and age alone.
    /// [`file_identity`](Self::file_identity) closes that case for any file
    /// put there by replacing the old one.
    pub file_modified_ms: u64,
    /// Which file the path named when it was scanned: device and inode on
    /// unix, volume serial and file index on Windows.
    ///
    /// Defaulted rather than versioned. A row written before the column existed
    /// reads as `None`, and `None` never matches a live fingerprint, so such a
    /// row is neither hydrated nor reused — but it stays the plugin's last
    /// known location, so its next activation takes the one targeted rescan
    /// and persists a row carrying the identity. Bumping
    /// [`SCAN_REGISTRY_SCHEMA_VERSION`] instead would discard every last-known
    /// location at once and leave every saved project's plugins unresolvable
    /// until the user scanned by hand.
    #[serde(default)]
    pub file_identity: Option<FileIdentity>,
    /// Document generation at which this row was last written by `persist`.
    #[serde(default)]
    pub(crate) written_generation: u64,
}

impl PersistedPluginEntry {
    /// The registry row this persisted row resolves to, carrying the
    /// fingerprint it was persisted with — which hydration has just compared
    /// against the file on disk, so it is the file's fingerprint now.
    pub(crate) fn as_registry_entry(&self) -> PluginRegistryEntry {
        PluginRegistryEntry::from_scanned(&self.plugin, self.recorded_fingerprint())
    }

    /// The fingerprint this row recorded, or `None` for a row written before
    /// file identity was recorded — a fingerprint this build could never match.
    fn recorded_fingerprint(&self) -> Option<FileFingerprint> {
        Some(FileFingerprint {
            size_bytes: self.file_size_bytes,
            modified_ms: self.file_modified_ms,
            identity: self.file_identity?,
        })
    }

    /// Whether an instance inspection ran for this row and answered.
    ///
    /// `parameters` is `Some` exactly when the bounded instance worker returned
    /// a contract, and `parameter_metadata_reason` is `Some` exactly when it
    /// was asked and could not. Both absent is the third case and the one the
    /// pair exists to separate: nobody asked at all — a targeted activation
    /// rescan reads the descriptor and stops there.
    fn instance_inspection_answered(&self) -> bool {
        self.plugin.parameters.is_some() && self.plugin.parameter_metadata_reason.is_none()
    }
}

/// What this process has already learned about a registry key the in-memory
/// registry does not hold.
#[derive(Debug)]
enum ResolutionOutcome {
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
    complete: bool,
    authorized_roots: Vec<PathBuf>,
    scanned_paths: Vec<PathBuf>,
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
        }
    }

    /// Whether a row for `path` survives this scan. A complete scan owns every
    /// authorized root and keeps what lies outside them; a partial one owns
    /// only the paths it scanned.
    pub fn keeps(&self, path: &Path) -> bool {
        if self.complete {
            return !self
                .authorized_roots
                .iter()
                .any(|root| path.starts_with(root));
        }
        !self.scanned_paths.iter().any(|scanned| scanned == path)
    }
}

/// The removals of every completed scan this process has applied and not yet
/// written, folded into the two sets that decide them.
///
/// A file row survives the queued scans in order only when every scan keeps
/// it, so it is removed exactly when some scan removes it: a complete scan
/// removes the rows under its roots, a partial one the rows at its scanned
/// paths. The union of those two kinds is the same answer as applying the
/// scans one by one, and it grows with the distinct roots and paths seen, not
/// with the number of scans, which a write that keeps failing would otherwise
/// let grow for the life of the process.
#[derive(Debug, Default)]
struct PendingRemovals {
    roots: BTreeMap<PathBuf, u64>,
    paths: BTreeMap<PathBuf, u64>,
}

impl PendingRemovals {
    fn record(&mut self, scope: &CompletedScanScope, cutoff_generation: u64) {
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
            return;
        }
        for path in &scope.scanned_paths {
            let covered_by_root = self.roots.iter().any(|(root, root_cutoff)| {
                path.starts_with(root) && *root_cutoff >= cutoff_generation
            });
            if !covered_by_root {
                let cutoff = self.paths.entry(path.clone()).or_insert(cutoff_generation);
                *cutoff = (*cutoff).max(cutoff_generation);
            }
        }
    }

    fn is_empty(&self) -> bool {
        self.roots.is_empty() && self.paths.is_empty()
    }

    fn keeps(&self, path: &Path, row_generation: u64) -> bool {
        if self
            .paths
            .get(path)
            .is_some_and(|cutoff| row_generation <= *cutoff)
        {
            return false;
        }
        !self
            .roots
            .iter()
            .any(|(root, cutoff)| path.starts_with(root) && row_generation <= *cutoff)
    }

    fn clear(&mut self) {
        self.roots.clear();
        self.paths.clear();
    }
}

#[derive(Debug, Default)]
struct StoredRegistry {
    /// Whether the file has been read this process. Read-once: hydration is a
    /// boot step, and re-reading it later would resurrect entries a completed
    /// scan has since removed.
    hydrated: bool,
    /// Highest document generation observed from disk or written by this process.
    last_known_generation: u64,
    /// In-memory epoch bumped on hydration, completed-scan removals, persist,
    /// and adoption state transitions so unlocked reads in
    /// `adopt_entry_written_elsewhere` cannot commit across a concurrent
    /// persist, removal, or adoption.
    snapshot_epoch: u64,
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
    entries: BTreeMap<String, PersistedPluginEntry>,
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
    entries_touched: BTreeSet<String>,
    /// The completed scans' removals this process has applied to its own view
    /// and not yet written. `persist` applies them to the file's rows too, so a
    /// row the other process wrote after this one hydrated, for a plugin this
    /// scan found gone, does not outlive the scan.
    pending_removals: PendingRemovals,
    /// One entry per registry key whose miss this process has already tried to
    /// resolve. Bounds the targeted rescan to once per key per process, plus
    /// one retry when the first attempt's helper timed out; see
    /// [`PluginRegistryStore::claim_rescan`].
    resolutions: HashMap<String, ResolutionOutcome>,
    /// How many callers are parked in [`PluginRegistryStore::wait_for_rescan`]
    /// on each key right now.
    rescan_waiters: HashMap<String, usize>,
    /// Binaries currently quarantined, keyed by path. Loaded from the file on
    /// hydration and mutated by [`PluginRegistryStore::quarantine_failure`],
    /// [`PluginRegistryStore::clear_quarantine`], and
    /// [`PluginRegistryStore::apply_quarantine_removals`].
    quarantine: BTreeMap<String, PersistedQuarantineEntry>,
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
    quarantine_touched: BTreeSet<String>,
    /// Each binary's largest recent run consumption, keyed by path. Loaded on
    /// hydration and mutated by [`PluginRegistryStore::record_scan_consumption`].
    scan_consumption: BTreeMap<String, PersistedScanConsumption>,
    /// The `scan_consumption` keys this process recorded or expired and has not
    /// yet written, overlaid on the file's column at persist and emptied by a
    /// successful write the way `quarantine_touched` is.
    scan_consumption_touched: BTreeSet<String>,
}

/// The verdict on a caller's request to run the targeted rescan a registry key
/// gets per process: one, plus one retry when the first one's helper timed out.
pub enum RescanClaim<'a> {
    /// Nobody has rescanned this key yet, or its only rescan timed out and this
    /// is the retry. The caller owns the attempt and must settle it.
    Granted(RescanAttempt<'a>),
    /// A rescan already ran this process and refused, or timed out twice, with
    /// this message.
    Refused(String),
    /// Another caller is inside this key's rescan right now.
    InProgress,
}

/// The rescan a registry key gets this process, held while it runs.
///
/// Settle it with [`RescanAttempt::refuse`], [`RescanAttempt::resolved`] or
/// [`RescanAttempt::inconclusive`].
/// Dropping it unsettled — a panic in the rescan, an early return — clears the
/// in-progress marker rather than leaving it, because a marker nothing can
/// clear would refuse that plugin for the rest of the process.
pub struct RescanAttempt<'a> {
    store: &'a PluginRegistryStore,
    plugin_id: String,
    /// Whether this attempt is the retry a timeout earned.
    after_timeout: bool,
    settled: bool,
}

/// What a timed-out rescan left the key with.
#[derive(Debug, PartialEq, Eq)]
pub enum InconclusiveOutcome {
    /// Nothing was decided about the plugin; the next load may rescan once.
    RetryAllowed,
    /// The retry timed out too, and the key now answers with a refusal.
    GaveUp,
}

impl RescanAttempt<'_> {
    /// The plugin is not at its last known location. Record the refusal so the
    /// next activation of the same id answers from it instead of spawning
    /// another scan worker.
    pub fn refuse(mut self, reason: String) {
        self.settled = true;
        self.store
            .lock_stored()
            .resolutions
            .insert(self.plugin_id.clone(), ResolutionOutcome::Refused(reason));
        self.store.rescan_settled.notify_all();
    }

    /// The rescan could not reach a verdict — its helper ran out of time. A
    /// timeout says nothing about the plugin, so the first one records no
    /// refusal and the next load of the same id may rescan once more. A
    /// rescan that is already that retry and times out again records
    /// `repeated_refusal`: activation reruns on every transport start, and an
    /// unbounded retry is a ten-second helper per Play.
    pub fn inconclusive(mut self, repeated_refusal: String) -> InconclusiveOutcome {
        self.settled = true;
        let outcome = if self.after_timeout {
            self.store.lock_stored().resolutions.insert(
                self.plugin_id.clone(),
                ResolutionOutcome::Refused(repeated_refusal),
            );
            InconclusiveOutcome::GaveUp
        } else {
            self.store
                .lock_stored()
                .resolutions
                .insert(self.plugin_id.clone(), ResolutionOutcome::TimedOutOnce);
            InconclusiveOutcome::RetryAllowed
        };
        self.store.rescan_settled.notify_all();
        outcome
    }

    /// The rescan found the plugin. Nothing is recorded: the entry is in the
    /// registry now, so the next lookup hits before it ever reaches a claim.
    pub fn resolved(mut self) {
        self.settled = true;
        self.store.lock_stored().resolutions.remove(&self.plugin_id);
        self.store.rescan_settled.notify_all();
    }
}

impl Drop for RescanAttempt<'_> {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        let mut stored = self.store.lock_stored();
        if self.after_timeout {
            stored
                .resolutions
                .insert(self.plugin_id.clone(), ResolutionOutcome::TimedOutOnce);
        } else {
            stored.resolutions.remove(&self.plugin_id);
        }
        drop(stored);
        self.store.rescan_settled.notify_all();
    }
}

/// The registry file, and what this process has read from it.
pub struct PluginRegistryStore {
    /// `None` for a store with no file behind it: every operation becomes a
    /// no-op and the registry lives and dies with the process.
    location: Option<PathBuf>,
    stored: Mutex<StoredRegistry>,
    /// Signalled whenever a [`RescanAttempt`] settles or is dropped, under
    /// `stored`'s lock: what [`PluginRegistryStore::wait_for_rescan`] parks on.
    rescan_settled: Condvar,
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

    fn new(location: Option<PathBuf>) -> Self {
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
    fn adopt_entry_written_elsewhere_after_disk_read(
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
    fn adopt_entry_written_elsewhere_on_every_disk_read(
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

    fn adopt_entry_written_elsewhere_inner(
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
    fn has_unwritten_decision(&self, plugin_id: &str) -> bool {
        self.lock_stored().entries_touched.contains(plugin_id)
    }

    /// How many roots and paths the unwritten completed-scan removals hold.
    #[cfg(test)]
    fn pending_removal_extent(&self) -> (usize, usize) {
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

    fn quarantine_in_force_within_byte_bound(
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

    fn lock_stored(&self) -> std::sync::MutexGuard<'_, StoredRegistry> {
        self.stored
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn default_registry_location() -> Result<Option<PathBuf>, RuntimeScopeRefusal> {
    if let Some(data) = crate::host::runtime_scope::RuntimeScope::path("native/data")? {
        return Ok(Some(data.join(REGISTRY_FILE_NAME)));
    }
    Ok(dirs::data_dir().map(|data| data.join(APP_DIR_NAME).join(REGISTRY_FILE_NAME)))
}

#[test]
fn scoped_plugin_registry_location() {
    crate::host::runtime_scope::RuntimeScope::test_in_process(
        concat!(module_path!(), "::scoped_plugin_registry_location"),
        |root| {
            assert_eq!(
                default_registry_location().unwrap().unwrap(),
                root.join("native/data").join(REGISTRY_FILE_NAME)
            );
        },
    );
}

/// Whether the file this entry describes is still the file that was scanned.
fn entry_is_still_the_scanned_file(
    entry: &PersistedPluginEntry,
    scan_policy: &PluginScanPolicy,
) -> bool {
    let path = Path::new(&entry.plugin.path);
    if !path.is_absolute() {
        return false;
    }
    if scan_policy.authorize_scan_root(path).is_err() {
        return false;
    }

    let recorded = entry.recorded_fingerprint();
    recorded.is_some() && scanned_file_fingerprint(&entry.plugin) == recorded
}

/// Which file a path names, as opposed to what is written in it.
///
/// Device and inode on unix; volume serial number and file index on Windows.
/// A file renamed over the scanned one carries a new identity even when its
/// size and timestamps were made to match, which size and age alone cannot see.
/// An in-place rewrite keeps the identity and is caught by size or age instead.
/// On a volume whose file index is not unique or not reported — ReFS with its
/// 128-bit ids, FAT, some network shares — the identity adds less, and size and
/// age remain the fingerprint's whole check.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize)]
pub struct FileIdentity {
    pub device: u64,
    pub file: u64,
}

/// What a plugin's file looked like when it was checked: its size, its
/// modification time and which file it was.
///
/// The ctime is deliberately absent. Gatekeeper and Spotlight write extended
/// attributes onto plugin bundles, and every such write moves the ctime: a
/// fingerprint carrying it would read an untouched plugin as changed and spend
/// a scan-worker child process on its next load.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct FileFingerprint {
    pub size_bytes: u64,
    pub modified_ms: u64,
    pub identity: FileIdentity,
}

/// The fingerprint of the file this plugin is actually loaded from, or nothing.
///
/// The one reader and writer of a row's fingerprint. Both sides go through it
/// so that a stored fingerprint and a compared fingerprint always describe the
/// same file: a capture that stats one file and a comparison that stats another
/// answers "unchanged" about a question nobody asked.
///
/// `None` means the scanned path is not there at all, and that is a refusal on
/// both sides — the row is not written with a fingerprint it could never be
/// checked against, and a row already holding one is neither hydrated nor
/// reused. Skipping is right in exactly that case, because the plugin is gone.
pub(crate) fn scanned_file_fingerprint(plugin: &ScannedPlugin) -> Option<FileFingerprint> {
    file_fingerprint(&scanned_file_path(plugin)?)
}

/// [`scanned_file_fingerprint`] for a plugin known by its path and format
/// alone — a registry entry about to be loaded — through the same binary
/// resolution, so the fingerprint a load compares is taken from the same file
/// the scan's was.
pub(crate) fn plugin_file_fingerprint(path: &Path, format: &str) -> Option<FileFingerprint> {
    file_fingerprint(&plugin_file_path(path, format)?)
}

/// The file whose fingerprint stands for this plugin's version.
///
/// The resolved binary when there is one, and the scanned path itself when
/// there is not. The fallback is what keeps a bundle this build cannot resolve
/// a module inside — a VST3 whose `Info.plist` names an executable by some
/// other route, a layout added after this code was written — exactly as
/// fingerprintable as it was before any of it was resolved: its row is written,
/// hydrated and compared against the bundle directory, which is the weaker
/// answer the store gave every plugin until now. Weaker, because a directory
/// does not change when a file inside it is rewritten, so such a bundle's rows
/// are reused until something about the directory itself moves. Losing the row
/// instead would be worse than weak reuse: the scan would find the plugin,
/// publish it, persist nothing, and the next launch could not activate it.
pub(crate) fn scanned_file_path(plugin: &ScannedPlugin) -> Option<PathBuf> {
    plugin_file_path(Path::new(&plugin.path), &plugin.format)
}

/// [`scanned_file_path`] for a plugin known by its path and format alone: a
/// registry entry about to be loaded is fingerprinted and authorized through
/// the same resolution its scan was.
pub(crate) fn plugin_file_path(candidate: &Path, format: &str) -> Option<PathBuf> {
    let resolved = plugin_binary_location(candidate, format).filter(|location| location.is_file());
    if let Some(binary) = resolved {
        return Some(binary);
    }
    fs::metadata(candidate)
        .is_ok()
        .then(|| candidate.to_path_buf())
}

/// Where this plugin's binary belongs, whether or not it is there yet.
///
/// A scanned path is the candidate the walk found, and for both hosted formats
/// that candidate is a bundle *directory* on at least one platform. A directory
/// carries the size and modification time of its own listing, and rewriting a
/// binary inside it moves neither: fingerprinting the candidate would read an
/// in-place plugin update as unchanged for as long as the bundle's own entries
/// stayed put, which on macOS is forever. So the fingerprint follows the file
/// the loader opens, resolved through the same public resolvers the loaders
/// themselves use rather than a second copy of each layout.
///
/// Separate from [`scanned_file_path`] because existence is a different
/// question from location: a bundle whose executable is missing still has a
/// place that executable belongs, which is what a fixture needs to know and
/// what a fingerprint must not be taken from.
fn plugin_binary_location(candidate: &Path, format: &str) -> Option<PathBuf> {
    if !candidate.is_dir() {
        return Some(candidate.to_path_buf());
    }
    match PluginFormat::from_wire_name(format)? {
        PluginFormat::Clap => scanner::clap_library_path(candidate).ok(),
        PluginFormat::Vst3 => vst3_bundle_binary_location(candidate),
        PluginFormat::Vst2 | PluginFormat::AudioUnit => None,
    }
    .filter(|location| !location.is_dir())
}

/// [`plugin_binary_location`] for a scanned plugin, which a fixture reads to
/// learn where a bundle's module belongs.
#[cfg(test)]
pub(crate) fn scanned_binary_location(plugin: &ScannedPlugin) -> Option<PathBuf> {
    plugin_binary_location(Path::new(&plugin.path), &plugin.format)
}

/// The VST3 module inside a bundle, by this platform's layout.
///
/// macOS loads a bundle through `CFBundleCreate`, which takes its executable
/// from `Info.plist`'s `CFBundleExecutable` and is under no obligation to name
/// it after the bundle. So the plist's answer is asked for first, through the
/// same CoreFoundation call the loader makes: a bundle whose executable is
/// named for the vendor rather than for the bundle is fingerprinted from the
/// file the loader opens, not from a conventional name that is not there.
///
/// The remaining two answers are for a bundle CoreFoundation will not name an
/// executable for — no `Info.plist`, and nothing where it infers the executable
/// to be. The stem-named path is the convention, and when it is absent the one
/// regular file in `Contents/MacOS` is the only candidate left. Lowest path
/// wins among several, so repeated runs resolve the same file — `read_dir`
/// order is not stable, and an unstable pick would read as a plugin that
/// changes every scan.
#[cfg(target_os = "macos")]
fn vst3_bundle_binary_location(bundle: &Path) -> Option<PathBuf> {
    let declared = vst3_module::bundle_executable_path(bundle);
    if let Some(executable) = declared.filter(|executable| executable.is_file()) {
        return Some(executable);
    }

    let stem_named = vst3_module::macos_executable_path(bundle).ok()?;
    if stem_named.is_file() {
        return Some(stem_named);
    }
    lowest_regular_file(&bundle.join("Contents").join("MacOS")).or(Some(stem_named))
}

/// The lexicographically lowest regular file directly inside `directory`,
/// ignoring the dot-prefixed ones.
///
/// Finder leaves `.DS_Store` behind and AppleDouble leaves `._Name`, and both
/// sort below every executable name a vendor would choose. An unfiltered
/// minimum would fingerprint a sidecar the loader never opens — and then an
/// update that rewrote the real module would read as unchanged, because the
/// sidecar had not moved.
#[cfg(target_os = "macos")]
fn lowest_regular_file(directory: &Path) -> Option<PathBuf> {
    fs::read_dir(directory)
        .ok()?
        .flatten()
        .filter(|entry| !entry.file_name().to_string_lossy().starts_with('.'))
        .map(|entry| entry.path())
        .filter(|path| path.is_file())
        .min()
}

/// The VST3 module inside a bundle, by this platform's layout.
///
/// Windows names several architecture directories a host tries in order, so an
/// existing module decides; with none present the preferred one is still the
/// place the module belongs, and the existence gate above rejects it.
#[cfg(target_os = "windows")]
fn vst3_bundle_binary_location(bundle: &Path) -> Option<PathBuf> {
    let candidates = vst3_module::windows_module_paths(bundle, std::env::consts::ARCH).ok()?;
    candidates
        .iter()
        .find(|path| path.is_file())
        .or_else(|| candidates.first())
        .cloned()
}

/// The VST3 module inside a bundle, by this platform's layout.
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn vst3_bundle_binary_location(bundle: &Path) -> Option<PathBuf> {
    vst3_module::linux_module_path(bundle, std::env::consts::ARCH)
        .ok()
        .flatten()
}

/// The fingerprint of the file at `path`, or `None` when any part of it —
/// size, age or identity — cannot be read. A fingerprint missing a part is
/// one no recorded fingerprint can be compared against, so it is no
/// fingerprint at all.
///
/// Every part comes from one lookup of the file, so the three describe the
/// same file: two lookups by path could each find a different one if the
/// path were replaced between them. On unix that lookup is the one `stat`.
#[cfg(unix)]
fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    use std::os::unix::fs::MetadataExt;

    let metadata = fs::metadata(path).ok()?;
    Some(FileFingerprint {
        size_bytes: metadata.len(),
        modified_ms: modified_ms(&metadata)?,
        identity: FileIdentity {
            device: metadata.dev(),
            file: metadata.ino(),
        },
    })
}

/// [`file_fingerprint`] on Windows, where the identity lives behind a handle:
/// std's `file_index` and `volume_serial_number` are unstable. So the file is
/// opened once, for no access — attributes only, the same open std's own
/// `fs::metadata` makes — and the size, the age and the identity are all read
/// from that one handle. `FILE_FLAG_BACKUP_SEMANTICS` lets the open succeed on
/// a bundle directory, which is what a bundle with no resolvable module
/// fingerprints.
#[cfg(windows)]
fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS,
    };

    let file = fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
        .open(path)
        .ok()?;
    let metadata = file.metadata().ok()?;
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is `file`'s own, open for the whole call, and
    // `information` is a live, writable struct of the type the call fills.
    unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut information) }.ok()?;
    Some(FileFingerprint {
        size_bytes: metadata.len(),
        modified_ms: modified_ms(&metadata)?,
        identity: FileIdentity {
            device: u64::from(information.dwVolumeSerialNumber),
            file: (u64::from(information.nFileIndexHigh) << 32)
                | u64::from(information.nFileIndexLow),
        },
    })
}

/// A file's modification time in milliseconds since the unix epoch.
fn modified_ms(metadata: &fs::Metadata) -> Option<u64> {
    let modified = metadata
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis();
    u64::try_from(modified).ok()
}

/// Counts the bytes taken out of `inner`, so a bounded parse can say afterwards
/// how far it read.
struct CountingReader<R> {
    inner: R,
    bytes: u64,
}

impl<R: Read> Read for CountingReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let read = self.inner.read(buffer)?;
        self.bytes += read as u64;
        Ok(read)
    }
}

/// What a bounded parse found.
///
/// The two failures are told apart because only one of them is worth saying out
/// loud: a malformed document is the ordinary first-run and corrupt-file state
/// this module already treats as absent, while a document past the byte bound
/// is a file that is not this file at all.
enum BoundedRead<T> {
    Parsed(T),
    Malformed,
    PastByteBound,
    Unreadable(std::io::Error),
}

/// Parse `source`, refusing anything that reads past `max_bytes`.
///
/// Streamed rather than buffered: the parser pulls from the reader, so the
/// bound limits what is *read*, not merely what is accepted. Collecting the
/// bytes first in order to reject them spends the whole bound in memory to
/// answer a question the count alone answers.
///
/// The bound is enforced on the read itself rather than on a `metadata` call
/// first. Two reasons, and both of them are the same file: `metadata` follows
/// symlinks and reports a length that need not describe what a subsequent read
/// will produce, so a registry replaced by a link to a character device reads a
/// declared length of zero and then returns bytes until memory runs out; and
/// even for an ordinary file the size can change between the stat and the read.
/// Reading one byte past the limit and refusing on overflow answers both
/// without trusting anything the filesystem said earlier.
fn read_within_byte_bound<T: DeserializeOwned>(
    source: impl Read,
    max_bytes: u64,
) -> BoundedRead<T> {
    let mut reader = CountingReader {
        inner: BufReader::new(source.take(max_bytes + 1)),
        bytes: 0,
    };
    let parsed = serde_json::from_reader(&mut reader);
    if reader.bytes > max_bytes {
        return BoundedRead::PastByteBound;
    }
    match parsed {
        Ok(value) => BoundedRead::Parsed(value),
        Err(error) if error.is_io() => BoundedRead::Unreadable(error.into()),
        Err(_) => BoundedRead::Malformed,
    }
}

/// What reading one shape out of the registry file found.
enum RegistryFileContents<T> {
    /// No file: the first-run state.
    Missing,
    /// A file that failed to deserialize as valid JSON for `T`.
    Malformed,
    /// A file that exceeded the byte bound.
    PastByteBound,
    /// A file that is there and could not be read.
    Unreadable(std::io::Error),
    Parsed(T),
}

/// Read one shape out of the registry file, under the byte bound.
fn read_registry_file_contents<T: DeserializeOwned>(location: &Path) -> RegistryFileContents<T> {
    read_registry_file_contents_within_byte_bound(location, MAX_REGISTRY_FILE_BYTES)
}

fn read_registry_file_contents_within_byte_bound<T: DeserializeOwned>(
    location: &Path,
    max_bytes: u64,
) -> RegistryFileContents<T> {
    let file = match File::open(location) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return RegistryFileContents::Missing
        }
        Err(error) => return RegistryFileContents::Unreadable(error),
    };
    match read_within_byte_bound(file, max_bytes) {
        BoundedRead::Parsed(value) => RegistryFileContents::Parsed(value),
        BoundedRead::Malformed => RegistryFileContents::Malformed,
        BoundedRead::Unreadable(error) => RegistryFileContents::Unreadable(error),
        BoundedRead::PastByteBound => {
            eprintln!(
                "[Plugin] Ignoring an oversized plugin scan registry at {}",
                location.display()
            );
            RegistryFileContents::PastByteBound
        }
    }
}

/// One shape out of the registry file, or nothing, whatever kept it out.
fn read_bounded_registry_file<T: DeserializeOwned>(location: &Path) -> Option<T> {
    match read_registry_file_contents(location) {
        RegistryFileContents::Parsed(value) => Some(value),
        RegistryFileContents::Missing
        | RegistryFileContents::Malformed
        | RegistryFileContents::PastByteBound
        | RegistryFileContents::Unreadable(_) => None,
    }
}

/// The quarantine column alone, at this build's own schema; see
/// [`PluginRegistryStore::quarantine_in_force`].
#[derive(Deserialize)]
struct QuarantineColumn {
    schema_version: u32,
    #[serde(default)]
    quarantine: Option<BTreeMap<String, PersistedQuarantineEntry>>,
}

#[derive(Deserialize)]
struct DocumentGeneration {
    schema_version: u32,
    #[serde(default)]
    generation: u64,
}

fn read_registry_generation(location: &Path) -> Option<u64> {
    match read_registry_file_contents::<DocumentGeneration>(location) {
        RegistryFileContents::Parsed(doc) if doc.schema_version == SCAN_REGISTRY_SCHEMA_VERSION => {
            Some(doc.generation)
        }
        _ => None,
    }
}

/// The keyed columns of whatever is on disk now, at this build's own schema,
/// whether or not the rest of the document parses.
///
/// [`PluginRegistryStore::persist`] needs these columns from a file another
/// writer owns half of. Deserializing the whole document to reach them ties a
/// sibling's quarantine record to this
/// build's ability to parse the sibling's rows — a same-schema row this build
/// cannot parse, or a row this build corrupted, and the column reads as empty
/// and the persist erases every quarantine decision in it. But the column must not survive a
/// document from a *different* schema: those rows belong to a shape this
/// build never agreed to, and letting them through here would have
/// `persist` copy them verbatim into the schema-[`SCAN_REGISTRY_SCHEMA_VERSION`]
/// document it writes next — resurrecting quarantine state a whole-document
/// schema check would otherwise have discarded outright.
///
/// One read serves both: the rows are `None` when the document as a whole
/// cannot be read — another schema, a row this build cannot parse, no
/// `quarantine` column, more rows than a scan can produce — while the columns
/// survive that, as above.
///
/// A missing file reads as an empty one. A file that is there and cannot be
/// read is the error, because nothing about what it holds is known.
fn read_registry_file(location: &Path) -> Result<RegistryFileRead, std::io::Error> {
    let columns = match read_registry_file_contents::<KeyedColumns>(location) {
        RegistryFileContents::Parsed(columns)
            if columns.schema_version == SCAN_REGISTRY_SCHEMA_VERSION =>
        {
            columns
        }
        RegistryFileContents::Missing => {
            return Ok(RegistryFileRead {
                entries: Some(BTreeMap::new()),
                ..RegistryFileRead::default()
            })
        }
        RegistryFileContents::Unreadable(error) => return Err(error),
        RegistryFileContents::Parsed(_)
        | RegistryFileContents::Malformed
        | RegistryFileContents::PastByteBound => return Ok(RegistryFileRead::default()),
    };
    let entries = match (columns.entries, columns.quarantine.is_some()) {
        (Some(rows), true) => parse_entries_within_bound(location, rows),
        _ => None,
    };
    Ok(RegistryFileRead {
        generation: columns.generation,
        entries,
        quarantine: columns.quarantine.unwrap_or_default(),
        scan_consumption: columns.scan_consumption,
    })
}

/// What one read of the registry file yielded; see [`read_registry_file`].
#[derive(Default)]
struct RegistryFileRead {
    generation: u64,
    entries: Option<BTreeMap<String, PersistedPluginEntry>>,
    quarantine: BTreeMap<String, PersistedQuarantineEntry>,
    scan_consumption: BTreeMap<String, PersistedScanConsumption>,
}

/// The rows of an `entries` column, or nothing when it has more rows than a
/// scan can produce or a row does not parse. Absent rather than truncated, for
/// the reason [`read_registry_document`] gives.
fn parse_entries_within_bound(
    location: &Path,
    rows: serde_json::Value,
) -> Option<BTreeMap<String, PersistedPluginEntry>> {
    if rows
        .as_object()
        .is_some_and(|object| object.len() > MAX_REGISTRY_ENTRIES)
    {
        eprintln!(
            "[Plugin] Ignoring a plugin scan registry with more rows than a scan can produce at {}",
            location.display()
        );
        return None;
    }
    serde_json::from_value(rows).ok()
}

/// Remove the file's rows that a completed scan here found gone and that no
/// other decision covers: not a key this process decided about, and not a
/// quarantined path, whose last-known row survives a scan as it does in memory.
fn remove_rows_of_completed_scans(
    entries: &mut BTreeMap<String, PersistedPluginEntry>,
    stored: &StoredRegistry,
    quarantine: &BTreeMap<String, PersistedQuarantineEntry>,
) {
    if stored.pending_removals.is_empty() {
        return;
    }
    entries.retain(|key, entry| {
        stored.entries_touched.contains(key)
            || quarantine.contains_key(&entry.plugin.path)
            || stored
                .pending_removals
                .keeps(Path::new(&entry.plugin.path), entry.written_generation)
    });
}

/// Replace `on_disk`'s value for every key in `touched` with this process's
/// decision about it — the value in `ours`, or its absence — and leave every
/// other key as the file has it.
fn overlay_touched_keys<V: Clone>(
    on_disk: &mut BTreeMap<String, V>,
    ours: &BTreeMap<String, V>,
    touched: &BTreeSet<String>,
) {
    for key in touched {
        match ours.get(key) {
            Some(value) => {
                on_disk.insert(key.clone(), value.clone());
            }
            None => {
                on_disk.remove(key);
            }
        }
    }
}

/// Read the registry document, or nothing.
fn read_registry_document(location: &Path) -> Option<PersistedScanRegistry> {
    let document: PersistedScanRegistry = read_bounded_registry_file(location)?;
    if document.schema_version != SCAN_REGISTRY_SCHEMA_VERSION {
        return None;
    }
    if document.entries.len() > MAX_REGISTRY_ENTRIES {
        // Absent, not truncated, for the reason a corrupt file is absent: a
        // registry this build reads in part is a lookup table that says "no
        // such plugin" for plugins the user has already scanned, and nothing
        // downstream can tell that apart from a genuine miss.
        eprintln!(
            "[Plugin] Ignoring a plugin scan registry with more rows than a scan can produce at {}",
            location.display()
        );
        return None;
    }
    Some(document)
}

/// The sidecar file whose lock serializes every write of the registry at
/// `location`. Beside it, so every process that writes the registry finds the
/// same one.
fn registry_lock_location(location: &Path) -> PathBuf {
    let mut lock = location.as_os_str().to_owned();
    lock.push(".lock");
    PathBuf::from(lock)
}

/// Take the exclusive lock every [`PluginRegistryStore::persist`] over
/// `location` holds from its read to its rename, waiting for a holder in any
/// process. Released when the returned file is dropped, and by the operating
/// system when its holder dies.
///
/// A sidecar rather than the registry itself: the rename replaces the
/// registry's inode, so a lock on it would guard a file no later writer opens.
fn lock_registry_file(location: &Path) -> std::io::Result<File> {
    if let Some(directory) = location.parent() {
        fs::create_dir_all(directory)?;
    }
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(registry_lock_location(location))?;
    lock.lock()?;
    Ok(lock)
}

/// Write through a temporary file and rename over the target, so a process that
/// dies mid-write leaves the previous registry intact rather than a truncated
/// one the next boot has to discard.
///
/// The temporary file is named per writer, not per registry. The atomicity the
/// rename buys is only worth having if the bytes being renamed are one writer's:
/// a shared name lets a second instance truncate this one's half-written file
/// and publish the interleaving of both. Same directory, because a rename is
/// only atomic within a filesystem.
fn write_registry_document(
    location: &Path,
    document: &PersistedScanRegistryRef<'_>,
) -> Result<(), RegistryWriteError> {
    let directory = location
        .parent()
        .ok_or_else(|| RegistryWriteError::NoParent(location.to_path_buf()))?;
    fs::create_dir_all(directory).map_err(|source| RegistryWriteError::Uncreatable {
        path: directory.to_path_buf(),
        source,
    })?;

    let bytes = serde_json::to_vec(document).map_err(RegistryWriteError::Unserializable)?;
    let nonce = TEMPORARY_FILE_NONCE.fetch_add(1, Ordering::Relaxed);
    let temporary_location = directory.join(format!(
        "{REGISTRY_TEMPORARY_FILE_STEM}.{}.{nonce}.tmp",
        std::process::id()
    ));
    fs::write(&temporary_location, &bytes).map_err(|source| RegistryWriteError::Unwritable {
        path: temporary_location.clone(),
        source,
    })?;
    fs::rename(&temporary_location, location).map_err(|source| {
        let _ = fs::remove_file(&temporary_location);
        RegistryWriteError::Unreplaceable {
            path: location.to_path_buf(),
            source,
        }
    })
}

/// Why the registry file could not be saved. Only logged: a failed save keeps
/// the scan's rows in memory for the session that produced them.
#[derive(Debug)]
enum RegistryWriteError {
    NoParent(PathBuf),
    Uncreatable {
        path: PathBuf,
        source: std::io::Error,
    },
    Unserializable(serde_json::Error),
    Unwritable {
        path: PathBuf,
        source: std::io::Error,
    },
    Unreplaceable {
        path: PathBuf,
        source: std::io::Error,
    },
}

impl std::fmt::Display for RegistryWriteError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoParent(location) => {
                write!(formatter, "{} has no parent directory", location.display())
            }
            Self::Uncreatable { path, source } => {
                write!(formatter, "cannot create {}: {source}", path.display())
            }
            Self::Unserializable(error) => {
                write!(formatter, "cannot serialize the registry: {error}")
            }
            Self::Unwritable { path, source } => {
                write!(formatter, "cannot write {}: {source}", path.display())
            }
            Self::Unreplaceable { path, source } => {
                write!(formatter, "cannot replace {}: {source}", path.display())
            }
        }
    }
}

impl std::error::Error for RegistryWriteError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::NoParent(_) => None,
            Self::Unserializable(error) => Some(error),
            Self::Uncreatable { source, .. }
            | Self::Unwritable { source, .. }
            | Self::Unreplaceable { source, .. } => Some(source),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use daw_plugin_host::scanner::ScannedParameterDescriptor;
    use std::fs::{File, FileTimes};
    use std::time::{Duration, SystemTime};

    struct TestRegistryRoot {
        root: PathBuf,
    }

    impl TestRegistryRoot {
        fn create(test_name: &str) -> Self {
            let unique_suffix = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock should be after unix epoch")
                .as_nanos();
            // Canonical, because the scan policy refuses any path with a
            // symlink component and the platform temp directory reaches through
            // one on macOS. An uncanonicalized fixture makes every hydration
            // refuse for the wrong reason, which reads as a passing staleness
            // test that never checked staleness.
            let root = fs::canonicalize(std::env::temp_dir())
                .expect("the temp directory should resolve")
                .join(format!(
                    "sourdaw-{test_name}-{}-{unique_suffix}",
                    std::process::id()
                ));
            fs::create_dir_all(root.join("plugins")).expect("test plugin root should be created");
            Self { root }
        }

        /// A policy that authorizes this test's plugin directory and nothing
        /// else — the platform defaults are the user's real plugin folders, and
        /// no test may write into those.
        fn scan_policy(&self) -> PluginScanPolicy {
            PluginScanPolicy::with_allowed_roots(vec![self.root.join("plugins")])
        }

        fn store(&self) -> PluginRegistryStore {
            PluginRegistryStore::at(self.root.join(REGISTRY_FILE_NAME))
        }

        fn write_plugin_file(&self, file_name: &str, contents: &[u8]) -> PathBuf {
            let path = self.root.join("plugins").join(file_name);
            fs::write(&path, contents).expect("test plugin file should be written");
            path
        }
    }

    impl Drop for TestRegistryRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    /// A fully inspected scan result: an instance was created, so `parameters`
    /// is an answer and there is no parameter reason.
    fn scanned_plugin(path: &Path, stable_id: &str) -> ScannedPlugin {
        ScannedPlugin {
            id: stable_id.to_string(),
            name: "Vendor Reverb".to_string(),
            vendor: "Vendor".to_string(),
            format: "clap".to_string(),
            category: "effect".to_string(),
            path: path.display().to_string(),
            version: "1.0.0".to_string(),
            descriptor_id: "com.vendor.reverb".to_string(),
            num_inputs: 2,
            num_outputs: 2,
            num_parameters: 0,
            has_custom_ui: true,
            parameters: Some(Vec::new()),
            parameter_metadata_reason: None,
            capability_metadata_reason: None,
        }
    }

    /// One scan row per `(key, plugin)` pair, the shape `persist` takes.
    fn rows_for(plugins: Vec<(&str, ScannedPlugin)>) -> Vec<ScanRow> {
        plugins
            .into_iter()
            .map(|(key, plugin)| ScanRow {
                keys: vec![key.to_string()],
                fingerprint: scanned_file_fingerprint(&plugin),
                plugin,
            })
            .collect()
    }

    fn one_row(path: &Path, stable_id: &str) -> Vec<ScanRow> {
        rows_for(vec![(stable_id, scanned_plugin(path, stable_id))])
    }

    /// The scope of a completed scan of the whole test plugin folder that
    /// found nothing in it.
    fn removing_every_row_under(test_root: &TestRegistryRoot) -> CompletedScanScope {
        CompletedScanScope::new(true, vec![test_root.root.join("plugins")], Vec::new())
    }

    /// The scope of a partial scan that scanned no path any row names.
    fn removing_nothing() -> CompletedScanScope {
        CompletedScanScope::new(false, Vec::new(), Vec::new())
    }

    /// A row persisted with no file identity, whose file is gone, must not
    /// hydrate: a missing file and a missing identity both read as `None`, and
    /// two `None`s are equal without being the same file.
    ///
    /// Mutation this catches: dropping `recorded.is_some() &&` from
    /// `entry_is_still_the_scanned_file`, which resolves the missing file.
    #[test]
    fn a_row_without_file_identity_whose_file_is_missing_does_not_hydrate() {
        let test_root = TestRegistryRoot::create("registry-hydrate-no-identity-missing");
        let missing_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&missing_path, "aaaa1111"));
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let mut document: serde_json::Value = serde_json::from_slice(
            &std::fs::read(&location).expect("the registry file was written"),
        )
        .expect("the registry file is JSON");
        for row in document["entries"]
            .as_object_mut()
            .expect("the document has entries")
            .values_mut()
        {
            row.as_object_mut()
                .expect("a row is an object")
                .remove("file_identity")
                .expect("this build writes file_identity, so the fixture removes it");
        }
        std::fs::write(
            &location,
            serde_json::to_vec(&document).expect("JSON writes"),
        )
        .expect("the identity-less document is written back");
        std::fs::remove_file(&missing_path).expect("the plugin file should be removable");

        let next_launch = test_root.store();
        let registry = Mutex::new(HashMap::new());
        next_launch.hydrate_into(&registry, &test_root.scan_policy());

        assert!(
            next_launch.last_known_entry("aaaa1111").is_some(),
            "the row must reach the file, or this test proves nothing about hydration"
        );
        assert!(
            registry
                .lock()
                .expect("registry lock should be available")
                .is_empty(),
            "a row with no recorded identity and no file must not become a registry hit"
        );
    }

    /// A quarantined candidate is scanned but publishes nothing, so the scan's
    /// retention predicate reads it as gone. Its row is the last-known
    /// location the activation miss path rescans, and an ordinary scan skips
    /// the candidate, so a dropped row would never come back.
    #[test]
    fn a_completed_scan_keeps_the_row_of_a_quarantined_path() {
        let test_root = TestRegistryRoot::create("registry-removal-quarantined");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let store = test_root.store();
        store.persist(&one_row(&plugin_path, "aaaa1111"));
        store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);

        // Partial scan (nothing authorized by it) and complete scan (the root
        // is scanned and nothing was found) both read the row as gone.
        store.apply_completed_scan_removals(removing_every_row_under(&test_root));
        store.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let last_known = next_launch
            .last_known_entry("aaaa1111")
            .expect("a quarantined path's row must survive a completed scan");
        assert_eq!(last_known.plugin.path, plugin_path.display().to_string());
        assert!(next_launch.is_quarantined(&plugin_path).is_some());
    }

    /// Only the quarantined path is spared: a sibling row the same scan reads
    /// as gone still goes.
    #[test]
    fn a_completed_scan_still_removes_an_unquarantined_row_beside_a_quarantined_one() {
        let test_root = TestRegistryRoot::create("registry-removal-sibling");
        let hostile_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes-2");
        let store = test_root.store();
        let mut rows = one_row(&hostile_path, "hostile01");
        rows.extend(one_row(&gone_path, "gone0001"));
        store.persist(&rows);
        store.quarantine_failure(&hostile_path, "Plugin scan helper timed out".to_string(), 1);

        store.apply_completed_scan_removals(removing_every_row_under(&test_root));

        assert!(store.last_known_entry("hostile01").is_some());
        assert!(
            store.last_known_entry("gone0001").is_none(),
            "a scanned, unquarantined row that published nothing is gone from disk"
        );
    }

    /// A retry clears the quarantine before its helper runs; a row that then
    /// publishes is replaced normally, and one that still publishes nothing
    /// is removed like any other.
    #[test]
    fn a_cleared_quarantine_no_longer_spares_its_row() {
        let test_root = TestRegistryRoot::create("registry-removal-cleared");
        let plugin_path = test_root.write_plugin_file("Retried.clap", b"clap-bytes");
        let store = test_root.store();
        store.persist(&one_row(&plugin_path, "aaaa1111"));
        store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
        store.clear_quarantine(&plugin_path);

        store.apply_completed_scan_removals(removing_every_row_under(&test_root));

        assert!(store.last_known_entry("aaaa1111").is_none());
    }

    /// A kept quarantined row is replaced by the retry's own publication.
    #[test]
    fn a_kept_quarantined_row_is_replaced_when_the_retry_publishes() {
        let test_root = TestRegistryRoot::create("registry-removal-retry-publishes");
        let plugin_path = test_root.write_plugin_file("Retried.clap", b"clap-bytes");
        let store = test_root.store();
        store.persist(&one_row(&plugin_path, "aaaa1111"));
        store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
        store.apply_completed_scan_removals(removing_every_row_under(&test_root));

        store.clear_quarantine(&plugin_path);
        let mut republished = scanned_plugin(&plugin_path, "aaaa1111");
        republished.version = "2.0.0".to_string();
        store.persist(&rows_for(vec![("aaaa1111", republished)]));
        store.apply_completed_scan_removals(removing_nothing());

        let row = store
            .last_known_entry("aaaa1111")
            .expect("the republished row is kept");
        assert_eq!(row.plugin.version, "2.0.0");
    }

    /// A kept quarantined row must not become a registry hit on the next
    /// launch: that would load in process a plugin whose helper just crashed.
    #[test]
    fn hydration_keeps_a_quarantined_row_as_last_known_but_not_loadable() {
        let test_root = TestRegistryRoot::create("registry-hydrate-quarantined");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let store = test_root.store();
        store.persist(&one_row(&plugin_path, "aaaa1111"));
        store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
        store.persist(&[]);

        let next_launch = test_root.store();
        let registry = Mutex::new(HashMap::new());
        next_launch.hydrate_into(&registry, &test_root.scan_policy());

        assert!(registry.lock().expect("registry lock").is_empty());
        assert!(next_launch.last_known_entry("aaaa1111").is_some());
    }

    /// The defect: nothing survived the process, so a saved project reopened
    /// against an empty registry and failed every plugin in it.
    #[test]
    fn a_persisted_entry_resolves_again_in_a_new_process() {
        let test_root = TestRegistryRoot::create("registry-hydrate");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        // A second store over the same file is the next launch: nothing carries
        // over but what was written.
        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        let registry = next_launch_registry.lock().expect("registry lock");
        let entry = registry
            .get("aaaa1111")
            .expect("the persisted entry must resolve without a new scan");
        assert_eq!(entry.path, plugin_path.display().to_string());
        assert_eq!(entry.descriptor_id, "com.vendor.reverb");
        assert_eq!(entry.name, "Vendor Reverb");
        assert_eq!(entry.format, "clap");
        assert_eq!(entry.stable_id, "aaaa1111");
    }

    /// The scan runs in its own process with its own store, so the file gains
    /// a row after the session hydrated. A miss takes it from the file.
    #[test]
    fn a_row_the_scan_process_wrote_after_hydration_is_adopted_on_a_miss() {
        let test_root = TestRegistryRoot::create("registry-adopt-sibling");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_some());
        assert_eq!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .expect("the scan process's row must be loadable here")
                .path,
            plugin_path.display().to_string()
        );
    }

    /// A row the file quarantines is still the plugin's last-known location,
    /// so a load can rescan it, but it is never a registry hit.
    #[test]
    fn an_adopted_row_whose_path_the_file_quarantines_is_last_known_only() {
        let test_root = TestRegistryRoot::create("registry-adopt-quarantined");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let scan_process = test_root.store();
        scan_process.persist(&one_row(&plugin_path, "aaaa1111"));
        scan_process.quarantine_failure(
            &plugin_path,
            "Plugin scan helper timed out".to_string(),
            1,
        );
        scan_process.persist(&[]);

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_some());
        assert!(session_registry.lock().expect("registry lock").is_empty());
    }

    /// A row whose plugin file was rewritten after the row was written
    /// describes a file that is gone, so it is a last-known location and never
    /// a registry hit. The rewrite changes the size, which the fingerprint
    /// compares.
    #[test]
    fn an_adopted_row_whose_plugin_file_was_rewritten_is_last_known_only() {
        let test_root = TestRegistryRoot::create("registry-adopt-rewritten");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        test_root.write_plugin_file("Reverb.clap", b"clap-bytes-of-another-length");

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_some());
        assert!(session_registry.lock().expect("registry lock").is_empty());
    }

    /// A row whose plugin file was removed after the row was written is a
    /// last-known location and never a registry hit.
    #[test]
    fn an_adopted_row_whose_plugin_file_was_removed_is_last_known_only() {
        let test_root = TestRegistryRoot::create("registry-adopt-file-removed");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        fs::remove_file(&plugin_path).expect("the plugin file should be removed");

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_some());
        assert!(session_registry.lock().expect("registry lock").is_empty());
    }

    /// A completed scan here that removed a row outranks the file's copy: the
    /// removal is this process's decision, and the file only lags it.
    #[test]
    fn a_row_a_completed_scan_here_removed_is_not_adopted_from_the_file() {
        let test_root = TestRegistryRoot::create("registry-adopt-removed");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        // Hydrated, never written here: the removal alone is this process's
        // decision about the key.
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_none());
        assert!(session_registry.lock().expect("registry lock").is_empty());
    }

    /// The removal reaches a row the scan process wrote after this one hydrated
    /// when it persists, so a miss before that persist must not adopt the same
    /// row back: it would put a plugin the scan found gone into the registry.
    #[test]
    fn a_row_the_scan_process_wrote_after_hydration_is_not_adopted_once_a_completed_scan_here_removed_it(
    ) {
        let test_root = TestRegistryRoot::create("registry-adopt-removed-unheld");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_none());
        assert!(session_registry.lock().expect("registry lock").is_empty());
    }

    /// A partial scan owns only the paths it scanned: a row under a root it did
    /// not scan survives it, in memory, in the file and for adoption.
    #[test]
    fn a_partial_scan_here_keeps_every_row_at_a_path_it_did_not_scan() {
        let test_root = TestRegistryRoot::create("registry-partial-scan-keeps");
        let scanned_path = test_root.write_plugin_file("Scanned.clap", b"clap-bytes-scanned");
        let unscanned_path = test_root.write_plugin_file("Unscanned.clap", b"clap-bytes-unscanned");
        let other_process = test_root.store();
        other_process.persist(&one_row(&scanned_path, "aaaa1111"));
        other_process.persist(&one_row(&unscanned_path, "bbbb2222"));
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        let late_path = test_root.write_plugin_file("Late.clap", b"clap-bytes-late");
        other_process.persist(&one_row(&late_path, "cccc3333"));

        session.apply_completed_scan_removals(CompletedScanScope::new(
            false,
            Vec::new(),
            vec![scanned_path.clone()],
        ));
        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "cccc3333",
        );
        session.persist(&[]);

        assert!(session.last_known_entry("aaaa1111").is_none());
        assert!(session.last_known_entry("bbbb2222").is_some());
        assert!(
            session.last_known_entry("cccc3333").is_some(),
            "a row at a path the partial scan did not scan is still adopted"
        );
        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(next_launch.last_known_entry("aaaa1111").is_none());
        assert!(next_launch.last_known_entry("bbbb2222").is_some());
        assert!(next_launch.last_known_entry("cccc3333").is_some());
    }

    /// A completed scan of one root keeps (and still adopts) rows under a
    /// sibling root whose path shares the scanned root's string prefix.
    #[test]
    fn a_completed_scan_of_one_root_still_adopts_a_sibling_root_sharing_its_prefix() {
        let test_root = TestRegistryRoot::create("registry-adopt-sibling-prefix");
        let scanned_root = test_root.root.join("plugins");
        let sibling_root = test_root.root.join("plugins-other");
        fs::create_dir_all(&sibling_root).expect("sibling plugin root should be created");
        let gone_path = scanned_root.join("Gone.clap");
        let sibling_path = sibling_root.join("Sibling.clap");
        fs::write(&gone_path, b"clap-bytes-gone").expect("gone plugin file should be written");
        fs::write(&sibling_path, b"clap-bytes-sibling")
            .expect("sibling plugin file should be written");
        let policy =
            PluginScanPolicy::with_allowed_roots(vec![scanned_root.clone(), sibling_root.clone()]);
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &policy);
        let other_process = test_root.store();
        other_process.persist(&one_row(&gone_path, "gone1111"));
        other_process.persist(&one_row(&sibling_path, "sibl2222"));

        session.apply_completed_scan_removals(CompletedScanScope::new(
            true,
            vec![scanned_root],
            Vec::new(),
        ));
        session.adopt_entry_written_elsewhere(&session_registry, &policy, "gone1111");
        session.adopt_entry_written_elsewhere(&session_registry, &policy, "sibl2222");

        assert!(session.last_known_entry("gone1111").is_none());
        assert!(!session_registry
            .lock()
            .expect("registry lock")
            .contains_key("gone1111"));
        assert!(
            session.last_known_entry("sibl2222").is_some(),
            "a sibling root sharing the scanned root's string prefix must still be adopted"
        );
        assert!(session_registry
            .lock()
            .expect("registry lock")
            .contains_key("sibl2222"));

        session.persist(&[]);
        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &policy);
        assert!(next_launch.last_known_entry("gone1111").is_none());
        assert!(next_launch.last_known_entry("sibl2222").is_some());
    }

    /// A partial scan after a complete scan of a different root removes only
    /// what each scan owns, leaving an uncovered row intact in memory and on
    /// disk.
    #[test]
    fn a_partial_scan_after_a_complete_one_removes_only_what_each_owns() {
        let test_root = TestRegistryRoot::create("registry-partial-after-complete");
        let first_root = test_root.root.join("plugins");
        let complete_root = first_root.join("elsewhere");
        fs::create_dir_all(&complete_root).expect("complete scan root should be created");
        let complete_gone_path = complete_root.join("CompleteGone.clap");
        fs::write(&complete_gone_path, b"clap-bytes-complete")
            .expect("complete-gone plugin file should be written");
        let partial_gone_path =
            test_root.write_plugin_file("PartialGone.clap", b"clap-bytes-partial");
        let kept_path = test_root.write_plugin_file("Kept.clap", b"clap-bytes-kept");
        let other_process = test_root.store();
        other_process.persist(&one_row(&complete_gone_path, "comp1111"));
        other_process.persist(&one_row(&partial_gone_path, "part2222"));
        other_process.persist(&one_row(&kept_path, "kept3333"));
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        session.apply_completed_scan_removals(CompletedScanScope::new(
            true,
            vec![complete_root],
            Vec::new(),
        ));
        session.apply_completed_scan_removals(CompletedScanScope::new(
            false,
            Vec::new(),
            vec![partial_gone_path.clone()],
        ));

        assert!(session.last_known_entry("comp1111").is_none());
        assert!(session.last_known_entry("part2222").is_none());
        assert!(
            session.last_known_entry("kept3333").is_some(),
            "neither scan covered this plugin's path"
        );

        session.persist(&[]);
        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(next_launch.last_known_entry("comp1111").is_none());
        assert!(next_launch.last_known_entry("part2222").is_none());
        assert!(
            next_launch.last_known_entry("kept3333").is_some(),
            "neither scan covered this plugin's path"
        );
    }

    /// A targeted rescan persists from the session process. Writing that
    /// process's view back whole erased every row the scan process had
    /// written since, so the next launch lost a plugin the user had scanned.
    #[test]
    fn a_persist_here_keeps_a_row_the_scan_process_wrote_after_hydration() {
        let test_root = TestRegistryRoot::create("registry-persist-keeps-sibling");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let scanned_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&scanned_path, "aaaa1111"));
        let rescanned_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");

        session.persist(&one_row(&rescanned_path, "bbbb2222"));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_some(),
            "the scan process's row must survive a persist from the session"
        );
        assert!(next_launch.last_known_entry("bbbb2222").is_some());
    }

    /// The merge defers to the file only for keys this process never decided
    /// about: a removal made here still reaches the file.
    #[test]
    fn a_persist_here_still_writes_out_a_row_a_completed_scan_here_removed() {
        let test_root = TestRegistryRoot::create("registry-persist-removal");
        let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
        let kept_path = test_root.write_plugin_file("Kept.clap", b"clap-bytes-2");
        test_root.store().persist(&one_row(&gone_path, "gone0001"));
        // Hydrated, never written here: the scan process removing a plugin the
        // user uninstalled, which it only ever read from the file.
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        session.persist(&one_row(&kept_path, "kept0001"));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(next_launch.last_known_entry("gone0001").is_none());
        assert!(next_launch.last_known_entry("kept0001").is_some());
    }

    /// A clear here is this process's own decision, but once it is written the
    /// other process's later quarantine of the same path is the file's news:
    /// either view quarantining the path keeps its row from being a hit.
    #[test]
    fn a_path_cleared_here_and_quarantined_again_there_is_not_adopted_as_a_hit() {
        let test_root = TestRegistryRoot::create("registry-adopt-requarantined");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        session.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
        session.clear_quarantine(&plugin_path);
        session.persist(&[]);
        let scan_process = test_root.store();
        scan_process.persist(&one_row(&plugin_path, "aaaa1111"));
        scan_process.quarantine_failure(
            &plugin_path,
            "Plugin scan helper timed out".to_string(),
            2,
        );
        scan_process.persist(&[]);

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_some());
        assert!(
            session_registry.lock().expect("registry lock").is_empty(),
            "a path the file quarantines must not load because this process once cleared it"
        );
    }

    /// Hydration keeps a refused row as the last-known location, and that row
    /// is the file's record, not a decision: a fresh row the other process
    /// writes for the moved or reinstalled plugin replaces it.
    #[test]
    fn a_row_hydration_refused_is_replaced_by_the_fresh_row_written_elsewhere() {
        let test_root = TestRegistryRoot::create("registry-adopt-over-stale");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        test_root.write_plugin_file("Reverb.clap", b"clap-bytes-of-another-length");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        assert!(session_registry.lock().expect("registry lock").is_empty());
        assert!(session.last_known_entry("aaaa1111").is_some());
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(
            session_registry
                .lock()
                .expect("registry lock")
                .contains_key("aaaa1111"),
            "the fresh row for the rewritten plugin must be a registry hit"
        );
        assert_eq!(
            session
                .last_known_entry("aaaa1111")
                .expect("the key keeps a last-known row")
                .file_size_bytes,
            b"clap-bytes-of-another-length".len() as u64,
            "the last-known row must be the fresh one, not the refused stale one"
        );
    }

    /// A removal written to the file is the file's news like any other: when
    /// the other process writes the key again, the key is adoptable again.
    #[test]
    fn a_row_removed_and_written_here_is_adopted_when_written_again_elsewhere() {
        let test_root = TestRegistryRoot::create("registry-adopt-after-written-removal");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        assert!(session_registry
            .lock()
            .expect("registry lock")
            .contains_key("aaaa1111"));
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));
        // What the scan publisher does to the live registry beside the store.
        session_registry.lock().expect("registry lock").clear();
        session.persist(&[]);
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(
            session_registry
                .lock()
                .expect("registry lock")
                .contains_key("aaaa1111"),
            "a reinstalled plugin must resolve again once the removal is on disk"
        );
    }

    /// A row written here once stops outranking the file: when the other
    /// process's completed scan removes it, a later persist here must not
    /// write it back.
    #[test]
    fn a_row_written_here_and_removed_there_is_not_restored_by_a_later_persist() {
        let test_root = TestRegistryRoot::create("registry-persist-after-removal-elsewhere");
        let first_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let second_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        session.persist(&one_row(&first_path, "xxxx0001"));
        let scan_process = test_root.store();
        scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        scan_process.apply_completed_scan_removals(removing_every_row_under(&test_root));
        scan_process.persist(&[]);

        session.persist(&one_row(&second_path, "yyyy0002"));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("xxxx0001").is_none(),
            "a row the other process's completed scan removed must stay removed"
        );
        assert!(next_launch.last_known_entry("yyyy0002").is_some());
    }

    /// A completed scan here found the plugin gone, and the row for it was
    /// written by the other process after this one hydrated: the removal must
    /// reach the file's row, which this process never held.
    #[test]
    fn a_completed_scan_here_removes_a_row_the_scan_process_wrote_after_hydration() {
        let test_root = TestRegistryRoot::create("registry-removal-reaches-sibling-row");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        fs::remove_file(&plugin_path).expect("the plugin file should be removed");

        session.apply_completed_scan_removals(removing_every_row_under(&test_root));
        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_none(),
            "a row for a plugin this scan found gone must not outlive the scan"
        );
    }

    /// A write that fails leaves the file as it was, so the decisions it would
    /// have carried stay pending and the next persist writes them.
    #[cfg(unix)]
    #[test]
    fn a_failed_persist_keeps_a_completed_scans_removals_for_the_next_one() {
        use std::os::unix::fs::PermissionsExt;

        let test_root = TestRegistryRoot::create("registry-failed-write-keeps-removals");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        fs::remove_file(&plugin_path).expect("the plugin file should be removed");
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        // The temporary file cannot be created in a directory nobody may write.
        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
            .expect("the registry directory should become read-only");
        session.persist(&[]);
        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
            .expect("the registry directory should become writable again");
        let after_failed_write = test_root.store();
        after_failed_write.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            after_failed_write.last_known_entry("aaaa1111").is_some(),
            "the fixture's write must have failed, or it proves nothing about retaining the scope"
        );

        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_none(),
            "the removal a failed write could not carry must reach the file on the next persist"
        );
    }

    /// A write that fails leaves the file as it was, so a row scanned here
    /// stays a decision not yet written and the next persist carries it.
    ///
    /// Mutation this catches: clearing `entries_touched` before the write
    /// result is checked, which lets the file's rows outrank the unwritten one.
    #[cfg(unix)]
    #[test]
    fn a_failed_persist_keeps_a_row_scanned_here_for_the_next_one() {
        use std::os::unix::fs::PermissionsExt;

        let test_root = TestRegistryRoot::create("registry-failed-write-keeps-scanned-row");
        let other_path = test_root.write_plugin_file("Other.clap", b"clap-bytes");
        let scanned_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes-reverb");
        // The file must exist so a persist reads it rather than taking this
        // process's view whole.
        test_root.store().persist(&one_row(&other_path, "bbbb2222"));
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
            .expect("the registry directory should become read-only");
        session.persist(&one_row(&scanned_path, "aaaa1111"));
        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
            .expect("the registry directory should become writable again");
        let after_failed_write = test_root.store();
        after_failed_write.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            after_failed_write.last_known_entry("aaaa1111").is_none(),
            "the fixture's write must have failed, or it proves nothing about retaining the row"
        );

        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_some(),
            "the row a failed write could not carry must reach the file on the next persist"
        );
    }

    /// Completed scans of one root that never reach a write fold into one
    /// pending root, however many there are.
    #[test]
    fn many_completed_scans_of_one_root_keep_bounded_pending_removals() {
        let test_root = TestRegistryRoot::create("registry-pending-removals-bounded");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        for _ in 0..100 {
            session.apply_completed_scan_removals(removing_every_row_under(&test_root));
        }

        assert_eq!(session.pending_removal_extent(), (1, 0));
    }

    /// Two completed scans of one root: the second finds a plugin the first
    /// missed, and the row of a plugin neither found is still removed.
    #[test]
    fn a_later_scan_refinding_a_path_keeps_its_row_and_a_path_neither_found_is_removed() {
        let test_root = TestRegistryRoot::create("registry-two-scans-one-root");
        let refound_path = test_root.write_plugin_file("Refound.clap", b"clap-bytes-refound");
        let missed_path = test_root.write_plugin_file("Missed.clap", b"clap-bytes-missed");
        let other_process = test_root.store();
        other_process.persist(&one_row(&refound_path, "aaaa1111"));
        other_process.persist(&one_row(&missed_path, "bbbb2222"));
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        session.apply_completed_scan_removals(removing_every_row_under(&test_root));
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));
        session.persist(&one_row(&refound_path, "aaaa1111"));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_some(),
            "the second scan found this plugin, so its row must be in the file"
        );
        assert!(
            next_launch.last_known_entry("bbbb2222").is_none(),
            "no scan found this plugin, so its row must not outlive them"
        );
    }

    /// A path this process quarantined and has not written is quarantined for
    /// adoption too: the file's row becomes the last-known location and no
    /// registry hit.
    ///
    /// Mutation this catches: dropping the `stored.quarantine` half of the
    /// quarantine check in `adopt_entry_written_elsewhere`.
    #[test]
    fn a_path_quarantined_here_and_unwritten_is_not_adopted_as_a_hit() {
        let test_root = TestRegistryRoot::create("registry-adopt-unwritten-quarantine");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        session.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert!(session.last_known_entry("aaaa1111").is_some());
        assert!(
            session_registry.lock().expect("registry lock").is_empty(),
            "a path quarantined in this process must not load from the file's row"
        );
    }

    /// A live scan owns the registry; the file is the older view and may not
    /// overwrite it.
    #[test]
    fn hydration_does_not_displace_an_entry_this_session_scanned() {
        let test_root = TestRegistryRoot::create("registry-hydrate-additive");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        let mut rescanned =
            PluginRegistryEntry::from_scanned(&scanned_plugin(&plugin_path, "aaaa1111"), None);
        rescanned.name = "Vendor Reverb 2".to_string();
        let session_registry = Mutex::new(HashMap::from([("aaaa1111".to_string(), rescanned)]));
        test_root
            .store()
            .hydrate_into(&session_registry, &test_root.scan_policy());

        assert_eq!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .expect("the scanned entry should still be there")
                .name,
            "Vendor Reverb 2"
        );
    }

    /// A plugin updated in place keeps its path, so the path is not enough to
    /// tell the scanned file from its replacement. Resolving the stale row
    /// would hand activation a descriptor id the file on disk may no longer
    /// carry.
    #[test]
    fn a_plugin_file_whose_size_changed_does_not_hydrate() {
        let test_root = TestRegistryRoot::create("registry-stale-size");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        let scanned_times = File::open(&plugin_path)
            .expect("plugin file should open")
            .metadata()
            .expect("plugin metadata should be readable");
        let scanned_modified = scanned_times
            .modified()
            .expect("plugin mtime should be readable");
        fs::write(&plugin_path, b"clap-bytes-version-2").expect("plugin file should be replaced");
        // Pin the mtime back to the scanned value so only the size differs:
        // the size check has to stand on its own.
        File::options()
            .write(true)
            .open(&plugin_path)
            .expect("plugin file should open for a time update")
            .set_times(FileTimes::new().set_modified(scanned_modified))
            .expect("plugin mtime should be restorable");

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "a plugin file whose size changed must not resolve from the stale entry"
        );
    }

    /// The other half of the same invalidation: a replacement of identical size
    /// is still a different file, and its modification time says so.
    #[test]
    fn a_plugin_file_whose_modification_time_changed_does_not_hydrate() {
        let test_root = TestRegistryRoot::create("registry-stale-mtime");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        File::options()
            .write(true)
            .open(&plugin_path)
            .expect("plugin file should open for a time update")
            .set_times(FileTimes::new().set_modified(SystemTime::now() + Duration::from_secs(120)))
            .expect("plugin mtime should be settable");

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "a plugin file modified since the scan must not resolve from the stale entry"
        );
    }

    /// The third part of the same invalidation: a different file renamed over
    /// the scanned one, with its size and modification time made to match.
    /// Size and age alone read it as the scanned file; its identity does not.
    ///
    /// Mutation this catches: comparing only size and modification time in
    /// `entry_is_still_the_scanned_file`.
    #[test]
    fn a_different_file_with_the_scanned_size_and_age_does_not_hydrate() {
        let test_root = TestRegistryRoot::create("registry-stale-identity");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        let original = fs::metadata(&plugin_path).expect("the scanned file is there");
        let original_modified = original.modified().expect("its mtime is readable");

        let replacement = plugin_path.with_extension("replacement");
        fs::write(&replacement, vec![b'x'; original.len() as usize])
            .expect("the replacement is written");
        File::options()
            .write(true)
            .open(&replacement)
            .expect("the replacement opens for a time update")
            .set_times(FileTimes::new().set_modified(original_modified))
            .expect("the replacement's mtime is settable");
        fs::rename(&replacement, &plugin_path).expect("the replacement is renamed over");
        let replaced = fs::metadata(&plugin_path).expect("the replacement is there");
        assert_eq!(
            (replaced.len(), replaced.modified().expect("mtime")),
            (original.len(), original_modified),
            "the replacement must match on size and age, or this test proves nothing"
        );

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "a different file under the scanned name must not resolve from the stale entry"
        );
    }

    /// A row hydration refused is still where the plugin was last seen, and an
    /// activation miss has nothing else to name.
    #[test]
    fn a_stale_row_is_still_the_last_known_location() {
        let test_root = TestRegistryRoot::create("registry-last-known");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let store = test_root.store();
        store.persist(&one_row(&plugin_path, "aaaa1111"));
        fs::remove_file(&plugin_path).expect("plugin file should be removable");

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        let last_known = next_launch
            .last_known_entry("aaaa1111")
            .expect("the removed plugin's last known location must survive");
        assert_eq!(last_known.plugin.path, plugin_path.display().to_string());
        assert_eq!(last_known.plugin.name, "Vendor Reverb");
    }

    #[test]
    fn a_corrupt_registry_file_reads_as_an_absent_one() {
        let test_root = TestRegistryRoot::create("registry-corrupt");
        fs::write(test_root.root.join(REGISTRY_FILE_NAME), b"{not json at all")
            .expect("corrupt registry should be written");

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(next_launch_registry
            .lock()
            .expect("registry lock")
            .is_empty());
    }

    #[test]
    fn a_registry_file_from_another_schema_reads_as_an_absent_one() {
        let test_root = TestRegistryRoot::create("registry-schema");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let mut document: PersistedScanRegistry =
            serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
                .expect("registry should parse");
        document.schema_version = SCAN_REGISTRY_SCHEMA_VERSION + 1;
        fs::write(
            &location,
            serde_json::to_vec(&document).expect("registry should serialize"),
        )
        .expect("registry should be rewritten");

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "a document this build does not understand must be read as absent, not in part"
        );
    }

    /// The version 4 document an upgrading user actually has on disk, written
    /// out literally rather than derived from a current one.
    ///
    /// A real version 4 row has no `plugin` object at all — no vendor, no
    /// category, no version, no parameter contract — so serde discards the
    /// document before the version gate is ever consulted, exactly as it does
    /// for version 2. What this pins is the outcome an upgrading user gets: one
    /// full rescan, never a row read in part. The version gate itself is pinned
    /// by [`a_current_row_labelled_with_the_previous_schema_version_does_not_hydrate`].
    ///
    /// Mutation this catches: giving `PersistedPluginEntry::plugin` a serde
    /// default admits this row with an invented scan result, and hydration then
    /// resolves a plugin whose vendor, version and parameters are fabrications.
    #[test]
    fn a_literal_version_four_document_reads_as_an_absent_one() {
        let test_root = TestRegistryRoot::create("registry-schema-v4");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let metadata = fs::metadata(&plugin_path).expect("plugin metadata should be readable");
        let size = metadata.len();
        let modified = metadata
            .modified()
            .expect("plugin mtime should be readable")
            .duration_since(UNIX_EPOCH)
            .expect("plugin mtime should be after the unix epoch")
            .as_millis() as u64;
        // Fingerprinted so it would hydrate on every other ground: the file is
        // there, unmodified, inside an authorized root. Only the schema version
        // stops it.
        let document = format!(
            r#"{{"schema_version":4,"entries":{{"aaaa1111":{{"path":{},"stable_id":"aaaa1111","descriptor_id":"com.vendor.reverb","format":"clap","name":"Vendor Reverb","num_inputs":2,"num_outputs":2,"has_custom_ui":true,"file_size_bytes":{size},"file_modified_ms":{modified}}}}},"quarantine":{{}}}}"#,
            serde_json::to_string(&plugin_path.display().to_string())
                .expect("a path should serialize as a JSON string")
        );
        fs::write(test_root.root.join(REGISTRY_FILE_NAME), document)
            .expect("version 4 registry should be written");

        let next_launch_registry = Mutex::new(HashMap::new());
        let store = test_root.store();
        store.hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "a version 4 row carries no scanned plugin to stand in for a scan; it must read as absent"
        );
        assert!(
            store.last_known_entry("aaaa1111").is_none(),
            "the whole document must be absent, not admitted into the persisted view"
        );
    }

    /// The version gate on its own, with a body this build can parse: only the
    /// declared version stops it. Version 5 is written literally rather than
    /// derived from the constant, because a test that says
    /// `SCAN_REGISTRY_SCHEMA_VERSION - 1` moves with the constant and can never
    /// notice a bump that was not made.
    ///
    /// Mutation this catches: leaving `SCAN_REGISTRY_SCHEMA_VERSION` at 5
    /// admits this document, and the row hydrates.
    #[test]
    fn a_current_row_labelled_with_the_previous_schema_version_does_not_hydrate() {
        let test_root = TestRegistryRoot::create("registry-schema-previous");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let mut document: PersistedScanRegistry =
            serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
                .expect("registry should parse");
        document.schema_version = 5;
        fs::write(
            &location,
            serde_json::to_vec(&document).expect("registry should serialize"),
        )
        .expect("registry should be rewritten");

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "the row shape changed under version 6; a document still claiming 5 must read as absent"
        );
    }

    /// The row has to carry the scan's whole answer, not the columns activation
    /// happens to read: the walk republishes it in place of re-inspecting an
    /// unchanged file, so anything it drops is a field the browse list loses on
    /// every run that reuses the row.
    ///
    /// Mutation this catches: persisting any projection of `ScannedPlugin`
    /// instead of the value itself — dropping `vendor`, `category`, `version`,
    /// `num_parameters` or `parameters` — fails the field it dropped.
    #[test]
    fn a_persisted_row_round_trips_the_whole_scanned_plugin() {
        let test_root = TestRegistryRoot::create("registry-round-trip");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let mut plugin = scanned_plugin(&plugin_path, "aaaa1111");
        plugin.vendor = "Valhalla".to_string();
        plugin.category = "reverb".to_string();
        plugin.version = "3.2.1".to_string();
        plugin.num_parameters = 1;
        plugin.parameters = Some(vec![ScannedParameterDescriptor {
            id: 7,
            name: "Mix".to_string(),
            module: Some("Master".to_string()),
            min_value: 0.0,
            max_value: 1.0,
            default_value: 0.5,
            is_automatable: true,
            is_modulatable: false,
            is_stepped: false,
            is_enum: false,
        }]);
        test_root
            .store()
            .persist(&rows_for(vec![("aaaa1111", plugin.clone())]));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let persisted = next_launch
            .last_known_entry("aaaa1111")
            .expect("the persisted row must survive the file")
            .plugin;

        assert_eq!(persisted.vendor, "Valhalla");
        assert_eq!(persisted.category, "reverb");
        assert_eq!(persisted.version, "3.2.1");
        assert_eq!(persisted.num_parameters, 1);
        assert_eq!(persisted.parameters, plugin.parameters);
        assert_eq!(persisted.name, plugin.name);
        assert_eq!(persisted.descriptor_id, plugin.descriptor_id);
        assert_eq!(persisted.num_inputs, plugin.num_inputs);
        assert_eq!(persisted.num_outputs, plugin.num_outputs);
        assert_eq!(persisted.has_custom_ui, plugin.has_custom_ui);
    }

    /// The version 1 document this build actually has to survive, written out
    /// literally rather than derived from a current one.
    ///
    /// Reading it as absent is the stated policy for the schema bump, and the
    /// test above cannot pin it: that one takes a version 2 body and only
    /// raises its version number, so every row still carries the capability
    /// fields and it would keep passing even if the rejection were coming from
    /// serde failing on missing fields rather than from the version check. A
    /// real version 1 row has no `num_inputs`, no `num_outputs`, no
    /// `has_custom_ui` — the fields whose absence is exactly why the document
    /// may not be read in part.
    #[test]
    fn a_literal_version_one_document_reads_as_an_absent_one() {
        let test_root = TestRegistryRoot::create("registry-schema-v1");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let metadata = fs::metadata(&plugin_path).expect("plugin metadata should be readable");
        let size = metadata.len();
        let modified = metadata
            .modified()
            .expect("plugin mtime should be readable")
            .duration_since(UNIX_EPOCH)
            .expect("plugin mtime should be after the unix epoch")
            .as_millis() as u64;
        // Fingerprinted so it would hydrate on every other ground: the file is
        // there, unmodified, inside an authorized root. Only the schema version
        // stops it.
        let document = format!(
            r#"{{"schema_version":1,"entries":{{"aaaa1111":{{"path":{},"stable_id":"aaaa1111","descriptor_id":"com.vendor.reverb","format":"clap","name":"Vendor Reverb","file_size_bytes":{size},"file_modified_ms":{modified}}}}}}}"#,
            serde_json::to_string(&plugin_path.display().to_string())
                .expect("a path should serialize as a JSON string")
        );
        fs::write(test_root.root.join(REGISTRY_FILE_NAME), document)
            .expect("version 1 registry should be written");

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "a version 1 document has no record of whether its zeros were queried; it must read as absent"
        );
    }

    /// The file is data, not a grant: a row naming a path outside the scan
    /// policy's roots resolves to nothing.
    #[test]
    fn a_row_outside_the_scan_policy_roots_does_not_hydrate() {
        let test_root = TestRegistryRoot::create("registry-unauthorized");
        fs::create_dir_all(test_root.root.join("elsewhere"))
            .expect("outside directory should be created");
        let outside_path = test_root.root.join("elsewhere").join("Smuggled.clap");
        fs::write(&outside_path, b"clap-bytes").expect("outside plugin should be written");
        test_root
            .store()
            .persist(&one_row(&outside_path, "aaaa1111"));

        let next_launch_registry = Mutex::new(HashMap::new());
        test_root
            .store()
            .hydrate_into(&next_launch_registry, &test_root.scan_policy());

        assert!(
            next_launch_registry
                .lock()
                .expect("registry lock")
                .is_empty(),
            "the registry file must not authorize a path the scan policy refuses"
        );
    }

    /// The defect a wholesale rewrite produced: `persist` rebuilt the document
    /// from the live registry alone, so every row hydration had refused as
    /// stale — deliberately kept as a last known location — was deleted from
    /// disk by the next save. In the shape that matters, a vendor updates a
    /// folder of plugins in place, the user relaunches, activating one of them
    /// re-indexes just that one, and the save that follows takes every other
    /// plugin's last known location with it.
    #[test]
    fn persisting_a_partial_registry_keeps_the_rows_hydration_refused() {
        let test_root = TestRegistryRoot::create("registry-persist-union");
        let fresh_path = test_root.write_plugin_file("Fresh.clap", b"clap-bytes");
        let stale_path = test_root.write_plugin_file("Stale.clap", b"clap-bytes");
        test_root.store().persist(&rows_for(vec![
            ("fresh0001", scanned_plugin(&fresh_path, "fresh0001")),
            ("stale0001", scanned_plugin(&stale_path, "stale0001")),
        ]));
        // Only the second plugin is updated in place, so only its row goes
        // stale: hydration admits one and refuses the other.
        fs::write(&stale_path, b"clap-bytes-version-2").expect("the plugin should be updated");

        let second_launch = test_root.store();
        let registry = Mutex::new(HashMap::new());
        second_launch.hydrate_into(&registry, &test_root.scan_policy());
        assert_eq!(
            registry.lock().expect("registry lock").len(),
            1,
            "the fixture must produce one admitted row and one refused one"
        );
        // The save any activation triggers: only the plugin that resolved is
        // written, and the refused row is not part of it.
        second_launch.persist(&one_row(&fresh_path, "fresh0001"));

        let third_launch = test_root.store();
        third_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let last_known = third_launch
            .last_known_entry("stale0001")
            .expect("a row refused as stale must survive a save it was not part of");
        assert_eq!(last_known.plugin.path, stale_path.display().to_string());
    }

    /// The other half of the union: a plugin the user actually uninstalled must
    /// not come back out of the file's own copy of it.
    #[test]
    fn persisting_does_not_resurrect_a_row_a_completed_scan_removed() {
        let test_root = TestRegistryRoot::create("registry-persist-removal");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let store = test_root.store();
        store.persist(&one_row(&plugin_path, "aaaa1111"));

        // The scan publisher's retention predicate for a completed scan of the
        // plugin root, run when the scan found nothing there any more.
        let scanned_root = test_root.root.join("plugins");
        store.apply_completed_scan_removals(CompletedScanScope::new(
            true,
            vec![scanned_root],
            Vec::new(),
        ));
        store.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_none(),
            "a row a completed scan removed must not be written back from the persisted view"
        );
    }

    #[test]
    fn a_registry_file_with_more_rows_than_a_scan_can_produce_reads_as_absent() {
        let test_root = TestRegistryRoot::create("registry-row-cap");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let mut entries = BTreeMap::new();
        for index in 0..=MAX_REGISTRY_ENTRIES {
            entries.insert(
                format!("key-{index:05}"),
                PersistedPluginEntry {
                    plugin: scanned_plugin(&plugin_path, &format!("key-{index:05}")),
                    bundle_position: 0,
                    file_size_bytes: 10,
                    file_modified_ms: 0,
                    file_identity: None,
                    written_generation: 0,
                },
            );
        }
        fs::write(
            test_root.root.join(REGISTRY_FILE_NAME),
            serde_json::to_vec(&PersistedScanRegistry {
                schema_version: SCAN_REGISTRY_SCHEMA_VERSION,
                generation: 0,
                entries,
                quarantine: BTreeMap::new(),
                scan_consumption: BTreeMap::new(),
            })
            .expect("the oversized registry should serialize"),
        )
        .expect("the oversized registry should be written");

        let store = test_root.store();
        store.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        assert!(
            store.last_known_entry("key-00000").is_none(),
            "a document past the row cap must be read as absent, not in part"
        );
    }

    /// A document is refused for its byte count, and the count is the reader's
    /// own rather than anything the filesystem declared. Both edges are pinned
    /// because only the pair distinguishes a bound from an absence of one: a
    /// reader with no count at all admits the oversized document, and a reader
    /// that miscounts by one refuses the largest legal one at every launch.
    ///
    /// Bounded here rather than at [`MAX_REGISTRY_FILE_BYTES`] because the real
    /// bound is two gigabytes, and a spec that materialised two gigabytes to
    /// watch them be refused would cost more than the defect.
    /// `the_byte_bound_admits_a_registry_full_of_maximal_rows` pins the
    /// production number itself.
    ///
    /// Mutation this catches: dropping the byte count and letting the parse
    /// decide, which reads the whole document and reports it as parsed. Also
    /// pins that the size check runs ahead of the parse result rather than
    /// alongside it: a source that is both oversized and not JSON at all must
    /// still report `PastByteBound`, never `Malformed` — a reader that reads
    /// `max_bytes + 1` before ever asking whether the bytes parsed would
    /// report the ordinary, silent first-run state for a file that is not
    /// this file at all.
    #[test]
    fn a_document_read_past_the_byte_bound_is_refused_rather_than_parsed() {
        let document = br#"{"schema_version":6,"entries":{},"quarantine":{}}"#;
        let document_bytes = document.len() as u64;

        assert!(
            matches!(
                read_within_byte_bound::<PersistedScanRegistry>(&document[..], document_bytes - 1),
                BoundedRead::PastByteBound
            ),
            "a document one byte past the bound must be refused for its size, \
             not accepted because it happened to parse"
        );
        assert!(
            matches!(
                read_within_byte_bound::<PersistedScanRegistry>(&document[..], document_bytes),
                BoundedRead::Parsed(_)
            ),
            "a document exactly at the bound is the largest legal one and must parse"
        );

        // An opening quote with no closing one: not a JSON document at all,
        // but a shape that keeps the parser reading for the terminator all
        // the way to EOF instead of rejecting the first byte outright — which
        // is what actually exercises the byte count, since a source refused
        // on its very first byte (`b'x'` alone, say) never reads far enough
        // to trip it.
        let max_bytes = 8u64;
        let mut not_json = vec![b'"'];
        not_json.extend(vec![b'x'; (max_bytes + 1) as usize]);
        assert_eq!(not_json.len() as u64, max_bytes + 2);
        assert!(
            matches!(
                read_within_byte_bound::<PersistedScanRegistry>(&not_json[..], max_bytes),
                BoundedRead::PastByteBound
            ),
            "a source that is both oversized and unparseable must be refused for its size, \
             not reported as merely malformed"
        );
    }

    /// The bound has to hold against a file whose declared length is a lie —
    /// a registry replaced by a symlink to a character device declares zero and
    /// then reads forever.
    #[cfg(unix)]
    #[test]
    fn a_registry_symlinked_to_an_endless_device_does_not_read_endlessly() {
        let test_root = TestRegistryRoot::create("registry-endless");
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        std::os::unix::fs::symlink("/dev/zero", &location)
            .expect("the endless-device symlink should be created");

        assert!(
            read_registry_document(&location).is_none(),
            "an endless read must be refused by the bound, not followed"
        );
    }

    /// A `.vst3` bundle as CoreFoundation reads one: the executables under
    /// `Contents/MacOS`, and an `Info.plist` naming which of them is the
    /// bundle's own when `declared_executable` is given.
    #[cfg(target_os = "macos")]
    fn write_vst3_bundle(
        root: &Path,
        bundle_name: &str,
        declared_executable: Option<&str>,
        executables: &[&str],
    ) -> PathBuf {
        let bundle = root.join(bundle_name);
        let executable_directory = bundle.join("Contents").join("MacOS");
        fs::create_dir_all(&executable_directory)
            .expect("the bundle's executable directory should be created");
        for executable in executables {
            fs::write(executable_directory.join(executable), b"mach-o")
                .expect("a bundle executable should be written");
        }
        if let Some(declared) = declared_executable {
            fs::write(
                bundle.join("Contents").join("Info.plist"),
                format!(
                    r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>{declared}</string>
    <key>CFBundleIdentifier</key>
    <string>com.sourdaw.test.{declared}</string>
    <key>CFBundlePackageType</key>
    <string>BNDL</string>
</dict>
</plist>
"#
                ),
            )
            .expect("the bundle's Info.plist should be written");
        }
        bundle
    }

    /// The fingerprint has to follow the file the loader opens, and on macOS
    /// that file is whichever one the plist names. A vendor is free to ship
    /// `Contents/MacOS/Vendor` beside a stem-named stub, and fingerprinting the
    /// stub reads an update to the real module as no change at all — so the
    /// plugin is never rescanned and the stale row is reused forever.
    ///
    /// Mutation this catches: resolving the stem-named path first, which is
    /// what this did before the plist was read.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_macos_bundle_resolves_the_executable_its_plist_names() {
        let test_root = TestRegistryRoot::create("registry-macos-plist-executable");
        let bundle = write_vst3_bundle(
            &test_root.root.join("plugins"),
            "Reverb.vst3",
            Some("Renamed"),
            &["Renamed", "Reverb"],
        );

        assert_eq!(
            vst3_bundle_binary_location(&bundle),
            Some(bundle.join("Contents").join("MacOS").join("Renamed")),
            "the executable the bundle declares wins over the conventional name, \
             even when the conventional name is there"
        );
    }

    /// A bundle with no `Info.plist` still resolves. CoreFoundation falls back
    /// to the bundle's own name here exactly as the convention does, so this
    /// pins the answer rather than the route to it: a resolver that stopped
    /// answering for a plist-less bundle would leave it unfingerprintable, and
    /// its rows would never be reused again.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_macos_bundle_with_no_plist_resolves_the_stem_named_executable() {
        let test_root = TestRegistryRoot::create("registry-macos-no-plist");
        let bundle = write_vst3_bundle(
            &test_root.root.join("plugins"),
            "Reverb.vst3",
            None,
            &["Reverb"],
        );

        assert_eq!(
            vst3_bundle_binary_location(&bundle),
            Some(bundle.join("Contents").join("MacOS").join("Reverb")),
            "a bundle with no declared executable still resolves by convention"
        );
    }

    /// Neither the plist nor the convention answers here: there is no plist to
    /// read, and the file in `Contents/MacOS` is not named after the bundle.
    /// The directory itself is the last answer, and it is the one CoreFoundation
    /// would have opened — dropping it fingerprints the bundle directory
    /// instead, which does not move when the module inside it is rewritten, so
    /// an updated plugin reads as unchanged forever.
    ///
    /// Mutation this catches: resolving through the declared and conventional
    /// paths alone.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_macos_bundle_naming_neither_executable_resolves_the_file_that_is_there() {
        let test_root = TestRegistryRoot::create("registry-macos-unconventional");
        let bundle = write_vst3_bundle(
            &test_root.root.join("plugins"),
            "Reverb.vst3",
            None,
            &["Actual"],
        );

        assert_eq!(
            vst3_bundle_binary_location(&bundle),
            Some(bundle.join("Contents").join("MacOS").join("Actual")),
            "the only regular file in Contents/MacOS is the only module there is"
        );
    }

    /// One rescan per key per process. Without the record, every activation
    /// that misses spawns its own scan-worker child — and the frontend
    /// re-activates a project's devices on every transport start.
    #[test]
    fn a_key_already_refused_this_process_is_not_rescanned_again() {
        let store = PluginRegistryStore::in_memory_only();

        let RescanClaim::Granted(attempt) = store.claim_rescan("aaaa1111") else {
            panic!("the first caller must be granted the attempt");
        };
        attempt.refuse("Plugin 'Vendor Reverb' is gone".to_string());

        let RescanClaim::Refused(reason) = store.claim_rescan("aaaa1111") else {
            panic!("a key refused this process must answer from the record");
        };
        assert_eq!(reason, "Plugin 'Vendor Reverb' is gone");
    }

    /// A completed scan is a fresh look at the same disk: a plugin that was
    /// missing before it ran must not keep answering from the older verdict.
    #[test]
    fn a_completed_scan_clears_a_recorded_refusal() {
        let store = PluginRegistryStore::in_memory_only();
        let RescanClaim::Granted(attempt) = store.claim_rescan("aaaa1111") else {
            panic!("the first caller must be granted the attempt");
        };
        attempt.refuse("Plugin 'Vendor Reverb' is gone".to_string());

        store.apply_completed_scan_removals(removing_nothing());

        assert!(
            matches!(store.claim_rescan("aaaa1111"), RescanClaim::Granted(_)),
            "a scan that has run since the refusal must let the key be resolved again"
        );
    }

    /// A rescan that unwound without settling — a panicking worker, an early
    /// return — must not leave a marker nothing can clear, because that key
    /// would then refuse for the rest of the process.
    #[test]
    fn an_attempt_dropped_without_an_outcome_leaves_the_key_claimable() {
        let store = PluginRegistryStore::in_memory_only();
        {
            let RescanClaim::Granted(attempt) = store.claim_rescan("aaaa1111") else {
                panic!("the first caller must be granted the attempt");
            };
            assert!(matches!(
                store.claim_rescan("aaaa1111"),
                RescanClaim::InProgress
            ));
            drop(attempt);
        }

        assert!(matches!(
            store.claim_rescan("aaaa1111"),
            RescanClaim::Granted(_)
        ));
    }

    /// AC-001: a quarantine recorded and persisted in one process must survive
    /// into the next one, the same way a scanned entry does.
    #[test]
    fn a_persisted_quarantine_survives_reload() {
        let test_root = TestRegistryRoot::create("registry-quarantine-reload");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let store = test_root.store();
        store.quarantine_failure(
            &plugin_path,
            "Plugin scan helper exited unsuccessfully for Hostile.clap".to_string(),
            1_700_000_000_000,
        );
        store.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        let quarantined = next_launch
            .is_quarantined(&plugin_path)
            .expect("the quarantine record must survive a reload");
        assert_eq!(quarantined.path, plugin_path.display().to_string());
        assert_eq!(
            quarantined.reason,
            "Plugin scan helper exited unsuccessfully for Hostile.clap"
        );
        assert_eq!(quarantined.quarantined_at_ms, 1_700_000_000_000);
    }

    /// A clean scan of a healthy set must not carry a stray quarantine record
    /// through `persist`'s union: clearing it in memory and persisting must
    /// remove it from the file, not just from this process's view.
    #[test]
    fn clearing_a_quarantine_and_persisting_removes_it_from_disk() {
        let test_root = TestRegistryRoot::create("registry-quarantine-clear");
        let plugin_path = test_root.write_plugin_file("Recovered.clap", b"clap-bytes");
        let store = test_root.store();
        store.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
        store.persist(&[]);

        store.clear_quarantine(&plugin_path);
        store.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.is_quarantined(&plugin_path).is_none(),
            "a cleared quarantine must not survive its own persist"
        );
    }

    /// The scan runs in a separate process with its own store while the main
    /// process persists on its own paths (a targeted rescan, another scan) —
    /// two writers over the same file is the normal topology, not an edge
    /// case. A store that never itself decided about a key must not erase a
    /// sibling's quarantine of that key merely by persisting something else.
    #[test]
    fn a_sibling_processs_quarantine_survives_a_persist_that_never_touched_it() {
        let test_root = TestRegistryRoot::create("registry-quarantine-cross-process");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");

        // Store A: the main process, hydrated before the scan process ever
        // quarantines anything.
        let store_a = test_root.store();
        store_a.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        // Store B: the separate scan process, with its own in-memory state,
        // quarantines the binary and persists.
        let store_b = test_root.store();
        store_b.quarantine_failure(
            &plugin_path,
            "Plugin scan helper exited unsuccessfully for Hostile.clap".to_string(),
            1_700_000_000_000,
        );
        store_b.persist(&[]);

        // Store A persists next, having never touched the quarantine column
        // at all. A straight replace with A's stale in-memory copy (empty)
        // would erase B's row here.
        store_a.persist(&[]);

        // Store C: a fresh launch, must still see the row B wrote.
        let store_c = test_root.store();
        store_c.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let quarantined = store_c
            .is_quarantined(&plugin_path)
            .expect("a persist from a store that never touched the key must not erase it");
        assert_eq!(quarantined.path, plugin_path.display().to_string());
    }

    /// A sibling's quarantine record must not depend on this build's ability to
    /// read the sibling's rows. The two columns fail independently — a row
    /// shape from a newer build, or one file corruption — and reading the whole
    /// document to reach one column ties them together: the parse fails, the
    /// column reads as empty, and the persist writes that emptiness back,
    /// un-quarantining a binary whose scan helper crashed.
    ///
    /// Mutation this catches: reaching the quarantine column through
    /// `read_registry_document` again.
    #[test]
    fn a_persist_keeps_a_siblings_quarantine_when_the_entries_column_is_unreadable() {
        let test_root = TestRegistryRoot::create("registry-quarantine-unreadable-entries");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let quarantined_key = plugin_path.display().to_string();

        // A row of the wrong shape: `bundle_position` is a number in every
        // document this build writes, so the whole document fails to
        // deserialize while staying valid JSON.
        let unreadable = format!(
            r#"{{"schema_version":{SCAN_REGISTRY_SCHEMA_VERSION},
                "entries":{{"aaaa1111":{{"bundle_position":"first"}}}},
                "quarantine":{{{key}:{{"path":{key},
                    "reason":"Plugin scan helper exited unsuccessfully for Hostile.clap",
                    "quarantined_at_ms":1700000000000}}}}}}"#,
            key = serde_json::to_string(&quarantined_key)
                .expect("a path should serialize as a JSON string"),
        );
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        fs::write(&location, unreadable).expect("the fixture document should be written");
        assert!(
            read_registry_document(&location).is_none(),
            "the fixture must be a document this build cannot read whole, or it \
             proves nothing about reading one column out of one it cannot"
        );

        // A store that has decided nothing about the quarantine column, doing
        // the one thing that rewrites the file.
        test_root.store().persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let quarantined = next_launch
            .is_quarantined(&plugin_path)
            .expect("a quarantine beside an unreadable entries column must survive the persist");
        assert_eq!(quarantined.path, quarantined_key);
    }

    /// A document from another schema must not donate its quarantine rows
    /// into this build's file, even though those rows deserialize cleanly on
    /// their own shape. `read_registry_file` reads only the keyed columns, so
    /// without its own schema gate a mismatched `schema_version` on the whole
    /// document would still leave a readable `quarantine` map — and a persist
    /// from a store that never touched the key would copy that map, verbatim,
    /// into the schema-[`SCAN_REGISTRY_SCHEMA_VERSION`] document it writes,
    /// resurrecting a row [`read_registry_document`]'s whole-document check
    /// would otherwise have discarded.
    ///
    /// Mutation this catches: dropping the `schema_version == SCAN_REGISTRY_SCHEMA_VERSION`
    /// filter in `read_registry_file`.
    #[test]
    fn a_persist_reads_no_quarantine_out_of_a_document_from_another_schema() {
        let test_root = TestRegistryRoot::create("registry-quarantine-other-schema");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");

        // A valid, current-schema document carrying one quarantine row.
        let writer = test_root.store();
        writer.quarantine_failure(
            &plugin_path,
            "Plugin scan helper exited unsuccessfully for Hostile.clap".to_string(),
            1_700_000_000_000,
        );
        writer.persist(&[]);

        // Rewritten to another schema, the way
        // `a_registry_file_from_another_schema_reads_as_an_absent_one` does.
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let mut document: PersistedScanRegistry =
            serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
                .expect("registry should parse");
        assert!(
            !document.quarantine.is_empty(),
            "the fixture must carry a quarantine row, or it proves nothing about reading one \
             out of a document from another schema"
        );
        document.schema_version = SCAN_REGISTRY_SCHEMA_VERSION + 1;
        fs::write(
            &location,
            serde_json::to_vec(&document).expect("registry should serialize"),
        )
        .expect("registry should be rewritten");

        // A store that has decided nothing about the quarantine column,
        // persisting nothing of its own — the one path that would resurrect
        // the other schema's row into a current-schema document if the
        // column's own gate were missing.
        test_root.store().persist(&[]);

        let rewritten: PersistedScanRegistry =
            serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
                .expect("registry should parse");
        assert_eq!(
            rewritten.schema_version, SCAN_REGISTRY_SCHEMA_VERSION,
            "the persist must have rewritten the file at this build's schema"
        );
        assert!(
            rewritten.quarantine.is_empty(),
            "the persist must have rewritten the file with an empty quarantine column"
        );

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.is_quarantined(&plugin_path).is_none(),
            "a quarantine row from a document of another schema must not survive into this \
             build's registry"
        );
    }

    /// The inverse of the cross-process survival guarantee: a writer's own
    /// clear of a key must still win even when another store's intervening,
    /// untouched persist re-reads and re-writes the very file the clear will
    /// later overlay.
    #[test]
    fn a_clear_by_the_writer_that_owns_it_stays_cleared_across_an_intervening_persist() {
        let test_root = TestRegistryRoot::create("registry-quarantine-cross-process-clear");
        let plugin_path = test_root.write_plugin_file("Recovered.clap", b"clap-bytes");

        // Store A quarantines and persists first, so there is a row on disk.
        let store_a = test_root.store();
        store_a.quarantine_failure(&plugin_path, "Plugin scan helper timed out".to_string(), 1);
        store_a.persist(&[]);

        // Store B hydrates, sees the row, and decides to clear it — but has
        // not persisted that decision yet.
        let store_b = test_root.store();
        store_b.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        store_b.clear_quarantine(&plugin_path);

        // Store A persists again in between, having never touched the key
        // itself: this must be a no-op for the quarantine column, leaving the
        // row exactly as B is about to find it.
        store_a.persist(&[]);

        // Store B's persist must still remove the row, not resurrect it from
        // A's untouched re-write.
        store_b.persist(&[]);

        let store_c = test_root.store();
        store_c.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            store_c.is_quarantined(&plugin_path).is_none(),
            "the owning writer's clear must survive an intervening untouched persist"
        );
    }

    /// `apply_quarantine_removals` only drops a row when the caller's
    /// predicate says so — the caller decides what "gone" means, and this
    /// store does not substitute its own opinion.
    #[test]
    fn apply_quarantine_removals_keeps_rows_the_predicate_keeps() {
        let store = PluginRegistryStore::in_memory_only();
        let quarantined_path = Path::new("/plugins/Broken.clap");
        store.quarantine_failure(
            quarantined_path,
            "Plugin scan helper timed out".to_string(),
            1,
        );

        store.apply_quarantine_removals(|_| true);
        assert!(
            store.is_quarantined(quarantined_path).is_some(),
            "a predicate that keeps every row must not lose one"
        );

        store.apply_quarantine_removals(|_| false);
        assert!(
            store.is_quarantined(quarantined_path).is_none(),
            "a predicate that keeps nothing must clear the row"
        );
    }

    /// The largest parameter contract the scanner will emit, at its own caps:
    /// 256 descriptors (`MAX_SCANNED_PARAMETER_DESCRIPTORS`) whose names and
    /// modules are each 128 bytes (`MAX_SCANNED_PARAMETER_NAME_BYTES`). Both
    /// are private to the scanner, so they are spelled out here; the assertion
    /// they feed is an upper bound, and over-stating them only makes it safer.
    fn maximal_scanned_plugin(path: &Path) -> ScannedPlugin {
        let filler = "p".repeat(128);
        let mut plugin = scanned_plugin(path, "aaaa1111");
        plugin.num_parameters = 256;
        plugin.parameters = Some(
            (0..256)
                .map(|id| ScannedParameterDescriptor {
                    id,
                    name: filler.clone(),
                    module: Some(filler.clone()),
                    min_value: f64::MIN,
                    max_value: f64::MAX,
                    default_value: 0.0,
                    is_automatable: true,
                    is_modulatable: true,
                    is_stepped: true,
                    is_enum: true,
                })
                .collect(),
        );
        plugin.capability_metadata_reason = Some(filler);
        plugin
    }

    /// The row now carries the scan's whole answer rather than the few columns
    /// activation reads, so the byte bound is no longer a round number with
    /// slack in it — it is a number the row size decides. A bound the largest
    /// legal registry exceeds is not a limit but a permanent refusal: every
    /// launch reads the file, rejects it, and the user's only recovery is
    /// deleting it by hand.
    ///
    /// Mutation this catches: shrinking `MAX_REGISTRY_FILE_BYTES`, or growing
    /// the persisted row without revisiting the bound.
    #[test]
    fn the_byte_bound_admits_a_registry_full_of_maximal_rows() {
        let entry = PersistedPluginEntry {
            plugin: maximal_scanned_plugin(Path::new("/plugins/Reverb.clap")),
            bundle_position: 0,
            file_size_bytes: u64::MAX,
            file_modified_ms: u64::MAX,
            file_identity: Some(FileIdentity {
                device: u64::MAX,
                file: u64::MAX,
            }),
            written_generation: 0,
        };
        let row_bytes = serde_json::to_vec(&entry)
            .expect("a persisted row should serialize")
            .len() as u64;

        let largest_document = MAX_REGISTRY_ENTRIES as u64 * row_bytes;
        assert!(
            largest_document <= MAX_REGISTRY_FILE_BYTES,
            "the byte bound must admit the largest registry a scan can write: \
             {MAX_REGISTRY_ENTRIES} rows of {row_bytes} bytes is {largest_document}, \
             over a bound of {MAX_REGISTRY_FILE_BYTES}"
        );
    }

    #[test]
    fn a_store_with_no_file_neither_reads_nor_writes() {
        let test_root = TestRegistryRoot::create("registry-in-memory");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");

        let store = PluginRegistryStore::in_memory_only();
        store.persist(&one_row(&plugin_path, "aaaa1111"));
        let registry = Mutex::new(HashMap::new());
        store.hydrate_into(&registry, &test_root.scan_policy());

        assert!(registry.lock().expect("registry lock").is_empty());
        assert!(store.last_known_entry("aaaa1111").is_none());
    }

    /// A moment well clear of the epoch, so a window measured back from it
    /// never underflows.
    const SCAN_CONSUMPTION_NOW_MS: u64 = 1_800_000_000_000;

    /// #6943: the run consumption one launch records is the one the next
    /// launch attributes against. Mutation this catches: dropping the
    /// column from the persisted document or from hydration.
    #[test]
    fn a_recorded_scan_consumption_survives_a_persist_and_the_next_hydration() {
        let test_root = TestRegistryRoot::create("registry-scan-consumption-round-trip");
        let plugin_path = test_root.write_plugin_file("Filler.clap", b"clap-bytes");

        let writer = test_root.store();
        writer.record_scan_consumption(&plugin_path, 64 << 30, SCAN_CONSUMPTION_NOW_MS);
        writer.record_scan_consumption(&plugin_path, 1 << 20, SCAN_CONSUMPTION_NOW_MS + 1);
        writer.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        assert_eq!(
            next_launch.recent_scan_consumption(&plugin_path, SCAN_CONSUMPTION_NOW_MS + 2),
            Some(64 << 30),
            "the largest recent consumption, not the latest, is the one kept"
        );
    }

    /// A registry written before the column existed hydrates with no
    /// measurements rather than reading as unreadable. Mutation this catches:
    /// dropping the column's serde default, which discards the whole
    /// document and every last known plugin location with it.
    #[test]
    fn a_registry_without_the_scan_consumption_column_hydrates_with_no_measurements() {
        let test_root = TestRegistryRoot::create("registry-scan-consumption-absent");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let mut document: serde_json::Value =
            serde_json::from_slice(&fs::read(&location).expect("registry should be readable"))
                .expect("registry should parse");
        document
            .as_object_mut()
            .expect("the registry is an object")
            .remove("scan_consumption")
            .expect("the fixture must carry the column it removes");
        fs::write(
            &location,
            serde_json::to_vec(&document).expect("registry should serialize"),
        )
        .expect("registry should be rewritten");

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());

        assert!(next_launch.last_known_entry("aaaa1111").is_some());
        assert_eq!(
            next_launch.recent_scan_consumption(&plugin_path, SCAN_CONSUMPTION_NOW_MS),
            None
        );
    }

    /// A consumption older than the window no longer attributes, and the next
    /// one replaces it however small. One stamped after now is not trusted
    /// either.
    /// Mutation this catches: dropping the window from either the lookup or
    /// the replacement rule.
    #[test]
    fn a_scan_consumption_older_than_the_window_no_longer_attributes() {
        let store = PluginRegistryStore::in_memory_only();
        let plugin_path = Path::new("/plugins/Filler.clap");
        store.record_scan_consumption(plugin_path, 64 << 30, SCAN_CONSUMPTION_NOW_MS);

        let last_recent_ms = SCAN_CONSUMPTION_NOW_MS + SCAN_CONSUMPTION_WINDOW_MS;
        assert_eq!(
            store.recent_scan_consumption(plugin_path, last_recent_ms),
            Some(64 << 30)
        );
        assert_eq!(
            store.recent_scan_consumption(plugin_path, last_recent_ms + 1),
            None
        );
        assert_eq!(
            store.recent_scan_consumption(plugin_path, SCAN_CONSUMPTION_NOW_MS - 1),
            None
        );

        store.record_scan_consumption(plugin_path, 1 << 20, last_recent_ms + 1);
        assert_eq!(
            store.recent_scan_consumption(plugin_path, last_recent_ms + 2),
            Some(1 << 20)
        );
    }

    /// A quarantine this process wrote is the file's once written: the other
    /// process's later clear of it, a retry of quarantined plugins, stands
    /// through every later persist here.
    ///
    /// Mutation this catches: keeping `quarantine_touched` after a successful
    /// write, which overlays the stale quarantine on every later persist.
    #[test]
    fn a_quarantine_written_here_and_cleared_there_is_not_restored_by_a_later_persist() {
        let test_root = TestRegistryRoot::create("registry-quarantine-cleared-elsewhere");
        let hostile_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let other_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        session.quarantine_failure(&hostile_path, "Plugin scan helper timed out".to_string(), 1);
        session.persist(&[]);
        let scan_process = test_root.store();
        scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        scan_process.clear_quarantine(&hostile_path);
        scan_process.persist(&[]);

        session.persist(&one_row(&other_path, "yyyy0002"));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.is_quarantined(&hostile_path).is_none(),
            "a quarantine the other process cleared must stay cleared"
        );
        assert!(next_launch.last_known_entry("yyyy0002").is_some());
    }

    /// The converse: a clear this process wrote does not erase the other
    /// process's later re-quarantine of the same binary.
    ///
    /// Mutation this catches: keeping `quarantine_touched` after a successful
    /// write, which overlays the stale clear on every later persist.
    #[test]
    fn a_quarantine_cleared_here_and_set_again_there_is_not_erased_by_a_later_persist() {
        let test_root = TestRegistryRoot::create("registry-quarantine-set-again-elsewhere");
        let hostile_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let other_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        session.quarantine_failure(&hostile_path, "Plugin scan helper timed out".to_string(), 1);
        session.clear_quarantine(&hostile_path);
        session.persist(&[]);
        let scan_process = test_root.store();
        scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        scan_process.quarantine_failure(
            &hostile_path,
            "Plugin scan helper exited unsuccessfully".to_string(),
            2,
        );
        scan_process.persist(&[]);

        session.persist(&one_row(&other_path, "yyyy0002"));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let quarantined = next_launch
            .is_quarantined(&hostile_path)
            .expect("the other process's re-quarantine must survive a persist here");
        assert_eq!(
            quarantined.reason,
            "Plugin scan helper exited unsuccessfully"
        );
    }

    /// A consumption measurement this process wrote and the other process
    /// later expired stays expired through a later persist here.
    ///
    /// Mutation this catches: keeping `scan_consumption_touched` after a
    /// successful write.
    #[test]
    fn a_scan_consumption_written_here_and_expired_there_is_not_restored_by_a_later_persist() {
        let test_root = TestRegistryRoot::create("registry-consumption-expired-elsewhere");
        let measured_path = test_root.write_plugin_file("Heavy.clap", b"clap-bytes");
        let later_path = test_root.write_plugin_file("Light.clap", b"clap-bytes-2");
        let measured_at_ms = 1_700_000_000_000;
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        session.record_scan_consumption(&measured_path, 1 << 20, measured_at_ms);
        session.persist(&[]);
        let scan_process = test_root.store();
        scan_process.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        scan_process.record_scan_consumption(
            &later_path,
            1 << 10,
            measured_at_ms + SCAN_CONSUMPTION_WINDOW_MS + 1,
        );
        scan_process.persist(&[]);

        session.persist(&one_row(&later_path, "yyyy0002"));

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert_eq!(
            next_launch.recent_scan_consumption(&measured_path, measured_at_ms),
            None,
            "a measurement the other process expired must stay expired"
        );
    }

    /// Every persist over one file takes the sidecar lock from its read to its
    /// rename, so a persist that starts while another writer holds the lock
    /// writes nothing until the holder lets go, and then writes.
    ///
    /// Mutation this catches: dropping `lock_registry_file` from `persist`,
    /// which writes while the lock is held.
    #[test]
    fn a_persist_waits_for_the_registry_lock_and_writes_once_it_is_released() {
        let test_root = TestRegistryRoot::create("registry-persist-lock");
        let first_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let second_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        test_root.store().persist(&one_row(&first_path, "xxxx0001"));
        let before = fs::read(&location).expect("the registry was written");

        let held = lock_registry_file(&location).expect("the test takes the registry lock");
        let session = std::sync::Arc::new(test_root.store());
        let (finished, persisted) = std::sync::mpsc::channel();
        let writer = {
            let session = std::sync::Arc::clone(&session);
            let rows = one_row(&second_path, "yyyy0002");
            std::thread::spawn(move || {
                session.persist(&rows);
                let _ = finished.send(());
            })
        };
        // The rows are recorded before the lock is taken and stay unwritten
        // for as long as the lock is held.
        let deadline = Instant::now() + Duration::from_secs(10);
        while !session.has_unwritten_decision("yyyy0002") {
            assert!(
                Instant::now() < deadline,
                "the persist never recorded its rows"
            );
            std::thread::yield_now();
        }
        assert!(
            persisted.recv_timeout(Duration::from_millis(300)).is_err(),
            "a persist must not finish while another writer holds the lock"
        );
        assert_eq!(
            fs::read(&location).expect("the registry is still there"),
            before,
            "nothing is written while the lock is held"
        );

        drop(held);
        persisted
            .recv_timeout(Duration::from_secs(10))
            .expect("the persist finishes once the lock is released");
        writer.join().expect("the writer thread finishes");

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(next_launch.last_known_entry("xxxx0001").is_some());
        assert!(next_launch.last_known_entry("yyyy0002").is_some());
    }

    /// A registry file that is there and cannot be read says nothing about
    /// the other process's rows, so a persist writes nothing over it and keeps
    /// its own decisions for the next persist, which merges them over the
    /// file's rows once it reads again.
    ///
    /// Mutation this catches: treating an unreadable file as an absent or
    /// malformed one, which renames this process's view alone over it.
    #[cfg(unix)]
    #[test]
    fn a_persist_over_an_unreadable_registry_writes_nothing_and_keeps_its_rows_pending() {
        use std::os::unix::fs::PermissionsExt;

        let test_root = TestRegistryRoot::create("registry-persist-unreadable");
        let first_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let second_path = test_root.write_plugin_file("Delay.clap", b"clap-bytes-2");
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        // Written by the other process after this one hydrated, so this
        // process's own view has no row for it.
        test_root.store().persist(&one_row(&first_path, "xxxx0001"));
        let before = fs::read(&location).expect("the registry was written");

        fs::set_permissions(&location, fs::Permissions::from_mode(0o000))
            .expect("the registry is made unreadable");
        assert!(
            File::open(&location).is_err(),
            "the registry must be unreadable for this test to observe anything"
        );
        session.persist(&one_row(&second_path, "yyyy0002"));
        fs::set_permissions(&location, fs::Permissions::from_mode(0o644))
            .expect("the registry is made readable again");

        assert_eq!(
            fs::read(&location).expect("the registry is still there"),
            before,
            "nothing is written over a registry that could not be read"
        );
        assert!(session.has_unwritten_decision("yyyy0002"));

        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("xxxx0001").is_some(),
            "the other process's row survives"
        );
        assert!(
            next_launch.last_known_entry("yyyy0002").is_some(),
            "the decision kept pending is written by the next persist"
        );
    }

    #[cfg(unix)]
    #[test]
    fn quarantine_in_force_refuses_when_registry_file_is_unreadable() {
        use std::os::unix::fs::PermissionsExt;

        let test_root = TestRegistryRoot::create("registry-quarantine-in-force-unreadable");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let scan_process = test_root.store();
        scan_process.quarantine_failure(
            &plugin_path,
            "Plugin scan helper timed out".to_string(),
            1,
        );
        scan_process.persist(&[]);

        let location = test_root.root.join(REGISTRY_FILE_NAME);
        fs::set_permissions(&location, fs::Permissions::from_mode(0o000))
            .expect("the registry should become unreadable");
        assert!(
            File::open(&location).is_err(),
            "the registry must be unreadable for this test to observe anything"
        );
        let refusal = session.quarantine_in_force(&plugin_path);
        fs::set_permissions(&location, fs::Permissions::from_mode(0o644))
            .expect("the registry should become readable again");

        let refusal = refusal.expect("an existing unreadable registry file must refuse the load");
        assert!(
            refusal.reason.contains("Cannot verify plugin quarantine"),
            "refusal should carry a distinct verification failure reason, got: {}",
            refusal.reason
        );
        assert!(
            refusal.reason.contains("cannot read"),
            "expected unreadable reason, got: {}",
            refusal.reason
        );
    }

    #[test]
    fn quarantine_in_force_refuses_when_registry_file_is_malformed_or_missing_column() {
        let test_root = TestRegistryRoot::create("registry-quarantine-in-force-malformed");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));
        let location = test_root.root.join(REGISTRY_FILE_NAME);

        fs::write(&location, b"{not valid json").expect("malformed JSON should write");
        let malformed = session
            .quarantine_in_force(&plugin_path)
            .expect("a malformed registry file must refuse the load");
        assert!(
            malformed.reason.contains("Cannot verify plugin quarantine"),
            "unexpected malformed reason: {}",
            malformed.reason
        );
        assert!(
            malformed.reason.contains("is malformed"),
            "expected malformed reason, got: {}",
            malformed.reason
        );

        fs::write(
            &location,
            format!(r#"{{"schema_version":{SCAN_REGISTRY_SCHEMA_VERSION},"entries":{{}}}}"#),
        )
        .expect("missing-quarantine JSON should write");
        let missing_col = session
            .quarantine_in_force(&plugin_path)
            .expect("a file missing the quarantine column must refuse the load");
        assert!(
            missing_col
                .reason
                .contains("Cannot verify plugin quarantine"),
            "unexpected missing-column reason: {}",
            missing_col.reason
        );
        assert!(
            missing_col
                .reason
                .contains("is missing the quarantine column"),
            "expected missing-column reason, got: {}",
            missing_col.reason
        );

        fs::write(
            &location,
            br#"{"schema_version":999,"entries":{},"quarantine":{}}"#,
        )
        .expect("wrong-schema JSON should write");
        let wrong_schema = session
            .quarantine_in_force(&plugin_path)
            .expect("a file with an unsupported schema version must refuse the load");
        assert!(
            wrong_schema
                .reason
                .contains("Cannot verify plugin quarantine"),
            "unexpected wrong-schema reason: {}",
            wrong_schema.reason
        );
        assert!(
            wrong_schema
                .reason
                .contains("uses unsupported schema version 999"),
            "expected wrong-schema reason, got: {}",
            wrong_schema.reason
        );
    }

    #[test]
    fn quarantine_in_force_refuses_when_registry_file_is_oversized() {
        let test_root = TestRegistryRoot::create("registry-quarantine-in-force-oversized");
        let plugin_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        fs::write(
            &location,
            br#"{"schema_version":6,"entries":{},"quarantine":{}}"#,
        )
        .expect("registry file should write");

        let refusal = session
            .quarantine_in_force_within_byte_bound(&plugin_path, 8)
            .expect("an oversized registry file must refuse the load");
        assert!(
            refusal.reason.contains("Cannot verify plugin quarantine"),
            "unexpected oversized reason: {}",
            refusal.reason
        );
        assert!(
            refusal.reason.contains("exceeds the maximum registry size"),
            "oversized refusal should distinguish PastByteBound from Malformed, got: {}",
            refusal.reason
        );
    }

    #[test]
    fn quarantine_in_force_falls_back_to_memory_when_registry_file_is_missing() {
        let test_root = TestRegistryRoot::create("registry-quarantine-in-force-missing");
        let quarantined_path = test_root.write_plugin_file("Hostile.clap", b"clap-bytes");
        let healthy_path = test_root.write_plugin_file("Healthy.clap", b"clap-bytes-2");
        let store = test_root.store();
        store.quarantine_failure(
            &quarantined_path,
            "Plugin scan helper timed out".to_string(),
            1,
        );
        store.persist(&[]);
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        fs::remove_file(&location).expect("registry file should be removed");

        let in_memory = store
            .quarantine_in_force(&quarantined_path)
            .expect("missing file should fall back to in-memory quarantine");
        assert_eq!(in_memory.reason, "Plugin scan helper timed out");
        assert!(
            store.quarantine_in_force(&healthy_path).is_none(),
            "missing file with no in-memory quarantine should allow load"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_persist_with_pending_removals_does_not_drop_rows_written_later_by_another_process()
    {
        use std::os::unix::fs::PermissionsExt;

        let test_root = TestRegistryRoot::create("registry-failed-persist-keeps-later-sibling");
        let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
        let other_process = test_root.store();
        other_process.persist(&one_row(&gone_path, "aaaa1111"));

        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        fs::remove_file(&gone_path).expect("gone plugin should be removed");
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let before_failed_persist =
            fs::read(&location).expect("registry should exist before failed persist");
        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
            .expect("the registry directory should become read-only");
        session.persist(&[]);
        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
            .expect("the registry directory should become writable again");
        assert_eq!(
            fs::read(&location).expect("registry should still exist"),
            before_failed_persist,
            "the fixture's persist must have failed so pending removals remain unwritten"
        );

        let late_path = test_root.write_plugin_file("Late.clap", b"clap-bytes-late");
        other_process.persist(&one_row(&late_path, "bbbb2222"));

        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_none(),
            "pre-scan gone row must still be removed"
        );
        assert!(
            next_launch.last_known_entry("bbbb2222").is_some(),
            "row written by another process after scan completion must survive failed persist retry"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_persist_does_not_drop_a_key_reinstalled_later_by_another_process() {
        use std::os::unix::fs::PermissionsExt;

        let test_root = TestRegistryRoot::create("registry-failed-persist-reinstalled-key");
        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"v1");
        let other_process = test_root.store();
        other_process.persist(&one_row(&plugin_path, "aaaa1111"));

        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let before_failed_persist =
            fs::read(&location).expect("registry should exist before failed persist");
        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o555))
            .expect("the registry directory should become read-only");
        session.persist(&[]);
        fs::set_permissions(&test_root.root, fs::Permissions::from_mode(0o755))
            .expect("the registry directory should become writable again");
        assert_eq!(
            fs::read(&location).expect("registry should still exist"),
            before_failed_persist,
            "the fixture's persist must have failed so pending removals remain unwritten"
        );

        test_root.write_plugin_file("Reverb.clap", b"v2-reinstalled");
        other_process.persist(&one_row(&plugin_path, "aaaa1111"));

        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let entry = next_launch
            .last_known_entry("aaaa1111")
            .expect("reinstalled row written after scan completion must survive");
        assert_eq!(entry.file_size_bytes, b"v2-reinstalled".len() as u64);
    }

    #[test]
    fn a_row_written_by_another_process_between_apply_removals_and_persist_survives() {
        let test_root = TestRegistryRoot::create("registry-concurrent-write-after-removals");
        let gone_path = test_root.write_plugin_file("Gone.clap", b"clap-bytes");
        let other_process = test_root.store();
        other_process.persist(&one_row(&gone_path, "aaaa1111"));

        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        fs::remove_file(&gone_path).expect("gone plugin should be removed");
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        let late_path = test_root.write_plugin_file("Late.clap", b"clap-bytes-late");
        other_process.persist(&one_row(&late_path, "bbbb2222"));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "bbbb2222",
        );
        assert!(
            session.last_known_entry("bbbb2222").is_some(),
            "row written after scan completion should be adoptable"
        );

        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(next_launch.last_known_entry("aaaa1111").is_none());
        assert!(
            next_launch.last_known_entry("bbbb2222").is_some(),
            "row written between apply_completed_scan_removals and persist must survive"
        );
    }

    #[test]
    fn adopt_entry_written_elsewhere_does_not_reinstate_pre_removal_row_after_concurrent_persist() {
        let test_root = TestRegistryRoot::create("registry-adopt-toctou-removal");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());

        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere_after_disk_read(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
            || {
                session.apply_completed_scan_removals(removing_every_row_under(&test_root));
                session.persist(&[]);
            },
        );

        assert!(
            session.last_known_entry("aaaa1111").is_none(),
            "stale pre-removal row must not be reinstated into stored.entries"
        );
        assert!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .is_none(),
            "stale pre-removal row must not be reinstated into plugin_registry"
        );
    }

    #[test]
    fn adopt_entry_written_elsewhere_does_not_overwrite_newer_row_after_concurrent_persist() {
        let test_root = TestRegistryRoot::create("registry-adopt-toctou-overwrite");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());

        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"v1");
        test_root
            .store()
            .persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere_after_disk_read(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
            || {
                test_root.write_plugin_file("Reverb.clap", b"v2-longer");
                session.persist(&one_row(&plugin_path, "aaaa1111"));
            },
        );

        let entry = session
            .last_known_entry("aaaa1111")
            .expect("the newer persisted row must remain");
        assert_eq!(entry.file_size_bytes, b"v2-longer".len() as u64);
    }

    #[test]
    fn adopt_entry_written_elsewhere_retries_on_snapshot_epoch_change_and_adopts_fresh_row() {
        let test_root = TestRegistryRoot::create("registry-adopt-toctou-retry-fresh");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());

        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"v1");
        let other_process = test_root.store();
        other_process.persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere_after_disk_read(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
            || {
                session.apply_completed_scan_removals(removing_every_row_under(&test_root));
                session.persist(&[]);
                test_root.write_plugin_file("Reverb.clap", b"v2-reinstalled");
                other_process.persist(&one_row(&plugin_path, "aaaa1111"));
            },
        );

        let entry = session.last_known_entry("aaaa1111").expect(
            "retry after snapshot_epoch mismatch must adopt the fresh row written after persist",
        );
        assert_eq!(entry.file_size_bytes, b"v2-reinstalled".len() as u64);
        assert!(
            session_registry
                .lock()
                .expect("registry lock")
                .contains_key("aaaa1111"),
            "fresh row adopted after snapshot_epoch retry must join plugin_registry"
        );
    }

    #[test]
    fn adopt_entry_written_elsewhere_does_not_let_stale_adoption_overwrite_newer_quarantined_adoption(
    ) {
        let test_root = TestRegistryRoot::create("registry-adopt-stale-over-quarantined");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());

        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let other_process = test_root.store();
        other_process.persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere_after_disk_read(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
            || {
                other_process.quarantine_failure(
                    &plugin_path,
                    "Plugin scan helper timed out".to_string(),
                    1,
                );
                other_process.persist(&one_row(&plugin_path, "aaaa1111"));
                session.adopt_entry_written_elsewhere(
                    &session_registry,
                    &test_root.scan_policy(),
                    "aaaa1111",
                );
            },
        );

        assert!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .is_none(),
            "stale unquarantined adoption must not insert a quarantined plugin into plugin_registry"
        );
        assert_eq!(
            session
                .last_known_entry("aaaa1111")
                .expect("last-known entry should remain")
                .written_generation,
            2,
            "stale gen-1 adoption must not overwrite newer gen-2 adoption in stored.entries"
        );
    }

    #[test]
    fn adopt_entry_written_elsewhere_does_not_reinstate_unquarantined_row_after_quarantine_only_adoption(
    ) {
        let test_root = TestRegistryRoot::create("registry-adopt-stale-after-quarantine-only");
        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());

        let plugin_path = test_root.write_plugin_file("Reverb.clap", b"clap-bytes");
        let other_process = test_root.store();
        other_process.persist(&one_row(&plugin_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere_after_disk_read(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
            || {
                other_process.quarantine_failure(
                    &plugin_path,
                    "Plugin scan helper timed out".to_string(),
                    1,
                );
                other_process.persist(&[]);
                session.adopt_entry_written_elsewhere(
                    &session_registry,
                    &test_root.scan_policy(),
                    "aaaa1111",
                );
            },
        );

        assert!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .is_none(),
            "stale unquarantined adoption must not insert a quarantined plugin into plugin_registry after quarantine-only adoption"
        );
    }

    #[test]
    fn adopt_entry_written_elsewhere_replaces_stale_in_memory_row_when_file_has_newer_valid_row() {
        let test_root = TestRegistryRoot::create("registry-adopt-replaces-stale-row");
        let old_path = test_root.write_plugin_file("OldReverb.clap", b"clap-bytes");
        let other_process = test_root.store();
        other_process.persist(&one_row(&old_path, "aaaa1111"));

        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());
        assert_eq!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .expect("hydrated row should be in session_registry")
                .path,
            old_path.display().to_string()
        );

        let new_path = test_root.root.join("plugins").join("NewReverb.clap");
        fs::rename(&old_path, &new_path).expect("bundle should move within scan root");
        other_process.persist(&one_row(&new_path, "aaaa1111"));

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        let expected_path = new_path.display().to_string();
        assert_eq!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .expect("adopted row should remain in session_registry")
                .path,
            expected_path,
            "adoption must replace the stale in-memory path P with the newer valid path Q"
        );
        assert_eq!(
            session
                .last_known_entry("aaaa1111")
                .expect("last-known entry should be updated")
                .plugin
                .path,
            expected_path
        );
    }

    #[test]
    fn adopt_entry_written_elsewhere_does_not_overwrite_in_memory_row_at_equal_generation() {
        let test_root = TestRegistryRoot::create("registry-adopt-equal-gen-no-overwrite");
        let old_path = test_root.write_plugin_file("OldReverb.clap", b"clap-bytes");
        test_root.store().persist(&one_row(&old_path, "aaaa1111"));

        let session = test_root.store();
        let session_registry = Mutex::new(HashMap::new());
        session.hydrate_into(&session_registry, &test_root.scan_policy());

        let fresh_path = test_root.write_plugin_file("FreshRescan.clap", b"clap-bytes-fresh");
        let fresh_entry =
            PluginRegistryEntry::from_scanned(&scanned_plugin(&fresh_path, "aaaa1111"), None);
        session_registry
            .lock()
            .expect("registry lock")
            .insert("aaaa1111".to_string(), fresh_entry);

        session.adopt_entry_written_elsewhere(
            &session_registry,
            &test_root.scan_policy(),
            "aaaa1111",
        );

        assert_eq!(
            session_registry
                .lock()
                .expect("registry lock")
                .get("aaaa1111")
                .expect("fresh in-memory row should remain")
                .path,
            fresh_path.display().to_string(),
            "equal-generation disk read must not clobber a freshly published in-memory row"
        );
    }

    #[test]
    fn adopt_entry_written_elsewhere_allows_six_concurrent_disjoint_adoptions_at_same_generation() {
        use std::sync::Arc;

        struct WaveGateState {
            remaining: usize,
            wave: usize,
            arrived: usize,
        }

        struct WaveGate {
            state: Mutex<WaveGateState>,
            cvar: Condvar,
        }

        impl WaveGate {
            fn new(participants: usize) -> Self {
                Self {
                    state: Mutex::new(WaveGateState {
                        remaining: participants,
                        wave: 0,
                        arrived: 0,
                    }),
                    cvar: Condvar::new(),
                }
            }

            fn wait_for_wave(&self) {
                let mut state = self.state.lock().expect("wave gate lock");
                let my_wave = state.wave;
                state.arrived += 1;
                if state.arrived >= state.remaining {
                    state.wave += 1;
                    state.arrived = 0;
                    self.cvar.notify_all();
                } else {
                    while state.wave == my_wave {
                        state = self.cvar.wait(state).expect("wave gate lock");
                    }
                }
            }

            fn leave(&self) {
                let mut state = self.state.lock().expect("wave gate lock");
                state.remaining = state.remaining.saturating_sub(1);
                if state.remaining > 0 && state.arrived >= state.remaining {
                    state.wave += 1;
                    state.arrived = 0;
                    self.cvar.notify_all();
                }
            }
        }

        struct LeaveWaveOnDrop<'a>(&'a WaveGate);

        impl Drop for LeaveWaveOnDrop<'_> {
            fn drop(&mut self) {
                self.0.leave();
            }
        }

        let test_root = TestRegistryRoot::create("registry-adopt-six-concurrent-disjoint");
        let session = Arc::new(test_root.store());
        let session_registry = Arc::new(Mutex::new(HashMap::new()));
        let scan_policy = Arc::new(test_root.scan_policy());
        session.hydrate_into(&session_registry, &scan_policy);

        let keys = [
            "aaaa0001", "aaaa0002", "aaaa0003", "aaaa0004", "aaaa0005", "aaaa0006",
        ];
        let mut plugins = Vec::with_capacity(keys.len());
        for (index, key) in keys.iter().enumerate() {
            let path = test_root.write_plugin_file(
                &format!("p{}.clap", index + 1),
                format!("clap-bytes-{index}").as_bytes(),
            );
            plugins.push((*key, scanned_plugin(&path, key)));
        }
        test_root.store().persist(&rows_for(plugins));

        let gate = Arc::new(WaveGate::new(keys.len()));
        let handles: Vec<_> = keys
            .iter()
            .map(|&key| {
                let session = Arc::clone(&session);
                let session_registry = Arc::clone(&session_registry);
                let scan_policy = Arc::clone(&scan_policy);
                let gate = Arc::clone(&gate);
                std::thread::spawn(move || {
                    let _leave = LeaveWaveOnDrop(&gate);
                    session.adopt_entry_written_elsewhere_on_every_disk_read(
                        &session_registry,
                        &scan_policy,
                        key,
                        || gate.wait_for_wave(),
                    );
                })
            })
            .collect();

        for handle in handles {
            handle.join().expect("adoption thread should not panic");
        }

        let registry = session_registry.lock().expect("registry lock");
        for key in keys {
            assert!(
                session.last_known_entry(key).is_some(),
                "concurrent disjoint adoption must succeed for {key}"
            );
            assert!(
                registry.contains_key(key),
                "concurrent disjoint adoption must populate plugin_registry for {key}"
            );
        }
    }

    #[test]
    fn apply_completed_scan_removals_falls_back_to_last_known_generation_when_file_corrupt_or_missing(
    ) {
        let test_root = TestRegistryRoot::create("registry-removals-fallback-generation");
        let gone1_path = test_root.write_plugin_file("Gone1.clap", b"clap-bytes-1");
        let gone2_path = test_root.write_plugin_file("Gone2.clap", b"clap-bytes-2");
        let other_process = test_root.store();
        other_process.persist(&one_row(&gone1_path, "aaaa1111"));
        other_process.persist(&one_row(&gone2_path, "bbbb2222"));

        let session = test_root.store();
        session.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        let location = test_root.root.join(REGISTRY_FILE_NAME);
        let saved_bytes = fs::read(&location).expect("registry file should exist");

        fs::write(&location, b"{corrupt").expect("corrupt registry should write");
        session.apply_completed_scan_removals(removing_every_row_under(&test_root));

        fs::write(&location, &saved_bytes).expect("saved registry bytes should restore");
        session.persist(&[]);

        let next_launch = test_root.store();
        next_launch.hydrate_into(&Mutex::new(HashMap::new()), &test_root.scan_policy());
        assert!(
            next_launch.last_known_entry("aaaa1111").is_none(),
            "gen-1 row must be removed when cutoff_generation falls back to last_known_generation"
        );
        assert!(
            next_launch.last_known_entry("bbbb2222").is_none(),
            "gen-2 row must be removed when cutoff_generation falls back to last_known_generation"
        );
    }
}
