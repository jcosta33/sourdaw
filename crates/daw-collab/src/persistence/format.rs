use std::collections::HashMap;
use std::io::{Cursor, Read};

use crate::schema::DocId;

use super::contract::{
    SdawDecodeLimits, DATA_LENGTH_BYTES, FORMAT_VERSION, RECORD_FRAMING_BYTES, SDAW_DECODE_LIMITS,
    SDAW_MAGIC,
};
use super::errors::SdawDecodeError;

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

#[cfg(test)]
mod tests {
    use super::super::contract::TEST_LIMITS;
    use super::*;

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
}

/// Golden-fixture conformance between the two independent `.sdaw` codecs: the
/// one here and the TypeScript encoder/decoder. Each language decodes bytes the
/// *other* language produced, so neither side can drift without the other going
/// red.
///
/// The canonical bundles below are mirrored exactly by the TypeScript
/// conformance cases. Change one and you must change both.
#[cfg(test)]
mod conformance;
