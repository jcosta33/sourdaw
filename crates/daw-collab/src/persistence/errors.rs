use super::contract::FORMAT_VERSION;

/// Why `decode_sdaw` refused a byte buffer.
///
/// `Display` is the message the renderer receives through the collaboration
/// bundle commands, so rewording a variant changes what TypeScript sees.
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
/// bundle commands, so rewording a variant changes what TypeScript sees.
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

#[cfg(test)]
mod tests {
    use super::*;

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
