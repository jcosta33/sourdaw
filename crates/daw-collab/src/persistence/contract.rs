pub(super) const SDAW_MAGIC: &[u8; 4] = b"SDAW";

pub(super) const FORMAT_VERSION: u16 = 1;

/// Each record contains two four-byte length fields, even when both payloads are empty.
pub(super) const RECORD_FRAMING_BYTES: usize = 8;
pub(super) const DATA_LENGTH_BYTES: usize = 4;

#[derive(Clone, Copy)]
pub(super) struct SdawDecodeLimits {
    pub(super) container_bytes: usize,
    pub(super) records: usize,
    pub(super) doc_id_bytes: usize,
    pub(super) document_bytes: usize,
    pub(super) total_document_bytes: usize,
}

pub(super) const SDAW_DECODE_LIMITS: SdawDecodeLimits = SdawDecodeLimits {
    container_bytes: 512 * 1024 * 1024,
    records: 10_000,
    doc_id_bytes: 255,
    document_bytes: 256 * 1024 * 1024,
    total_document_bytes: 512 * 1024 * 1024,
};

#[cfg(test)]
pub(super) const TEST_LIMITS: SdawDecodeLimits = SdawDecodeLimits {
    container_bytes: 64,
    records: 1,
    doc_id_bytes: 4,
    document_bytes: 4,
    total_document_bytes: 6,
};
