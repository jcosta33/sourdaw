use super::support::BitWriter;
use super::*;

use symphonia::core::checksum::{Crc16Ansi, Crc8Ccitt, Md5};
use symphonia::core::codecs::audio::{AudioCodecParameters, AudioDecoder, VerificationCheck};
use symphonia::core::io::Monitor;
use symphonia::core::packet::Packet;
use symphonia::core::units::{Duration, Timestamp};

// Symphonia's FLAC stale-plane defect: a FLAC frame whose
// header declares fewer channels than STREAMINFO decodes Ok while the
// surplus planes keep the previous packet's samples. No released symphonia
// rejects the frame, so these fixtures craft one by hand and pin both the
// defect (at the decoder API, as upstream evidence) and this module's
// end-of-stream MD5 verification against it.

const FLAC_SAMPLE_RATE: u32 = 48_000;
// FLAC's spec floor for STREAMINFO block sizes is 16, and both block-size
// fields encode (size - 1); 16 is the smallest stream symphonia validates.
pub(super) const FLAC_BLOCK_SIZE: u32 = 16;
pub(super) const FLAC_CHANNELS: u32 = 2;
pub(super) const FLAC_BITS_PER_SAMPLE_16: u32 = 16;
pub(super) const FLAC_BITS_PER_SAMPLE_32: u32 = 32;

// One distinct constant per frame per channel: a stale surplus plane is
// recognizable by carrying the *previous* frame's constant. These are for
// the 32-bit decoder-level repro, whose stale plane is exact, and each
// has <= 24 significant bits so the f32 expectation is exact.
pub(super) const FRAME_A_LEFT_32: i32 = 0x3000_0000;
pub(super) const FRAME_A_RIGHT_32: i32 = -0x3000_0000;
pub(super) const FRAME_B_LEFT_32: i32 = 0x5000_0000;
pub(super) const FRAME_B_RIGHT_32: i32 = -0x5000_0000;

// A wrong-but-non-zero MD5: an all-zero STREAMINFO MD5 means "unverified"
// and symphonia skips the check entirely, so detection needs a real digest.
pub(super) const WRONG_MD5: [u8; 16] = [0xAA; 16];

/// The samples whose MD5 an *honest* two-frame stereo stream hashes to:
/// every channel interleaved per frame, little-endian 16-bit, exactly what
/// symphonia's FLAC validator hashes.
pub(super) fn honest_stereo_stream_16bit() -> Vec<i16> {
    let mut samples = Vec::new();
    for _ in 0..FLAC_BLOCK_SIZE {
        samples.push(1_000i16);
        samples.push(-1_000i16);
    }
    for _ in 0..FLAC_BLOCK_SIZE {
        samples.push(2_000i16);
        samples.push(-2_000i16);
    }
    samples
}

/// The 32-bit counterpart of `honest_stereo_stream_16bit`, for the
/// decoder-level repro.
pub(super) fn honest_stereo_stream_32bit() -> Vec<i32> {
    let mut samples = Vec::new();
    for _ in 0..FLAC_BLOCK_SIZE {
        samples.push(FRAME_A_LEFT_32);
        samples.push(FRAME_A_RIGHT_32);
    }
    for _ in 0..FLAC_BLOCK_SIZE {
        samples.push(FRAME_B_LEFT_32);
        samples.push(FRAME_B_RIGHT_32);
    }
    samples
}

/// The f32 lanes symphonia's decoder hands back for 16-bit samples: the
/// decoder shifts them to 32 bits, then scales by 2^-31.
pub(super) fn f32_samples_16bit(samples: &[i16]) -> Vec<f32> {
    samples
        .iter()
        .map(|sample| f32::from(*sample) / 32_768.0)
        .collect()
}

/// Symphonia converts 32-bit-in-i32 samples through f64 scaled by 2^-31;
/// mirroring it keeps the expectation exact.
pub(super) fn f32_samples_32bit(samples: &[i32]) -> Vec<f32> {
    samples
        .iter()
        .map(|s| (f64::from(*s) / 2_147_483_648.0) as f32)
        .collect()
}

/// `pattern` repeated `times` times — what one CONSTANT subframe contributes.
pub(super) fn repeated(pattern: &[f32], times: u32) -> Vec<f32> {
    pattern.repeat(times as usize)
}

/// MD5 over interleaved little-endian samples, as FLAC records in STREAMINFO.
pub(super) fn flac_md5_16bit(samples: &[i16]) -> [u8; 16] {
    let mut bytes = Vec::new();
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    let mut md5 = Md5::default();
    md5.process_buf_bytes(&bytes);
    md5.md5()
}

/// The 32-bit counterpart of `flac_md5_16bit`.
pub(super) fn flac_md5_32bit(samples: &[i32]) -> [u8; 16] {
    let mut bytes = Vec::new();
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    let mut md5 = Md5::default();
    md5.process_buf_bytes(&bytes);
    md5.md5()
}

/// A FLAC STREAMINFO body: two channels at 48 kHz of `bits_per_sample`
/// width, `total_frames` samples in block-size 16 blocks, carrying `md5`
/// (all-zero = unverified).
fn flac_stream_info(total_frames: u32, bits_per_sample: u32, md5: [u8; 16]) -> Vec<u8> {
    let mut writer = BitWriter::default();
    writer.write(u64::from(FLAC_BLOCK_SIZE), 16); // Minimum block size.
    writer.write(u64::from(FLAC_BLOCK_SIZE), 16); // Maximum block size.
    writer.write(0, 24); // Minimum frame size: unknown.
    writer.write(0, 24); // Maximum frame size: unknown.
    writer.write(u64::from(FLAC_SAMPLE_RATE), 20);
    writer.write(u64::from(FLAC_CHANNELS - 1), 3);
    writer.write(u64::from(bits_per_sample - 1), 5); // Bits per sample, minus one.
    writer.write(u64::from(total_frames), 36);
    let mut info = writer.bytes;
    // The sample-rate/channel/bps/total fields pack to exactly 8 bytes, so
    // the MD5 lands on a byte boundary.
    info.extend_from_slice(&md5);
    info
}

/// One FLAC frame with an `Independant(channels)` assignment and one
/// CONSTANT subframe per declared channel, each holding one constant for
/// the whole block.
///
/// The header CRC-8 is verified unconditionally by symphonia and the frame
/// CRC-16 by its demuxer's packet parser, so both are computed with
/// symphonia's own checksum primitives — the fixture must be a
/// self-consistent stream whose only lie is the channel count.
pub(super) fn flac_frame(
    channels: u32,
    frame_number: u32,
    bits_per_sample: u32,
    constants: &[i32],
) -> Vec<u8> {
    assert_eq!(
        usize::try_from(channels).as_ref(),
        Ok(&constants.len()),
        "one CONSTANT subframe per declared channel"
    );

    let mut writer = BitWriter::default();
    writer.write(0b11_1111_1111_1110, 14); // Frame sync.
    writer.write(0, 1); // Reserved.
    writer.write(0, 1); // Fixed block size: the header codes a frame number.
    writer.write(0b0110, 4); // Block size: an 8-bit (size - 1) field follows.
    writer.write(0b0000, 4); // Sample rate: from STREAMINFO.
    writer.write(u64::from(channels - 1), 4); // Channel assignment: N independent channels.
    writer.write(0b0000, 3); // Sample size: from STREAMINFO.
    writer.write(0, 1); // Reserved.
    writer.write(u64::from(frame_number), 8); // UTF-8 coded frame number (< 128).
    writer.write(u64::from(FLAC_BLOCK_SIZE - 1), 8); // Block size, minus one.

    let mut crc8 = Crc8Ccitt::new(0);
    crc8.process_buf_bytes(&writer.bytes);
    writer.write(u64::from(crc8.crc()), 8);

    for constant in constants {
        writer.write(0, 1); // Subframe padding bit.
        writer.write(0b000000, 6); // CONSTANT subframe type.
        writer.write(0, 1); // No wasted bits.
                            // Two's-complement constant: the low `bits_per_sample` bits.
        writer.write(u64::from(*constant as u32), bits_per_sample);
    }

    let mut crc16 = Crc16Ansi::new(0);
    crc16.process_buf_bytes(&writer.bytes);
    let frame_crc16 = crc16.crc();
    writer.write(u64::from(frame_crc16 >> 8), 8);
    writer.write(u64::from(frame_crc16 & 0xFF), 8);

    writer.bytes
}

/// A complete native FLAC file: `fLaC` magic, a final STREAMINFO metadata
/// block, then `frames` verbatim.
pub(super) fn flac_file(
    total_frames: u32,
    bits_per_sample: u32,
    md5: [u8; 16],
    frames: &[Vec<u8>],
) -> Vec<u8> {
    let stream_info = flac_stream_info(total_frames, bits_per_sample, md5);

    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"fLaC");
    bytes.push(0x80); // Last metadata block, of type STREAMINFO.
    bytes.extend_from_slice(&[
        (stream_info.len() >> 16) as u8,
        (stream_info.len() >> 8) as u8,
        stream_info.len() as u8,
    ]);
    bytes.extend_from_slice(&stream_info);
    for frame in frames {
        bytes.extend_from_slice(frame);
    }
    bytes
}

/// A FLAC decoder constructed exactly as `decode_from_stream` constructs
/// it, fed crafted STREAMINFO instead of a demuxer's.
pub(super) fn flac_decoder(
    total_frames: u32,
    bits_per_sample: u32,
    md5: [u8; 16],
    verify: bool,
) -> Box<dyn AudioDecoder> {
    let mut params = AudioCodecParameters::new();
    params.codec = CODEC_ID_FLAC;
    let extra = flac_stream_info(total_frames, bits_per_sample, md5);
    params.extra_data = Some(extra.into_boxed_slice());
    params.verification_check = Some(VerificationCheck::Md5(md5));

    symphonia::default::get_codecs()
        .make_audio_decoder(&params, &AudioDecoderOptions::default().verify(verify))
        .expect("the FLAC decoder must construct from the crafted STREAMINFO")
}

/// Decode one crafted frame, returning the spec's channel count and the
/// interleaved f32 the buffer copies out — the same two observables
/// `decode_from_stream` consumes per packet.
pub(super) fn decode_flac_frame(decoder: &mut dyn AudioDecoder, frame: &[u8]) -> (u32, Vec<f32>) {
    let packet = Packet::new(0, Timestamp::ZERO, Duration::default(), frame.to_vec());
    let decoded = decoder
        .decode(&packet)
        .expect("the crafted frame must decode");
    let channels = decoded.spec().channels().count() as u32;
    let mut interleaved = Vec::new();
    decoded.copy_to_vec_interleaved(&mut interleaved);
    (channels, interleaved)
}
