//! Persisted registry document, row, quarantine and scan-consumption types.

use super::*;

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
pub(super) const SCAN_REGISTRY_SCHEMA_VERSION: u32 = 6;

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
pub(super) const MAX_REGISTRY_ENTRIES: usize = MAX_SCAN_CANDIDATES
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
pub(super) const MAX_REGISTRY_FILE_BYTES: u64 = 32 * 1024 * 1024 * 1024;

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
pub(super) struct PersistedScanRegistryRef<'a> {
    pub(super) schema_version: u32,
    pub(super) generation: u64,
    pub(super) entries: &'a BTreeMap<String, PersistedPluginEntry>,
    pub(super) quarantine: &'a BTreeMap<String, PersistedQuarantineEntry>,
    pub(super) scan_consumption: &'a BTreeMap<String, PersistedScanConsumption>,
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
pub(super) struct KeyedColumns {
    pub(super) schema_version: u32,
    #[serde(default)]
    pub(super) generation: u64,
    #[serde(default)]
    pub(super) entries: Option<serde_json::Value>,
    #[serde(default)]
    pub(super) quarantine: Option<BTreeMap<String, PersistedQuarantineEntry>>,
    #[serde(default)]
    pub(super) scan_consumption: BTreeMap<String, PersistedScanConsumption>,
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
    pub(super) fn is_recent(&self, now_ms: u64) -> bool {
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
    pub(super) fn recorded_fingerprint(&self) -> Option<FileFingerprint> {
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
    pub(super) fn instance_inspection_answered(&self) -> bool {
        self.plugin.parameters.is_some() && self.plugin.parameter_metadata_reason.is_none()
    }
}
