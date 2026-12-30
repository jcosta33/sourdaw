use super::*;

/// A complete single-channel 16-bit PCM WAV carrying `samples`.
///
/// Real bytes through the real probe and the real decoder — the container
/// wiring is only exercised by a stream symphonia actually reads.
pub(super) fn pcm_wav(sample_rate: u32, samples: &[i16]) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut bytes = Vec::with_capacity(44 + data_len as usize);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data_len).to_le_bytes());
    bytes.extend_from_slice(b"WAVE");
    bytes.extend_from_slice(b"fmt ");
    bytes.extend_from_slice(&16u32.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&1u16.to_le_bytes());
    bytes.extend_from_slice(&sample_rate.to_le_bytes());
    bytes.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    bytes.extend_from_slice(&2u16.to_le_bytes());
    bytes.extend_from_slice(&16u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data_len.to_le_bytes());
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    bytes
}

pub(super) fn pcm_wav_with_sample_rate(sample_rate: u32) -> Vec<u8> {
    pcm_wav(sample_rate, &[0])
}

/// Big-endian bit writer, for the fixtures whose payloads are bitstreams.
///
/// Values are u64 because FLAC's STREAMINFO carries a 36-bit field, wider
/// than any single primitive integer write.
#[derive(Default)]
pub(super) struct BitWriter {
    pub(super) bytes: Vec<u8>,
    free_bits: u32,
}

impl BitWriter {
    pub(super) fn write(&mut self, value: u64, bits: u32) {
        for index in (0..bits).rev() {
            if self.free_bits == 0 {
                self.bytes.push(0);
                self.free_bits = 8;
            }
            let bit = ((value >> index) & 1) as u8;
            *self.bytes.last_mut().expect("a byte is always open") |=
                bit << (self.free_bits - 1);
            self.free_bits -= 1;
        }
    }
}

pub(super) fn stream<A>(
    sample_rate: u32,
    accumulator: A,
    diagnostics: DecodeDiagnostics,
) -> DecodedStream<A> {
    DecodedStream {
        sample_rate,
        codec: "test".to_string(),
        accumulator,
        diagnostics,
    }
}

pub(super) fn packet(
    channels: u32,
    interleaved: Vec<f32>,
) -> Result<DecodedPacket, SymphoniaError> {
    Ok(DecodedPacket {
        channels,
        interleaved,
    })
}
