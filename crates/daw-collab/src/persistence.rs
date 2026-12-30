use std::collections::HashMap;
use std::io::{Cursor, Read, Write};
use std::path::Path;

use crate::schema::DocId;

const SDAW_MAGIC: &[u8; 4] = b"SDAW";

const FORMAT_VERSION: u16 = 1;

/// Each record contains two four-byte length fields, even when both payloads are empty.
const RECORD_FRAMING_BYTES: usize = 8;
const DATA_LENGTH_BYTES: usize = 4;

#[derive(Clone, Copy)]
struct SdawDecodeLimits {
    container_bytes: usize,
    records: usize,
    doc_id_bytes: usize,
    document_bytes: usize,
    total_document_bytes: usize,
}

const SDAW_DECODE_LIMITS: SdawDecodeLimits = SdawDecodeLimits {
    container_bytes: 512 * 1024 * 1024,
    records: 10_000,
    doc_id_bytes: 255,
    document_bytes: 256 * 1024 * 1024,
    total_document_bytes: 512 * 1024 * 1024,
};

/// Why `decode_sdaw` refused a byte buffer.
///
/// `Display` is the message the renderer receives through the collaboration
/// bundle commands, so rewording a variant changes the error the user sees.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SdawDecodeError {
    /// The container is larger than the container byte budget.
    ContainerTooLarge { bytes: u64, budget: usize },
    /// The input ends before the four magic bytes.
    MissingMagic,
    /// The magic bytes are not `SDAW`.
    BadMagic,
    /// The input ends before the format version.
    MissingVersion,
    /// The format version is not the one this build reads.
    UnsupportedVersion { version: u16 },
    /// The input ends before the document count.
    MissingDocumentCount,
    /// The declared document count cannot fit in the remaining bytes.
    DocumentCountExceedsInput {
        count: usize,
        max_records: usize,
        remaining: usize,
    },
    /// The declared document count exceeds the record budget.
    DocumentCountExceedsBudget { count: usize, budget: usize },
    /// The input ends inside a record's DocId length field.
    TruncatedDocIdLength { index: usize },
    /// Too few bytes remain for the framing this record and later ones need.
    TruncatedFraming {
        index: usize,
        remaining: usize,
        required_framing: usize,
    },
    /// A DocId length is larger than the bytes left after reserving framing.
    DocIdLengthExceedsInput {
        index: usize,
        declared: usize,
        available: usize,
        reserved: usize,
    },
    /// A DocId length exceeds the DocId byte budget.
    DocIdLengthExceedsBudget {
        index: usize,
        declared: usize,
        budget: usize,
    },
    /// The input ends inside a record's DocId.
    TruncatedDocId { index: usize },
    /// A record's DocId is not UTF-8.
    InvalidDocIdUtf8 { index: usize },
    /// The input ends inside a record's data length field.
    TruncatedDataLength { index: usize },
    /// Too few bytes remain for the framing of later records.
    TruncatedLaterRecordFraming {
        index: usize,
        remaining: usize,
        required_framing: usize,
    },
    /// A data length is larger than the bytes left after reserving framing.
    DataLengthExceedsInput {
        index: usize,
        declared: usize,
        available: usize,
        reserved: usize,
    },
    /// A data length exceeds the per-document byte budget.
    DataLengthExceedsBudget {
        index: usize,
        declared: usize,
        budget: usize,
    },
    /// Summing the document lengths overflowed `usize`.
    AggregateOverflow,
    /// The summed document lengths exceed the aggregate byte budget.
    AggregateExceedsBudget { total: usize, budget: usize },
    /// The input ends inside a record's data.
    TruncatedData { index: usize },
}

impl std::fmt::Display for SdawDecodeError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ContainerTooLarge { bytes, budget } => write!(
                formatter,
                "Invalid .sdaw container: {bytes} bytes exceeds the {budget} byte container byte budget"
            ),
            Self::MissingMagic => formatter.write_str("File too short: missing magic bytes"),
            Self::BadMagic => formatter.write_str("Invalid .sdaw file: bad magic bytes"),
            Self::MissingVersion => formatter.write_str("File too short: missing version"),
            Self::UnsupportedVersion { version } => write!(
                formatter,
                "Unsupported .sdaw version: {version} (expected {FORMAT_VERSION})"
            ),
            Self::MissingDocumentCount => {
                formatter.write_str("File too short: missing document count")
            }
            Self::DocumentCountExceedsInput {
                count,
                max_records,
                remaining,
            } => write!(
                formatter,
                "Invalid document count: declared {count}, but at most {max_records} records fit in {remaining} remaining bytes"
            ),
            Self::DocumentCountExceedsBudget { count, budget } => write!(
                formatter,
                "Invalid document count: declared {count}, exceeding the {budget} record budget"
            ),
            Self::TruncatedDocIdLength { index } => {
                write!(formatter, "Truncated at document {index} DocId length")
            }
            Self::TruncatedFraming {
                index,
                remaining,
                required_framing,
            } => write!(
                formatter,
                "Truncated at document {index}: {remaining} bytes remain, but {required_framing} framing bytes are required"
            ),
            Self::DocIdLengthExceedsInput {
                index,
                declared,
                available,
                reserved,
            } => write!(
                formatter,
                "Invalid document {index} DocId length: declared {declared} bytes, only {available} available after reserving {reserved} framing bytes"
            ),
            Self::DocIdLengthExceedsBudget {
                index,
                declared,
                budget,
            } => write!(
                formatter,
                "Invalid document {index} DocId length: declared {declared} bytes, exceeding the {budget} byte DocId byte budget"
            ),
            Self::TruncatedDocId { index } => {
                write!(formatter, "Truncated at document {index} DocId")
            }
            Self::InvalidDocIdUtf8 { index } => {
                write!(formatter, "Invalid UTF-8 in document {index} DocId")
            }
            Self::TruncatedDataLength { index } => {
                write!(formatter, "Truncated at document {index} data length")
            }
            Self::TruncatedLaterRecordFraming {
                index,
                remaining,
                required_framing,
            } => write!(
                formatter,
                "Truncated at document {index}: {remaining} bytes remain, but {required_framing} later-record framing bytes are required"
            ),
            Self::DataLengthExceedsInput {
                index,
                declared,
                available,
                reserved,
            } => write!(
                formatter,
                "Invalid document {index} data length: declared {declared} bytes, only {available} available after reserving {reserved} framing bytes"
            ),
            Self::DataLengthExceedsBudget {
                index,
                declared,
                budget,
            } => write!(
                formatter,
                "Invalid document {index} data length: declared {declared} bytes, exceeding the {budget} byte document byte budget"
            ),
            Self::AggregateOverflow => {
                formatter.write_str("Aggregate document byte count overflowed")
            }
            Self::AggregateExceedsBudget { total, budget } => write!(
                formatter,
                "Invalid .sdaw data: {total} aggregate document bytes exceeds the {budget} byte aggregate document byte budget"
            ),
            Self::TruncatedData { index } => {
                write!(formatter, "Truncated at document {index} data")
            }
        }
    }
}

impl std::error::Error for SdawDecodeError {}

/// Why saving or loading an .sdaw file failed.
///
/// `Display` is the message the renderer receives through the collaboration
/// bundle commands, so rewording a variant changes the error the user sees.
#[derive(Debug)]
pub enum SdawFileError {
    /// The destination path has no UTF-8 file name to derive a temp name from.
    PathHasNoFileName,
    /// The sibling temp file could not be created.
    CreateTempFile(std::io::Error),
    /// The encoded bundle could not be written to the temp file.
    Write(std::io::Error),
    /// The temp file could not be synced to disk.
    SyncTempFile(std::io::Error),
    /// The finished temp file could not be renamed onto the destination.
    MoveIntoPlace(std::io::Error),
    /// The file could not be opened.
    Open(std::io::Error),
    /// The file's metadata could not be read.
    Inspect(std::io::Error),
    /// The file's bytes could not be read.
    Read(std::io::Error),
    /// The file grew past the container byte budget while it was read.
    ContainerGrewBeyondBudget { budget: usize },
    /// The file's bytes are not a valid .sdaw container.
    Decode(SdawDecodeError),
}

impl std::fmt::Display for SdawFileError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PathHasNoFileName => {
                formatter.write_str("Atomic write error: path has no file name")
            }
            Self::CreateTempFile(error) => {
                write!(formatter, "Failed to create temporary .sdaw file: {error}")
            }
            Self::Write(error) => write!(formatter, "Failed to write .sdaw file: {error}"),
            Self::SyncTempFile(error) => {
                write!(formatter, "Failed to sync temporary .sdaw file: {error}")
            }
            Self::MoveIntoPlace(error) => write!(
                formatter,
                "Failed to move finished .sdaw file into place: {error}"
            ),
            Self::Open(error) => write!(formatter, "Failed to open .sdaw file: {error}"),
            Self::Inspect(error) => write!(formatter, "Failed to inspect .sdaw file: {error}"),
            Self::Read(error) => write!(formatter, "Failed to read .sdaw file: {error}"),
            Self::ContainerGrewBeyondBudget { budget } => write!(
                formatter,
                "Invalid .sdaw container: file grew beyond the {budget} byte container byte budget while reading"
            ),
            Self::Decode(error) => write!(formatter, "{error}"),
        }
    }
}

impl std::error::Error for SdawFileError {}

impl From<SdawDecodeError> for SdawFileError {
    fn from(error: SdawDecodeError) -> Self {
        Self::Decode(error)
    }
}

fn remaining_bytes(cursor: &Cursor<&[u8]>) -> usize {
    cursor
        .get_ref()
        .len()
        .saturating_sub(cursor.position() as usize)
}

/// Encode a document bundle into the .sdaw binary format.
///
/// Format:
///   4B magic "SDAW"
///   2B format version (little-endian)
///   2B document count (little-endian)
///   Per document:
///     4B DocId string length (little-endian)
///     N  DocId string bytes (UTF-8)
///     4B Automerge binary length (little-endian)
///     N  Automerge save() bytes
pub fn encode_sdaw(bundle: &HashMap<DocId, Vec<u8>>) -> Vec<u8> {
    let mut buf = Vec::new();

    buf.extend_from_slice(SDAW_MAGIC);
    buf.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    buf.extend_from_slice(&(bundle.len() as u16).to_le_bytes());

    for (doc_id, data) in bundle {
        let id_bytes = doc_id.as_bytes();
        buf.extend_from_slice(&(id_bytes.len() as u32).to_le_bytes());
        buf.extend_from_slice(id_bytes);
        buf.extend_from_slice(&(data.len() as u32).to_le_bytes());
        buf.extend_from_slice(data);
    }

    buf
}

/// Decode an .sdaw binary into a document bundle.
pub fn decode_sdaw(bytes: &[u8]) -> Result<HashMap<DocId, Vec<u8>>, SdawDecodeError> {
    decode_sdaw_with_limits(bytes, SDAW_DECODE_LIMITS)
}

fn decode_sdaw_with_limits(
    bytes: &[u8],
    limits: SdawDecodeLimits,
) -> Result<HashMap<DocId, Vec<u8>>, SdawDecodeError> {
    if bytes.len() > limits.container_bytes {
        return Err(SdawDecodeError::ContainerTooLarge {
            bytes: bytes.len() as u64,
            budget: limits.container_bytes,
        });
    }

    let mut cursor = Cursor::new(bytes);

    let mut magic = [0u8; 4];
    cursor
        .read_exact(&mut magic)
        .map_err(|_| SdawDecodeError::MissingMagic)?;
    if &magic != SDAW_MAGIC {
        return Err(SdawDecodeError::BadMagic);
    }

    let mut version_bytes = [0u8; 2];
    cursor
        .read_exact(&mut version_bytes)
        .map_err(|_| SdawDecodeError::MissingVersion)?;
    let version = u16::from_le_bytes(version_bytes);
    if version != FORMAT_VERSION {
        return Err(SdawDecodeError::UnsupportedVersion { version });
    }

    let mut count_bytes = [0u8; 2];
    cursor
        .read_exact(&mut count_bytes)
        .map_err(|_| SdawDecodeError::MissingDocumentCount)?;
    let count = u16::from_le_bytes(count_bytes) as usize;
    let remaining = remaining_bytes(&cursor);
    let max_records = remaining / RECORD_FRAMING_BYTES;
    if count > max_records {
        return Err(SdawDecodeError::DocumentCountExceedsInput {
            count,
            max_records,
            remaining,
        });
    }
    if count > limits.records {
        return Err(SdawDecodeError::DocumentCountExceedsBudget {
            count,
            budget: limits.records,
        });
    }

    let mut bundle = HashMap::with_capacity(count);

    let mut total_document_bytes = 0usize;
    for i in 0..count {
        let later_record_count = count - i - 1;
        let later_record_framing = later_record_count * RECORD_FRAMING_BYTES;

        let mut id_len_bytes = [0u8; 4];
        cursor
            .read_exact(&mut id_len_bytes)
            .map_err(|_| SdawDecodeError::TruncatedDocIdLength { index: i })?;
        let id_len = u32::from_le_bytes(id_len_bytes) as usize;
        let remaining = remaining_bytes(&cursor);
        let required_framing = DATA_LENGTH_BYTES + later_record_framing;
        let available =
            remaining
                .checked_sub(required_framing)
                .ok_or(SdawDecodeError::TruncatedFraming {
                    index: i,
                    remaining,
                    required_framing,
                })?;
        if id_len > available {
            return Err(SdawDecodeError::DocIdLengthExceedsInput {
                index: i,
                declared: id_len,
                available,
                reserved: required_framing,
            });
        }
        if id_len > limits.doc_id_bytes {
            return Err(SdawDecodeError::DocIdLengthExceedsBudget {
                index: i,
                declared: id_len,
                budget: limits.doc_id_bytes,
            });
        }

        let mut id_bytes = vec![0u8; id_len];
        cursor
            .read_exact(&mut id_bytes)
            .map_err(|_| SdawDecodeError::TruncatedDocId { index: i })?;
        let doc_id = String::from_utf8(id_bytes)
            .map_err(|_| SdawDecodeError::InvalidDocIdUtf8 { index: i })?;

        let mut data_len_bytes = [0u8; 4];
        cursor
            .read_exact(&mut data_len_bytes)
            .map_err(|_| SdawDecodeError::TruncatedDataLength { index: i })?;
        let data_len = u32::from_le_bytes(data_len_bytes) as usize;
        let remaining = remaining_bytes(&cursor);
        let available = remaining.checked_sub(later_record_framing).ok_or(
            SdawDecodeError::TruncatedLaterRecordFraming {
                index: i,
                remaining,
                required_framing: later_record_framing,
            },
        )?;
        if data_len > available {
            return Err(SdawDecodeError::DataLengthExceedsInput {
                index: i,
                declared: data_len,
                available,
                reserved: later_record_framing,
            });
        }
        if data_len > limits.document_bytes {
            return Err(SdawDecodeError::DataLengthExceedsBudget {
                index: i,
                declared: data_len,
                budget: limits.document_bytes,
            });
        }
        total_document_bytes = total_document_bytes
            .checked_add(data_len)
            .ok_or(SdawDecodeError::AggregateOverflow)?;
        if total_document_bytes > limits.total_document_bytes {
            return Err(SdawDecodeError::AggregateExceedsBudget {
                total: total_document_bytes,
                budget: limits.total_document_bytes,
            });
        }

        let mut data = vec![0u8; data_len];
        cursor
            .read_exact(&mut data)
            .map_err(|_| SdawDecodeError::TruncatedData { index: i })?;

        bundle.insert(doc_id, data);
    }

    Ok(bundle)
}

/// Save a document bundle to an .sdaw file on disk.
///
/// The replacement is atomic: the bundle is CRDT project history — user data
/// with no reconstructible source — so a truncated or partial file is data
/// loss, not a retryable error.
pub fn save_sdaw_bundle(
    bundle: &HashMap<DocId, Vec<u8>>,
    path: &Path,
) -> Result<(), SdawFileError> {
    let encoded = encode_sdaw(bundle);
    replace_sdaw_file_atomically(path, |file| {
        file.write_all(&encoded).map_err(SdawFileError::Write)
    })
}

/// Replace the .sdaw file at `path` with whatever `write` produces, atomically.
///
/// `sourdaw-native`'s `replace_file_atomically` and
/// `sync_parent_directory_best_effort` implement the same protocol for exported
/// files. This crate duplicates that protocol instead of sharing it:
/// `sourdaw-native` depends on `daw-collab`, so calling those helpers from here
/// would be a dependency cycle, and the shared workspace crate `daw-core` owns
/// core audio domain primitives rather than filesystem work. No compiler or test
/// compares the two copies, so a change to the protocol must be made on both
/// sides.
///
/// Writing straight to `path` truncates it before the replacement bytes are
/// durable, so a disk-full failure or a crash mid-write leaves the only copy of
/// the bundle empty or partial:
///
/// * `write` fills a newly created sibling of `path` — same directory, hence
///   the same filesystem. `create_new` plus a UUID name guarantees the temp
///   file is this writer's alone; a shared name would let a concurrent writer
///   truncate this one's half-written file and publish the interleaving of
///   both.
/// * The temp file is fsynced and closed, and only then renamed onto `path`:
///   the bytes moved over the destination are already durable, and a rename
///   within one filesystem never exposes a partially written file. std's
///   rename replaces an existing destination on every platform this crate
///   builds for (POSIX `rename(2)`; Windows `MOVEFILE_REPLACE_EXISTING`
///   semantics), so no remove-then-rename window is ever opened. Closing
///   before the rename matters on Windows, where renaming from a handle the
///   writer still holds can fail with a sharing violation.
/// * On Unix the parent directory is synced after the rename, best effort, so
///   the rename itself — not just the file's data — survives a crash.
/// * Any failure removes the temp file and leaves `path` exactly as it was.
fn replace_sdaw_file_atomically(
    path: &Path,
    write: impl FnOnce(&mut std::fs::File) -> Result<(), SdawFileError>,
) -> Result<(), SdawFileError> {
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(SdawFileError::PathHasNoFileName)?;
    let temp_path = path.with_file_name(format!("{file_name}.{}.tmp", uuid::Uuid::new_v4()));

    // The temp file is closed (by the end of this closure) before the rename
    // below runs; the scoping exists to guarantee that order on Windows.
    let write_result = (|| {
        let mut temp_file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(SdawFileError::CreateTempFile)?;
        write(&mut temp_file)?;
        temp_file.sync_all().map_err(SdawFileError::SyncTempFile)
    })();

    match write_result {
        Ok(()) => {
            std::fs::rename(&temp_path, path).map_err(|e| {
                let _ = std::fs::remove_file(&temp_path);
                SdawFileError::MoveIntoPlace(e)
            })?;
            sync_sdaw_parent_directory_best_effort(path);
            Ok(())
        }
        Err(error) => {
            let _ = std::fs::remove_file(&temp_path);
            Err(error)
        }
    }
}

/// Sync the directory holding `path` after a successful replace, Unix only.
///
/// The file's bytes are already durable when this runs; syncing the directory
/// makes the rename — the replacement of the old inode's name — durable too.
/// Windows cannot open a directory through std for syncing and NTFS journals
/// the rename, so there is nothing to do there. Best effort, because at this
/// point the replacement is already complete and visible: a failure here only
/// weakens crash-durability back to the level of every unsynced rename, never
/// the file's contents.
#[cfg(unix)]
fn sync_sdaw_parent_directory_best_effort(path: &Path) {
    if let Some(parent) = path.parent() {
        if let Ok(directory) = std::fs::File::open(parent) {
            let _ = directory.sync_all();
        }
    }
}

#[cfg(not(unix))]
fn sync_sdaw_parent_directory_best_effort(_path: &Path) {}

/// Load a document bundle from an .sdaw file on disk.
pub fn load_sdaw_bundle(path: &Path) -> Result<HashMap<DocId, Vec<u8>>, SdawFileError> {
    let file = std::fs::File::open(path).map_err(SdawFileError::Open)?;
    let file_len = file.metadata().map_err(SdawFileError::Inspect)?.len();
    let bytes = read_sdaw_bytes_with_limits(file, file_len, SDAW_DECODE_LIMITS)?;
    Ok(decode_sdaw(&bytes)?)
}

fn read_sdaw_bytes_with_limits<R: Read>(
    reader: R,
    file_len: u64,
    limits: SdawDecodeLimits,
) -> Result<Vec<u8>, SdawFileError> {
    if file_len > limits.container_bytes as u64 {
        return Err(SdawFileError::Decode(SdawDecodeError::ContainerTooLarge {
            bytes: file_len,
            budget: limits.container_bytes,
        }));
    }

    let mut bytes = Vec::with_capacity(file_len as usize);
    reader
        .take((limits.container_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(SdawFileError::Read)?;
    if bytes.len() > limits.container_bytes {
        return Err(SdawFileError::ContainerGrewBeyondBudget {
            budget: limits.container_bytes,
        });
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const TEST_LIMITS: SdawDecodeLimits = SdawDecodeLimits {
        container_bytes: 64,
        records: 1,
        doc_id_bytes: 4,
        document_bytes: 4,
        total_document_bytes: 6,
    };

    fn encoded_bundle(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let bundle = entries
            .iter()
            .map(|(id, data)| ((*id).to_string(), (*data).to_vec()))
            .collect();
        encode_sdaw(&bundle)
    }

    #[test]
    fn decode_rejects_container_over_explicit_budget() {
        let bytes = vec![0; TEST_LIMITS.container_bytes + 1];
        let error = decode_sdaw_with_limits(&bytes, TEST_LIMITS)
            .expect_err("container budget must be checked before parsing");

        assert!(error.to_string().contains("container byte budget"));
    }

    #[test]
    fn file_read_rejects_growth_beyond_the_reported_size_and_container_budget() {
        let bytes = vec![0; TEST_LIMITS.container_bytes + 1];
        let error = read_sdaw_bytes_with_limits(Cursor::new(bytes), 0, TEST_LIMITS)
            .expect_err("a file that grows after metadata inspection must remain bounded");

        assert!(error.to_string().contains("container byte budget"));
    }

    #[test]
    fn decode_rejects_record_count_over_explicit_budget() {
        let bytes = encoded_bundle(&[("one", &[1]), ("two", &[2])]);
        let error = decode_sdaw_with_limits(&bytes, TEST_LIMITS)
            .expect_err("record budget must be checked before preallocation");

        assert!(error.to_string().contains("record budget"));
    }

    #[test]
    fn decode_rejects_doc_id_over_explicit_budget() {
        let bytes = encoded_bundle(&[("large", &[1])]);
        let error = decode_sdaw_with_limits(&bytes, TEST_LIMITS)
            .expect_err("DocId budget must be checked before allocation");

        assert!(error.to_string().contains("DocId byte budget"));
    }

    #[test]
    fn decode_rejects_document_over_explicit_budget() {
        let bytes = encoded_bundle(&[("root", &[1, 2, 3, 4, 5])]);
        let error = decode_sdaw_with_limits(&bytes, TEST_LIMITS)
            .expect_err("document budget must be checked before allocation");

        assert!(error.to_string().contains("document byte budget"));
    }

    #[test]
    fn decode_rejects_aggregate_document_bytes_over_explicit_budget() {
        let limits = SdawDecodeLimits {
            records: 2,
            ..TEST_LIMITS
        };
        let bytes = encoded_bundle(&[("one", &[1, 2, 3, 4]), ("two", &[5, 6, 7, 8])]);
        let error = decode_sdaw_with_limits(&bytes, limits)
            .expect_err("aggregate document budget must be checked before allocation");

        assert!(error.to_string().contains("aggregate document byte budget"));
    }

    #[test]
    fn encode_decode_roundtrip() {
        let mut bundle = HashMap::new();
        bundle.insert("root".to_string(), vec![1, 2, 3, 4]);
        bundle.insert("track_abc".to_string(), vec![5, 6, 7]);

        let encoded = encode_sdaw(&bundle);
        let decoded = decode_sdaw(&encoded).expect("decode should succeed");

        assert_eq!(decoded.len(), 2);
        assert_eq!(decoded["root"], vec![1, 2, 3, 4]);
        assert_eq!(decoded["track_abc"], vec![5, 6, 7]);
    }

    #[test]
    fn decode_rejects_bad_magic() {
        let bad = b"BADx\x01\x00\x00\x00";
        let result = decode_sdaw(bad);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("bad magic"));
    }

    #[test]
    fn decode_rejects_wrong_version() {
        let mut buf = Vec::new();
        buf.extend_from_slice(SDAW_MAGIC);
        buf.extend_from_slice(&99u16.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());

        let result = decode_sdaw(&buf);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("Unsupported"));
    }

    #[test]
    fn decode_handles_empty_bundle() {
        let mut buf = Vec::new();
        buf.extend_from_slice(SDAW_MAGIC);
        buf.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
        buf.extend_from_slice(&0u16.to_le_bytes());

        let decoded = decode_sdaw(&buf).expect("should decode empty bundle");
        assert!(decoded.is_empty());
    }

    #[test]
    fn decode_rejects_document_count_that_cannot_fit_before_preallocating() {
        let mut buf = Vec::new();
        buf.extend_from_slice(SDAW_MAGIC);
        buf.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
        buf.extend_from_slice(&u16::MAX.to_le_bytes());

        let error = decode_sdaw(&buf).expect_err("impossible document count must be rejected");

        assert_eq!(
            error.to_string(),
            "Invalid document count: declared 65535, but at most 0 records fit in 0 remaining bytes"
        );
    }

    #[test]
    fn decode_rejects_doc_id_length_larger_than_remaining_input_before_allocating() {
        let mut buf = Vec::new();
        buf.extend_from_slice(SDAW_MAGIC);
        buf.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&u32::MAX.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());

        let error = decode_sdaw(&buf).expect_err("oversized DocId length must be rejected");

        assert_eq!(
            error.to_string(),
            "Invalid document 0 DocId length: declared 4294967295 bytes, only 0 available after reserving 4 framing bytes"
        );
    }

    #[test]
    fn decode_rejects_data_length_larger_than_remaining_input_before_allocating() {
        let mut buf = Vec::new();
        buf.extend_from_slice(SDAW_MAGIC);
        buf.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.extend_from_slice(b"root");
        buf.extend_from_slice(&u32::MAX.to_le_bytes());

        let error = decode_sdaw(&buf).expect_err("oversized data length must be rejected");

        assert_eq!(
            error.to_string(),
            "Invalid document 0 data length: declared 4294967295 bytes, only 0 available after reserving 0 framing bytes"
        );
    }

    #[test]
    fn decode_reserves_current_data_length_and_later_record_framing_before_doc_id() {
        let mut buf = Vec::new();
        buf.extend_from_slice(SDAW_MAGIC);
        buf.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
        buf.extend_from_slice(&2u16.to_le_bytes());
        buf.extend_from_slice(&5u32.to_le_bytes());
        buf.extend_from_slice(&[0u8; 12]);

        let error = decode_sdaw(&buf).expect_err("DocId must leave all record framing intact");

        assert_eq!(
            error.to_string(),
            "Invalid document 0 DocId length: declared 5 bytes, only 0 available after reserving 12 framing bytes"
        );
    }

    #[test]
    fn decode_reserves_later_record_framing_before_document_data() {
        let mut buf = Vec::new();
        buf.extend_from_slice(SDAW_MAGIC);
        buf.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
        buf.extend_from_slice(&2u16.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        buf.extend_from_slice(&5u32.to_le_bytes());
        buf.extend_from_slice(&[0u8; 8]);

        let error = decode_sdaw(&buf).expect_err("data must leave later record framing intact");

        assert_eq!(
            error.to_string(),
            "Invalid document 0 data length: declared 5 bytes, only 0 available after reserving 8 framing bytes"
        );
    }

    #[test]
    fn file_roundtrip() {
        let dir = std::env::temp_dir().join("daw_collab_test");
        std::fs::create_dir_all(&dir).ok();
        let path = dir.join("test.sdaw");

        let mut bundle = HashMap::new();
        bundle.insert("root".to_string(), vec![10, 20, 30]);

        save_sdaw_bundle(&bundle, &path).expect("save should succeed");
        let loaded = load_sdaw_bundle(&path).expect("load should succeed");

        assert_eq!(loaded["root"], vec![10, 20, 30]);

        std::fs::remove_dir_all(&dir).ok();
    }

    struct TempBundleDir {
        root: PathBuf,
    }

    impl TempBundleDir {
        fn create(test_name: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "daw-collab-atomic-save-{test_name}-{}-{}",
                std::process::id(),
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&root).expect("test bundle directory should be created");
            Self { root }
        }

        fn path(&self, name: &str) -> PathBuf {
            self.root.join(name)
        }
    }

    impl Drop for TempBundleDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn temp_file_residue(directory: &Path) -> Vec<PathBuf> {
        std::fs::read_dir(directory)
            .expect("test bundle directory should be listable")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|extension| extension == "tmp"))
            .collect()
    }

    /// A mid-write failure leaves the destination byte-for-byte untouched and
    /// no temp file behind. This covers the phase after real bytes have reached
    /// the temp file, mirroring an I/O fault partway through a save — a failure
    /// that would otherwise destroy unreconstructible CRDT project history.
    #[test]
    fn a_mid_write_failure_leaves_a_pre_existing_bundle_untouched() {
        let dir = TempBundleDir::create("failure-existing");
        let destination = dir.path("project.sdaw");
        let previous = encoded_bundle(&[("root", &[1, 2, 3, 4])]);
        std::fs::write(&destination, &previous).expect("pre-existing bundle should be written");

        let error = replace_sdaw_file_atomically(&destination, |file| {
            // Real bytes reach the temp file before the injected failure,
            // mirroring an I/O fault partway through a save.
            file.write_all(b"partial bytes")
                .map_err(SdawFileError::Write)?;
            Err(SdawFileError::Write(std::io::Error::other(
                "injected write failure",
            )))
        })
        .unwrap_err();

        assert_eq!(
            error.to_string(),
            "Failed to write .sdaw file: injected write failure"
        );
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            previous,
            "a failed save must leave the destination byte-for-byte intact"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be removed after a failed save"
        );
    }

    /// The same failure against a not-yet-existing destination must create
    /// nothing there: a truncated file would satisfy a later existence check
    /// and masquerade as the bundle.
    #[test]
    fn a_mid_write_failure_creates_nothing_at_a_missing_destination() {
        let dir = TempBundleDir::create("failure-missing");
        let destination = dir.path("project.sdaw");

        let error = replace_sdaw_file_atomically(&destination, |file| {
            file.write_all(b"partial").map_err(SdawFileError::Write)?;
            Err(SdawFileError::Write(std::io::Error::other(
                "injected write failure",
            )))
        })
        .unwrap_err();

        assert_eq!(
            error.to_string(),
            "Failed to write .sdaw file: injected write failure"
        );
        assert!(
            !destination.exists(),
            "a failed save must not leave a file at the destination"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be removed after a failed save"
        );
    }

    #[test]
    fn a_successful_save_replaces_an_existing_bundle_completely_and_leaves_no_temp_file() {
        let dir = TempBundleDir::create("success-existing");
        let destination = dir.path("project.sdaw");
        let previous = HashMap::from([("root".to_string(), vec![10, 20, 30])]);
        save_sdaw_bundle(&previous, &destination).expect("pre-existing bundle should be written");

        let replacement = HashMap::from([
            ("root".to_string(), vec![1, 2, 3, 4]),
            ("track_kick".to_string(), vec![5, 6]),
        ]);
        save_sdaw_bundle(&replacement, &destination).expect("replacement save should succeed");

        let loaded = load_sdaw_bundle(&destination).expect("replaced bundle should decode");
        assert_eq!(
            loaded, replacement,
            "a successful save must replace the bundle in full"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be renamed away on success"
        );
    }

    /// Rename-based replacement is also how a destination that does not exist
    /// yet appears: it either exists complete or not at all, never truncated.
    #[test]
    fn a_successful_save_can_create_a_missing_bundle() {
        let dir = TempBundleDir::create("success-missing");
        let destination = dir.path("project.sdaw");
        let fresh = HashMap::from([("root".to_string(), vec![10, 20, 30])]);

        save_sdaw_bundle(&fresh, &destination).expect("first save should succeed");

        let loaded = load_sdaw_bundle(&destination).expect("created bundle should decode");
        assert_eq!(
            loaded, fresh,
            "a created bundle must hold every document in full"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "the temp file must be renamed away on success"
        );
    }

    /// Through the public save itself, at the phase no closure can reach from
    /// outside: when the directory cannot host the temp sibling, the save must
    /// refuse rather than fall back to writing in place. Opening an existing
    /// file in a read-only directory needs no directory write permission, so an
    /// in-place fallback would still overwrite it. Unix only, because the
    /// read-only directory is arranged with Unix permission bits.
    #[cfg(unix)]
    #[test]
    fn a_save_that_cannot_create_its_temp_file_leaves_the_existing_bundle_untouched() {
        use std::os::unix::fs::PermissionsExt;

        let dir = TempBundleDir::create("readonly-directory");
        let destination = dir.path("project.sdaw");
        let bundle = HashMap::from([("root".to_string(), vec![1, 2, 3, 4])]);
        let previous = encode_sdaw(&bundle);
        std::fs::write(&destination, &previous).expect("pre-existing bundle should be written");
        std::fs::set_permissions(&dir.root, std::fs::Permissions::from_mode(0o555))
            .expect("directory should become read-only");

        let error = save_sdaw_bundle(&bundle, &destination).unwrap_err();

        // Restore before asserting, so the directory cleans up even when an
        // assertion below fails.
        std::fs::set_permissions(&dir.root, std::fs::Permissions::from_mode(0o755))
            .expect("directory should become writable again");
        assert!(
            error.to_string().contains("temporary .sdaw file"),
            "the failure must come from the temp-file phase: {error}"
        );
        assert_eq!(
            std::fs::read(&destination).unwrap(),
            previous,
            "a refused save must leave the destination byte-for-byte intact"
        );
        assert!(
            temp_file_residue(&dir.root).is_empty(),
            "a refused save must leave no temp file behind"
        );
    }

    /// The renderer receives these messages verbatim through the collaboration
    /// bundle commands, so each variant's text is pinned byte for byte.
    #[test]
    fn decode_errors_print_the_messages_the_renderer_receives() {
        let cases = [
            (
                SdawDecodeError::ContainerTooLarge {
                    bytes: 65,
                    budget: 64,
                },
                "Invalid .sdaw container: 65 bytes exceeds the 64 byte container byte budget",
            ),
            (
                SdawDecodeError::MissingMagic,
                "File too short: missing magic bytes",
            ),
            (
                SdawDecodeError::BadMagic,
                "Invalid .sdaw file: bad magic bytes",
            ),
            (
                SdawDecodeError::MissingVersion,
                "File too short: missing version",
            ),
            (
                SdawDecodeError::UnsupportedVersion { version: 99 },
                "Unsupported .sdaw version: 99 (expected 1)",
            ),
            (
                SdawDecodeError::MissingDocumentCount,
                "File too short: missing document count",
            ),
            (
                SdawDecodeError::DocumentCountExceedsInput {
                    count: 3,
                    max_records: 2,
                    remaining: 17,
                },
                "Invalid document count: declared 3, but at most 2 records fit in 17 remaining bytes",
            ),
            (
                SdawDecodeError::DocumentCountExceedsBudget {
                    count: 3,
                    budget: 2,
                },
                "Invalid document count: declared 3, exceeding the 2 record budget",
            ),
            (
                SdawDecodeError::TruncatedDocIdLength { index: 4 },
                "Truncated at document 4 DocId length",
            ),
            (
                SdawDecodeError::TruncatedFraming {
                    index: 4,
                    remaining: 5,
                    required_framing: 12,
                },
                "Truncated at document 4: 5 bytes remain, but 12 framing bytes are required",
            ),
            (
                SdawDecodeError::DocIdLengthExceedsInput {
                    index: 4,
                    declared: 9,
                    available: 6,
                    reserved: 12,
                },
                "Invalid document 4 DocId length: declared 9 bytes, only 6 available after reserving 12 framing bytes",
            ),
            (
                SdawDecodeError::DocIdLengthExceedsBudget {
                    index: 4,
                    declared: 9,
                    budget: 8,
                },
                "Invalid document 4 DocId length: declared 9 bytes, exceeding the 8 byte DocId byte budget",
            ),
            (
                SdawDecodeError::TruncatedDocId { index: 4 },
                "Truncated at document 4 DocId",
            ),
            (
                SdawDecodeError::InvalidDocIdUtf8 { index: 4 },
                "Invalid UTF-8 in document 4 DocId",
            ),
            (
                SdawDecodeError::TruncatedDataLength { index: 4 },
                "Truncated at document 4 data length",
            ),
            (
                SdawDecodeError::TruncatedLaterRecordFraming {
                    index: 4,
                    remaining: 5,
                    required_framing: 8,
                },
                "Truncated at document 4: 5 bytes remain, but 8 later-record framing bytes are required",
            ),
            (
                SdawDecodeError::DataLengthExceedsInput {
                    index: 4,
                    declared: 9,
                    available: 6,
                    reserved: 8,
                },
                "Invalid document 4 data length: declared 9 bytes, only 6 available after reserving 8 framing bytes",
            ),
            (
                SdawDecodeError::DataLengthExceedsBudget {
                    index: 4,
                    declared: 9,
                    budget: 8,
                },
                "Invalid document 4 data length: declared 9 bytes, exceeding the 8 byte document byte budget",
            ),
            (
                SdawDecodeError::AggregateOverflow,
                "Aggregate document byte count overflowed",
            ),
            (
                SdawDecodeError::AggregateExceedsBudget {
                    total: 9,
                    budget: 8,
                },
                "Invalid .sdaw data: 9 aggregate document bytes exceeds the 8 byte aggregate document byte budget",
            ),
            (
                SdawDecodeError::TruncatedData { index: 4 },
                "Truncated at document 4 data",
            ),
        ];

        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
    }

    #[test]
    fn file_errors_print_the_messages_the_renderer_receives() {
        let io = || std::io::Error::other("disk full");
        let cases = [
            (
                SdawFileError::PathHasNoFileName,
                "Atomic write error: path has no file name".to_string(),
            ),
            (
                SdawFileError::CreateTempFile(io()),
                "Failed to create temporary .sdaw file: disk full".to_string(),
            ),
            (
                SdawFileError::Write(io()),
                "Failed to write .sdaw file: disk full".to_string(),
            ),
            (
                SdawFileError::SyncTempFile(io()),
                "Failed to sync temporary .sdaw file: disk full".to_string(),
            ),
            (
                SdawFileError::MoveIntoPlace(io()),
                "Failed to move finished .sdaw file into place: disk full".to_string(),
            ),
            (
                SdawFileError::Open(io()),
                "Failed to open .sdaw file: disk full".to_string(),
            ),
            (
                SdawFileError::Inspect(io()),
                "Failed to inspect .sdaw file: disk full".to_string(),
            ),
            (
                SdawFileError::Read(io()),
                "Failed to read .sdaw file: disk full".to_string(),
            ),
            (
                SdawFileError::ContainerGrewBeyondBudget { budget: 64 },
                "Invalid .sdaw container: file grew beyond the 64 byte container byte budget while reading"
                    .to_string(),
            ),
            (
                SdawFileError::Decode(SdawDecodeError::BadMagic),
                "Invalid .sdaw file: bad magic bytes".to_string(),
            ),
        ];

        for (error, message) in cases {
            assert_eq!(error.to_string(), message);
        }
    }
}

/// Golden-fixture conformance between the two independent `.sdaw` codecs:
/// `encode_sdaw` / `decode_sdaw` here and `encodeSdawFile` / `decodeSdawFile` in
/// TypeScript. Each codec decodes bytes the *other* produced, so neither can
/// drift without the other going red. The canonical bundles and which codec
/// writes each fixture live in the shared fixture manifest.
#[cfg(test)]
mod conformance_tests {
    use super::*;
    use automerge::transaction::{CommitOptions, Transactable};
    use automerge::{ActorId, AutoCommit, ObjType, ReadDoc, ScalarValue, Value};
    use serde::Deserialize;
    use std::path::PathBuf;

    const FIXTURE_MANIFEST: &str = "manifest.json";

    #[derive(Clone, Copy)]
    enum FixtureCodec {
        Rust,
        TypeScript,
    }

    impl FixtureCodec {
        fn from_written_by(written_by: &str) -> Self {
            match written_by {
                "rust" => Self::Rust,
                "typescript" => Self::TypeScript,
                other => panic!("unknown fixture codec {other}"),
            }
        }
    }

    #[derive(Deserialize)]
    struct FixtureManifest {
        bundles: Vec<CanonicalBundle>,
        fixtures: Vec<FixtureEntry>,
    }

    #[derive(Deserialize)]
    struct CanonicalBundle {
        name: String,
        documents: Vec<CanonicalDocument>,
    }

    #[derive(Deserialize)]
    struct CanonicalDocument {
        id: String,
        #[serde(default)]
        bytes: Vec<u8>,
        automerge: Option<CanonicalAutomerge>,
    }

    #[derive(Deserialize)]
    struct CanonicalAutomerge {
        actors: CanonicalAutomergeActors,
        fields: Vec<(String, String)>,
    }

    #[derive(Deserialize)]
    struct CanonicalAutomergeActors {
        rust: String,
        typescript: String,
    }

    impl CanonicalAutomergeActors {
        fn for_codec(&self, codec: FixtureCodec) -> &str {
            match codec {
                FixtureCodec::Rust => &self.rust,
                FixtureCodec::TypeScript => &self.typescript,
            }
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct FixtureEntry {
        name: String,
        bundle: String,
        written_by: String,
    }

    fn fixture_path(name: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../tests/fixtures/sdaw")
            .join(name)
    }

    fn read_fixture(name: &str) -> Vec<u8> {
        let path = fixture_path(name);
        std::fs::read(&path).unwrap_or_else(|e| panic!("missing fixture {}: {e}", path.display()))
    }

    fn fixture_manifest() -> FixtureManifest {
        let path = fixture_path(FIXTURE_MANIFEST);
        let contents = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("missing fixture manifest {}: {e}", path.display()));
        serde_json::from_str(&contents)
            .unwrap_or_else(|e| panic!("invalid fixture manifest {}: {e}", path.display()))
    }

    fn canonical_bundle(name: &str, codec: FixtureCodec) -> HashMap<DocId, Vec<u8>> {
        let manifest = fixture_manifest();
        let bundle = manifest
            .bundles
            .iter()
            .find(|bundle| bundle.name == name)
            .unwrap_or_else(|| panic!("fixture manifest has no bundle {name}"));

        bundle
            .documents
            .iter()
            .map(|document| {
                let bytes = match &document.automerge {
                    Some(automerge) => {
                        automerge_doc(automerge.actors.for_codec(codec), &automerge.fields)
                    }
                    None => document.bytes.clone(),
                };
                (document.id.clone(), bytes)
            })
            .collect()
    }

    fn canonical_empty() -> HashMap<DocId, Vec<u8>> {
        canonical_bundle("empty", FixtureCodec::Rust)
    }

    fn canonical_single() -> HashMap<DocId, Vec<u8>> {
        canonical_bundle("single", FixtureCodec::Rust)
    }

    /// Four documents in the manifest's deliberately non-alphabetical order,
    /// which `encodeSdawFile` inserts on the wire in that order, and whose framed
    /// record sizes are all distinct (16, 20, 22 and 19 bytes). Both properties
    /// matter: the first keeps the two multi-document fixtures genuinely
    /// different, and the second means a total-length comparison cannot be
    /// fooled by a duplicated record standing in for a dropped one.
    fn canonical_multi() -> HashMap<DocId, Vec<u8>> {
        canonical_bundle("multi", FixtureCodec::Rust)
    }

    /// A hand-built bundle whose single DocId is not valid UTF-8 (`0xFF 0xFE`).
    /// Neither `encode_sdaw` nor `encodeSdawFile` can produce this — `DocId` is a
    /// `String` in both codecs — so it stands in for a corrupted or hostile file
    /// that the decoders must reject.
    const CORRUPT_INVALID_UTF8_DOCID: &[u8] = &[
        b'S', b'D', b'A', b'W', // magic
        0x01, 0x00, // version 1
        0x01, 0x00, // one document
        0x02, 0x00, 0x00, 0x00, // DocId length 2
        0xFF, 0xFE, // DocId bytes: invalid UTF-8
        0x04, 0x00, 0x00, 0x00, // data length 4
        0x01, 0x02, 0x03, 0x04, // data
    ];

    /// Split an encoded bundle into its 8-byte header and the raw bytes of each
    /// record, so two encodings can be compared byte-for-byte without depending on
    /// record order. `None` when the bytes are not walkable as records.
    fn split_records(bytes: &[u8]) -> Option<(Vec<u8>, Vec<Vec<u8>>)> {
        let mut records = Vec::new();
        let mut offset = 8;
        while offset < bytes.len() {
            let start = offset;
            for _ in 0..2 {
                let len_bytes = bytes.get(offset..offset + 4)?;
                let len = u32::from_le_bytes(len_bytes.try_into().ok()?) as usize;
                offset += 4 + len;
            }
            records.push(bytes.get(start..offset)?.to_vec());
        }
        Some((bytes.get(..8)?.to_vec(), records))
    }

    /// Serialize a bundle reproducibly, by canonicalising the order of the records
    /// `encode_sdaw` produced.
    ///
    /// `encode_sdaw` iterates a `HashMap`, so its record order is a fresh random
    /// permutation every process and a fixture written straight from it is not
    /// reproducible. This takes the encoder's real output for the *whole* bundle —
    /// including its multi-document path — and only reorders the records, sorting
    /// them by their raw bytes. Every byte in the result was produced by
    /// `encode_sdaw`; nothing is hand-written, and crucially nothing is re-encoded
    /// per record, so a defect that only manifests for multi-document bundles still
    /// reaches the fixture and still reaches `decodeSdawFile`.
    ///
    /// This canonicalises the fixture only. `encode_sdaw` is untouched, and whether
    /// it should sort remains an open decision.
    fn encode_sdaw_sorted(bundle: &HashMap<DocId, Vec<u8>>) -> Vec<u8> {
        let encoded = encode_sdaw(bundle);
        // Canonicalising order is a fixture convenience, not a validity check. If the
        // encoder emits something that cannot be walked as records, write it verbatim
        // rather than refusing — a broken encoder has to reach `decodeSdawFile`, which
        // is the whole point of the fixture.
        let Some((mut out, mut records)) = split_records(&encoded) else {
            return encoded;
        };
        records.sort();
        for record in records {
            out.extend_from_slice(&record);
        }
        out
    }

    /// Build an Automerge document reproducibly.
    ///
    /// The actor id and the commit timestamp are both pinned. Left to their defaults
    /// they are a random actor and `SystemTime::now()`, which makes every regenerated
    /// fixture differ and leaves a reviewer unable to verify a checked-in
    /// artifact by regenerating it.
    #[allow(deprecated)] // Pinned actor bytes keep canonical test fixtures reproducible.
    fn automerge_doc(actor: &str, fields: &[(String, String)]) -> Vec<u8> {
        let mut doc = AutoCommit::new()
            .with_actor(ActorId::try_from(actor).expect("actor id"))
            .expect("select actor");
        for (key, value) in fields {
            doc.put(automerge::ROOT, key.as_str(), value.as_str()).expect("put field");
        }
        doc.commit_with(CommitOptions::default().with_time(0));
        doc.save()
    }

    /// Read a root-level string.
    ///
    /// The JS binding stores map strings as a collaborative `Text` object while this
    /// binding stores them as a `Str` scalar, so a cross-language reader has to accept
    /// both. That asymmetry lives in Automerge's authoring APIs, not in the `.sdaw`
    /// container these tests conform.
    fn read_string(doc: &AutoCommit, key: &str) -> String {
        let (value, id) = doc
            .get(automerge::ROOT, key)
            .expect("read key")
            .unwrap_or_else(|| panic!("document has no key {key}"));
        match value {
            Value::Scalar(scalar) => match scalar.as_ref() {
                ScalarValue::Str(text) => text.to_string(),
                other => panic!("key {key} is not a string: {other:?}"),
            },
            Value::Object(ObjType::Text) => doc.text(&id).expect("read text"),
            other => panic!("key {key} is not a string: {other:?}"),
        }
    }

    #[test]
    fn decodes_the_typescript_written_empty_bundle() {
        let decoded = decode_sdaw(&read_fixture("ts-written-empty.sdaw")).expect("decode");
        assert!(decoded.is_empty());
    }

    #[test]
    fn encodes_an_empty_bundle_to_the_exact_bytes_typescript_wrote() {
        assert_eq!(
            encode_sdaw(&canonical_empty()),
            read_fixture("ts-written-empty.sdaw")
        );
    }

    #[test]
    fn decodes_the_typescript_written_single_document_bundle() {
        let decoded = decode_sdaw(&read_fixture("ts-written-single.sdaw")).expect("decode");
        assert_eq!(decoded.len(), 1);
        assert_eq!(decoded["root"], vec![1, 2, 3, 4]);
    }

    #[test]
    fn encodes_the_single_document_bundle_to_the_exact_bytes_typescript_wrote() {
        assert_eq!(
            encode_sdaw(&canonical_single()),
            read_fixture("ts-written-single.sdaw")
        );
    }

    #[test]
    fn decodes_every_document_of_the_typescript_written_multi_document_bundle() {
        let decoded = decode_sdaw(&read_fixture("ts-written-multi.sdaw")).expect("decode");
        assert_eq!(decoded, canonical_multi());
    }

    #[test]
    fn encodes_the_canonical_multi_document_bundle_to_the_same_records_typescript_wrote() {
        // The multi-document check is deliberately asymmetric, and this is the
        // weaker half: byte-for-byte multi-document equality is asserted only by
        // the `encodeSdawFile` conformance tests. `encode_sdaw` cannot match
        // `encodeSdawFile`'s record order, because it iterates a `HashMap` and so
        // emits records in a per-process random order.
        //
        // What *is* assertable order-independently, and still at the byte level, is
        // the multiset of raw record bytes. Comparing only the total length would be
        // blind: it cannot tell a duplicated record from a dropped one of the same
        // size. Comparing the records themselves can.
        let (our_header, mut ours) = split_records(&encode_sdaw(&canonical_multi()))
            .expect("our own output walks as records");
        let (their_header, mut theirs) = split_records(&read_fixture("ts-written-multi.sdaw"))
            .expect("the fixture walks as records");

        assert_eq!(our_header, their_header);
        ours.sort();
        theirs.sort();
        assert_eq!(ours, theirs);
        assert_eq!(ours.len(), 4, "a dropped or duplicated record");
    }

    #[test]
    fn re_encodes_the_typescript_written_multi_document_bundle_to_an_equivalent_bundle() {
        // Byte equality is not assertable here: `encode_sdaw` iterates a `HashMap` and
        // therefore emits records in a per-process random order, so it cannot reproduce
        // `encodeSdawFile`'s record order. Equivalence of the decoded bundle is what
        // the format actually guarantees.
        let decoded = decode_sdaw(&read_fixture("ts-written-multi.sdaw")).expect("decode");
        let round_tripped = decode_sdaw(&encode_sdaw(&decoded)).expect("re-decode");
        assert_eq!(round_tripped, canonical_multi());
    }

    #[test]
    fn loads_the_automerge_documents_typescript_wrote_and_reads_their_fields() {
        let decoded = decode_sdaw(&read_fixture("ts-written-automerge.sdaw")).expect("decode");
        let root = AutoCommit::load(&decoded["root"]).expect("load root document");
        assert_eq!(read_string(&root, "name"), "conformance");
        assert_eq!(read_string(&root, "kind"), "root");
        let track = AutoCommit::load(&decoded["track_a"]).expect("load track document");
        assert_eq!(read_string(&track, "label"), "alpha");
    }

    #[test]
    fn rejects_a_docid_that_is_not_valid_utf8() {
        let error = decode_sdaw(&read_fixture("corrupt-invalid-utf8-docid.sdaw"))
            .expect_err("a DocId that is not valid UTF-8 must be rejected");
        assert_eq!(error, SdawDecodeError::InvalidDocIdUtf8 { index: 0 });
    }

    #[test]
    fn the_corrupt_fixture_is_the_hand_built_bundle() {
        assert_eq!(
            read_fixture("corrupt-invalid-utf8-docid.sdaw").as_slice(),
            CORRUPT_INVALID_UTF8_DOCID
        );
    }

    #[test]
    fn the_fixture_manifest_pins_every_canonical_bundle_and_its_fixtures() {
        let manifest = fixture_manifest();

        let mut bundles: Vec<&str> = manifest
            .bundles
            .iter()
            .map(|bundle| bundle.name.as_str())
            .collect();
        bundles.sort_unstable();
        assert_eq!(bundles, vec!["automerge", "empty", "multi", "single"]);

        let expected = [
            ("rust-written-empty.sdaw", "empty", "rust"),
            ("rust-written-single.sdaw", "single", "rust"),
            ("rust-written-multi.sdaw", "multi", "rust"),
            ("rust-written-automerge.sdaw", "automerge", "rust"),
            ("ts-written-empty.sdaw", "empty", "typescript"),
            ("ts-written-single.sdaw", "single", "typescript"),
            ("ts-written-multi.sdaw", "multi", "typescript"),
            ("ts-written-automerge.sdaw", "automerge", "typescript"),
        ];

        for (name, bundle, written_by) in expected {
            let matches = manifest
                .fixtures
                .iter()
                .filter(|fixture| {
                    fixture.name == name
                        && fixture.bundle == bundle
                        && fixture.written_by == written_by
                })
                .count();
            assert_eq!(
                matches,
                1,
                "expected exactly one fixture {name} for bundle {bundle} written by {written_by}"
            );
        }
        assert_eq!(manifest.fixtures.len(), expected.len());
    }

    #[test]
    fn rust_authored_fixtures_encode_their_manifest_bundles() {
        for fixture in fixture_manifest().fixtures {
            if fixture.written_by != "rust" {
                continue;
            }
            let encoded = encode_sdaw_sorted(&canonical_bundle(
                &fixture.bundle,
                FixtureCodec::from_written_by(&fixture.written_by),
            ));
            assert_eq!(
                encoded,
                read_fixture(&fixture.name),
                "fixture {} does not match its manifest bundle {}",
                fixture.name,
                fixture.bundle
            );
        }
    }

    /// Regenerates the Rust-authored fixtures, plus the shared corrupt fixture.
    /// Ignored by default; run it after deliberately changing this encoder, then
    /// re-run the `encodeSdawFile`/`decodeSdawFile` conformance suite — that is
    /// what proves the change is still readable by the other codec:
    ///
    ///   cargo test -p daw-collab -- --ignored write_rust_authored_fixtures
    ///
    /// Output is fully reproducible: records go out sorted by their raw bytes via
    /// `encode_sdaw_sorted`, and the Automerge documents pin their actor id and commit
    /// time. Regenerating against an unchanged encoder is a no-op diff, so a reviewer
    /// can verify the checked-in artifacts by re-running this.
    #[test]
    #[ignore = "fixture generator; see the doc comment for the regeneration command"]
    fn write_rust_authored_fixtures() {
        for fixture in fixture_manifest().fixtures {
            if fixture.written_by != "rust" {
                continue;
            }
            std::fs::write(
                fixture_path(&fixture.name),
                encode_sdaw_sorted(&canonical_bundle(
                    &fixture.bundle,
                    FixtureCodec::from_written_by(&fixture.written_by),
                )),
            )
            .expect("write fixture");
        }
        std::fs::write(
            fixture_path("corrupt-invalid-utf8-docid.sdaw"),
            CORRUPT_INVALID_UTF8_DOCID,
        )
        .expect("write corrupt fixture");
    }
}
