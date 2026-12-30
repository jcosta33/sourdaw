use super::support::*;
use super::*;

/// One uncompressed ALAC single-channel element carrying `samples`.
///
/// The uncompressed path writes the samples straight into the bitstream, so
/// no predictor or rice coder is involved.
fn alac_mono_frame(samples: &[i16]) -> Vec<u8> {
    let mut writer = BitWriter::default();
    writer.write(0, 3); // Single channel element.
    writer.write(0, 4); // Element instance tag.
    writer.write(0, 12); // Unused header bits.
    writer.write(0, 1); // Not a partial frame.
    writer.write(0, 2); // No sample shift.
    writer.write(1, 1); // Uncompressed.
    for sample in samples {
        writer.write(u64::from(*sample as u16), 16);
    }
    writer.bytes
}

/// A CAF file whose audio description declares `container_channels` while
/// its ALAC magic cookie declares one.
///
/// CAF takes the channel count from the audio description chunk and hands
/// the magic cookie to the decoder untouched, cross-checking neither — so
/// this is a file a real decoder reads while the container lies about its
/// shape. Nothing else in symphonia's supported set lets the two disagree:
/// FLAC's parser refuses frames that contradict STREAMINFO, and the MP4
/// reader takes ALAC's channel count from the magic cookie itself.
fn alac_caf(container_channels: u32, samples: &[i16]) -> Vec<u8> {
    const SAMPLE_RATE: u32 = 48_000;
    let frame = alac_mono_frame(samples);
    let frames = samples.len() as u32;

    let mut description = Vec::new();
    description.extend_from_slice(&f64::from(SAMPLE_RATE).to_be_bytes());
    description.extend_from_slice(b"alac");
    description.extend_from_slice(&0u32.to_be_bytes()); // Format flags.
    description.extend_from_slice(&(frame.len() as u32).to_be_bytes()); // Bytes per packet.
    description.extend_from_slice(&frames.to_be_bytes()); // Frames per packet.
    description.extend_from_slice(&container_channels.to_be_bytes());
    description.extend_from_slice(&16u32.to_be_bytes()); // Bits per channel.

    let mut cookie = Vec::new();
    cookie.extend_from_slice(&frames.to_be_bytes()); // Frame length.
    cookie.push(0); // Compatible version.
    cookie.push(16); // Bit depth.
    cookie.extend_from_slice(&[40, 10, 14]); // Rice parameters.
    cookie.push(1); // Channels the decoder will actually produce.
    cookie.extend_from_slice(&255u16.to_be_bytes()); // Max run.
    cookie.extend_from_slice(&(frame.len() as u32).to_be_bytes()); // Max frame bytes.
    cookie.extend_from_slice(&0u32.to_be_bytes()); // Average bit rate.
    cookie.extend_from_slice(&SAMPLE_RATE.to_be_bytes());

    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"caff");
    bytes.extend_from_slice(&1u16.to_be_bytes()); // File version.
    bytes.extend_from_slice(&0u16.to_be_bytes()); // File flags.
    for (id, payload) in [(b"desc", &description), (b"kuki", &cookie)] {
        bytes.extend_from_slice(id);
        bytes.extend_from_slice(&(payload.len() as i64).to_be_bytes());
        bytes.extend_from_slice(payload);
    }
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&((frame.len() + 4) as i64).to_be_bytes());
    bytes.extend_from_slice(&0u32.to_be_bytes()); // Edit count.
    bytes.extend_from_slice(&frame);
    bytes
}

/// Real container bytes through the real probe and the real decoder.
/// Fabricated packets cannot catch a break between the format reader, the
/// decoder, and the layout the caller receives, so the path is exercised end
/// to end.
#[test]
fn a_pcm_wav_stream_decodes_end_to_end_in_both_layouts() {
    let pcm: [i16; 5] = [0, 8_192, -8_192, 16_384, i16::MIN];
    let expected: Vec<f32> = pcm.iter().map(|s| f32::from(*s) / 32_768.0).collect();

    let planar = decode_audio_file_bytes(pcm_wav(48_000, &pcm))
        .expect("a well-formed PCM WAV must decode");

    assert_eq!(planar.channels, 1);
    assert_eq!(planar.sample_rate, 48_000);
    assert_eq!(planar.samples, vec![expected.clone()]);
    assert_eq!(planar.duration_seconds, 5.0 / 48_000.0);
    assert_eq!(planar.decode_warning_count, 0);
    assert!(planar.decode_warnings.is_empty());

    let interleaved = decode_audio_file_bytes_interleaved(pcm_wav(48_000, &pcm))
        .expect("a well-formed PCM WAV must decode");

    assert_eq!(interleaved.channels, planar.channels);
    assert_eq!(interleaved.sample_rate, planar.sample_rate);
    assert_eq!(interleaved.interleaved, expected);
    assert_eq!(interleaved.frame_count(), pcm.len());
    assert_eq!(interleaved.duration_seconds, planar.duration_seconds);
    assert_eq!(interleaved.codec, planar.codec);
}

/// The container's channel declaration must not lay out the samples.
///
/// A CAF/ALAC file can declare one channel count in its audio description
/// and another in the magic cookie the decoder reads; symphonia checks
/// neither against the other. Laying the stream out by the container's
/// count would smear a mono stream across two lanes and report the wrong
/// channel count downstream, with nothing raised anywhere.
///
/// Two different lies produce the same mono result, so the decode is
/// demonstrably not consulting the container at all — not merely agreeing
/// with it by coincidence.
#[test]
fn the_decoded_spec_lays_out_the_stream_when_the_container_disagrees() {
    let pcm: [i16; 8] = [0, 4_096, -4_096, 8_192, -8_192, 16_384, i16::MIN, i16::MAX];
    let expected: Vec<Vec<f32>> = vec![pcm.iter().map(|s| f32::from(*s) / 32_768.0).collect()];

    for container_channels in [2, 3] {
        let audio = decode_audio_file_bytes(alac_caf(container_channels, &pcm)).unwrap_or_else(
            |error| {
                panic!("a CAF declaring {container_channels} channels must decode: {error}")
            },
        );

        assert_eq!(
            audio.channels, 1,
            "the decoder produced one channel; the container claimed {container_channels}"
        );
        assert_eq!(audio.samples, expected);
        assert_eq!(audio.duration_seconds, 8.0 / 48_000.0);
    }
}
