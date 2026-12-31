//! Control-side admission and bounded reads for a validated saved stereo generation.
//!
//! Admission copies and hashes each authorized channel into a private unlinked (or
//! delete-on-close) file. One 32 KiB scratch serves both scan and playback; temporary
//! disk is exactly twice the declared channel length. All methods and drops belong
//! on the control side, never the render callback.

use std::fs::File;
use std::io;

use daw_engine::playback_windows::PlaybackWindowReader;

mod admission;
mod source;

const SCRATCH_BYTES: usize = 32_768;

#[derive(Debug)]
pub enum SavedPcmError {
    InvalidMetadata,
    Length,
    Identity,
    Io(io::Error),
}
impl From<io::Error> for SavedPcmError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

/// Two channel handles are supplied by the caller that validated the saved generation.
/// Digests are ordered left then right and contain the raw SHA-256 bytes.
pub struct SavedPcmGeneration {
    pub channels: [File; 2],
    pub hashes: [[u8; 32]; 2],
    pub frames: u64,
    pub source_rate: u32,
    pub revision: u64,
}

pub struct SavedPcmSource {
    channels: [File; 2],
    frames: u64,
    revision: u64,
    scratch: Box<[u8]>,
    reader: PlaybackWindowReader,
    last_reads: [(u64, usize); 2],
}

#[cfg(test)]
mod tests;
