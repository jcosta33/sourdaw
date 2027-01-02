//! Bounded registry file reads, locks, atomic writes and write errors.

use super::*;

pub(super) const REGISTRY_TEMPORARY_FILE_STEM: &str = "plugin-registry.json";

/// Distinguishes one process's temporary registry file from another's.
///
/// Two Sourdaw instances writing the registry at the same time is not exotic —
/// they share one app-data directory. A fixed temporary name lets each truncate
/// the other's half-written bytes and then rename the result over the registry,
/// publishing a document that is neither process's. The pid separates
/// instances; this counter separates writes inside one instance, which
/// `resolve_registry_entry` can issue concurrently with a scan's own save.
pub(super) static TEMPORARY_FILE_NONCE: AtomicU64 = AtomicU64::new(0);

/// Counts the bytes taken out of `inner`, so a bounded parse can say afterwards
/// how far it read.
pub(super) struct CountingReader<R> {
    pub(super) inner: R,
    pub(super) bytes: u64,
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
pub(super) enum BoundedRead<T> {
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
pub(super) fn read_within_byte_bound<T: DeserializeOwned>(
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
pub(super) enum RegistryFileContents<T> {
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
pub(super) fn read_registry_file_contents<T: DeserializeOwned>(
    location: &Path,
) -> RegistryFileContents<T> {
    read_registry_file_contents_within_byte_bound(location, MAX_REGISTRY_FILE_BYTES)
}

pub(super) fn read_registry_file_contents_within_byte_bound<T: DeserializeOwned>(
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
pub(super) fn read_bounded_registry_file<T: DeserializeOwned>(location: &Path) -> Option<T> {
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
pub(super) struct QuarantineColumn {
    pub(super) schema_version: u32,
    #[serde(default)]
    pub(super) quarantine: Option<BTreeMap<String, PersistedQuarantineEntry>>,
}

#[derive(Deserialize)]
pub(super) struct DocumentGeneration {
    pub(super) schema_version: u32,
    #[serde(default)]
    pub(super) generation: u64,
}

pub(super) fn read_registry_generation(location: &Path) -> Option<u64> {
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
pub(super) fn read_registry_file(location: &Path) -> Result<RegistryFileRead, std::io::Error> {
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
pub(super) struct RegistryFileRead {
    pub(super) generation: u64,
    pub(super) entries: Option<BTreeMap<String, PersistedPluginEntry>>,
    pub(super) quarantine: BTreeMap<String, PersistedQuarantineEntry>,
    pub(super) scan_consumption: BTreeMap<String, PersistedScanConsumption>,
}

/// The rows of an `entries` column, or nothing when it has more rows than a
/// scan can produce or a row does not parse. Absent rather than truncated, for
/// the reason [`read_registry_document`] gives.
pub(super) fn parse_entries_within_bound(
    location: &Path,
    rows: serde_json::Value,
) -> Option<BTreeMap<String, PersistedPluginEntry>> {
    parse_entries_within_row_bound(location, rows, MAX_REGISTRY_ENTRIES)
}

pub(super) fn parse_entries_within_row_bound(
    location: &Path,
    rows: serde_json::Value,
    max_entries: usize,
) -> Option<BTreeMap<String, PersistedPluginEntry>> {
    if rows
        .as_object()
        .is_some_and(|object| object.len() > max_entries)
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
pub(super) fn remove_rows_of_completed_scans(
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
pub(super) fn overlay_touched_keys<V: Clone>(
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
pub(super) fn read_registry_document(location: &Path) -> Option<PersistedScanRegistry> {
    read_registry_document_within_row_bound(location, MAX_REGISTRY_ENTRIES)
}

pub(super) fn read_registry_document_within_row_bound(
    location: &Path,
    max_entries: usize,
) -> Option<PersistedScanRegistry> {
    let document: PersistedScanRegistry = read_bounded_registry_file(location)?;
    if document.schema_version != SCAN_REGISTRY_SCHEMA_VERSION {
        return None;
    }
    if document.entries.len() > max_entries {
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
pub(super) fn registry_lock_location(location: &Path) -> PathBuf {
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
pub(super) fn lock_registry_file(location: &Path) -> std::io::Result<File> {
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
pub(super) fn write_registry_document(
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
pub(super) enum RegistryWriteError {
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
