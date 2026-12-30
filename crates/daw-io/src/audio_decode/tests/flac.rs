use super::flac_support::*;
use super::*;

/// The stale-plane defect, demonstrated at the decoder API with the same
/// construction `decode_from_stream` uses: the second frame declares one
/// channel against a two-channel buffer. Nothing rejects it, and the
/// surplus plane still carries the first frame's right channel — so
/// `copy_to_vec_interleaved` hands the caller previous-packet samples as
/// brand-new audio, on decode success, with the spec still reporting the
/// full two channels.
///
/// The stream is 32-bit because the decoder re-runs its per-packet
/// `sample << (32 - bps)` shift over untouched planes: at 16 bits that
/// re-shift zeroes stale content by the next packet (still fabricated data
/// — silence the stream never encoded — but no longer recognizable as the
/// previous packet), while at 32 bits the shift is a no-op and the stale
/// samples survive verbatim.
#[test]
fn an_under_declared_flac_frame_reuses_the_previous_packets_plane_on_decode_success() {
    let mut decoder = flac_decoder(
        2 * FLAC_BLOCK_SIZE,
        FLAC_BITS_PER_SAMPLE_32,
        flac_md5_32bit(&honest_stereo_stream_32bit()),
        false,
    );

    let (first_channels, first) = decode_flac_frame(
        &mut *decoder,
        &flac_frame(
            FLAC_CHANNELS,
            0,
            FLAC_BITS_PER_SAMPLE_32,
            &[FRAME_A_LEFT_32, FRAME_A_RIGHT_32],
        ),
    );
    assert_eq!(first_channels, FLAC_CHANNELS);
    assert_eq!(
        first,
        repeated(
            &f32_samples_32bit(&[FRAME_A_LEFT_32, FRAME_A_RIGHT_32]),
            FLAC_BLOCK_SIZE
        )
    );

    let (second_channels, second) = decode_flac_frame(
        &mut *decoder,
        &flac_frame(1, 1, FLAC_BITS_PER_SAMPLE_32, &[FRAME_B_LEFT_32]),
    );

    assert_eq!(
        second_channels, FLAC_CHANNELS,
        "the buffer's spec still claims every declared channel"
    );
    assert_eq!(
        second,
        repeated(
            &f32_samples_32bit(&[FRAME_B_LEFT_32, FRAME_A_RIGHT_32]),
            FLAC_BLOCK_SIZE,
        ),
        "the surplus plane decodes Ok while carrying the previous packet's right channel"
    );

    let first_right: Vec<f32> = first
        .as_chunks::<2>()
        .0
        .iter()
        .map(|frame| frame[1])
        .collect();
    let second_right: Vec<f32> = second
        .as_chunks::<2>()
        .0
        .iter()
        .map(|frame| frame[1])
        .collect();
    assert_eq!(
        second_right, first_right,
        "the right lane of the second packet equals the right lane of the first"
    );
}

/// End-of-stream MD5 verification is the only check that catches the stale
/// plane: the validator hashes every *declared* plane, so the stale right
/// channel poisons the hash. Detection is at finalize — both packets
/// already decoded Ok, and the stale audio was already handed out.
#[test]
fn flac_md5_verification_reports_the_stale_plane_at_finalize() {
    let mut decoder = flac_decoder(
        2 * FLAC_BLOCK_SIZE,
        FLAC_BITS_PER_SAMPLE_32,
        flac_md5_32bit(&honest_stereo_stream_32bit()),
        true,
    );

    decode_flac_frame(
        &mut *decoder,
        &flac_frame(
            FLAC_CHANNELS,
            0,
            FLAC_BITS_PER_SAMPLE_32,
            &[FRAME_A_LEFT_32, FRAME_A_RIGHT_32],
        ),
    );
    let (_, second) = decode_flac_frame(
        &mut *decoder,
        &flac_frame(1, 1, FLAC_BITS_PER_SAMPLE_32, &[FRAME_B_LEFT_32]),
    );

    assert_eq!(
        second,
        repeated(
            &f32_samples_32bit(&[FRAME_B_LEFT_32, FRAME_A_RIGHT_32]),
            FLAC_BLOCK_SIZE,
        ),
        "verification changes nothing per packet: the stale plane is still handed out"
    );

    assert_eq!(
        decoder.finalize().verify_ok,
        Some(false),
        "the poisoned hash must surface at finalize"
    );
}

/// The discriminating control for the fixture machinery itself: an honest
/// stream — both frames stereo, MD5 computed over the true samples — must
/// verify Ok, so the `Some(false)` above is caused by the stale plane and
/// not by the crafted container.
#[test]
fn an_honest_flac_stream_passes_md5_verification() {
    let mut decoder = flac_decoder(
        2 * FLAC_BLOCK_SIZE,
        FLAC_BITS_PER_SAMPLE_32,
        flac_md5_32bit(&honest_stereo_stream_32bit()),
        true,
    );

    decode_flac_frame(
        &mut *decoder,
        &flac_frame(
            FLAC_CHANNELS,
            0,
            FLAC_BITS_PER_SAMPLE_32,
            &[FRAME_A_LEFT_32, FRAME_A_RIGHT_32],
        ),
    );
    decode_flac_frame(
        &mut *decoder,
        &flac_frame(
            FLAC_CHANNELS,
            1,
            FLAC_BITS_PER_SAMPLE_32,
            &[FRAME_B_LEFT_32, FRAME_B_RIGHT_32],
        ),
    );

    assert_eq!(decoder.finalize().verify_ok, Some(true));
}

/// The mitigation's contract: a FLAC stream whose decoded audio misses the
/// MD5 declared in its own STREAMINFO is not a faithful decode and is
/// rejected outright — the accumulated lanes may already contain stale
/// planes, and no honest subset can be identified to salvage.
#[test]
fn a_flac_stream_that_fails_md5_verification_is_rejected() {
    let frames = [
        flac_frame(FLAC_CHANNELS, 0, FLAC_BITS_PER_SAMPLE_16, &[1_000, -1_000]),
        flac_frame(FLAC_CHANNELS, 1, FLAC_BITS_PER_SAMPLE_16, &[2_000, -2_000]),
    ];

    let error = decode_audio_file_bytes(flac_file(
        2 * FLAC_BLOCK_SIZE,
        FLAC_BITS_PER_SAMPLE_16,
        WRONG_MD5,
        &frames,
    ))
    .expect_err("a stream that fails its declared MD5 must be rejected");

    assert!(
        matches!(error, AudioDecodeError::FlacChecksumMismatch),
        "{error:?}"
    );
    assert_eq!(
        error.to_string(),
        "FLAC stream failed MD5 verification: the decoded audio does not match the \
         checksum declared in the file"
    );
}

/// Verification must not break the honest path: a well-formed two-channel
/// FLAC whose MD5 matches decodes with its real lanes, unpoisoned.
#[test]
fn an_honest_flac_stream_decodes_end_to_end_under_verification() {
    let frames = [
        flac_frame(FLAC_CHANNELS, 0, FLAC_BITS_PER_SAMPLE_16, &[1_000, -1_000]),
        flac_frame(FLAC_CHANNELS, 1, FLAC_BITS_PER_SAMPLE_16, &[2_000, -2_000]),
    ];

    let audio = decode_audio_file_bytes(flac_file(
        2 * FLAC_BLOCK_SIZE,
        FLAC_BITS_PER_SAMPLE_16,
        flac_md5_16bit(&honest_stereo_stream_16bit()),
        &frames,
    ))
    .expect("an honest FLAC stream must decode under verification");

    let left_lane: Vec<f32> = repeated(&f32_samples_16bit(&[1_000]), FLAC_BLOCK_SIZE)
        .into_iter()
        .chain(repeated(&f32_samples_16bit(&[2_000]), FLAC_BLOCK_SIZE))
        .collect();
    let right_lane: Vec<f32> = repeated(&f32_samples_16bit(&[-1_000]), FLAC_BLOCK_SIZE)
        .into_iter()
        .chain(repeated(&f32_samples_16bit(&[-2_000]), FLAC_BLOCK_SIZE))
        .collect();

    assert_eq!(audio.channels, FLAC_CHANNELS);
    assert_eq!(audio.samples, vec![left_lane, right_lane]);
    assert_eq!(
        audio.duration_seconds,
        f64::from(2 * FLAC_BLOCK_SIZE) / 48_000.0
    );
    assert_eq!(audio.decode_warning_count, 0);
}

/// An all-zero STREAMINFO MD5 means "unverified stream" — symphonia skips
/// the check entirely rather than failing it — so md5-less FLAC files must
/// keep decoding.
#[test]
fn a_flac_stream_without_a_declared_md5_skips_verification() {
    let frames = [
        flac_frame(FLAC_CHANNELS, 0, FLAC_BITS_PER_SAMPLE_16, &[1_000, -1_000]),
        flac_frame(FLAC_CHANNELS, 1, FLAC_BITS_PER_SAMPLE_16, &[2_000, -2_000]),
    ];

    let audio = decode_audio_file_bytes(flac_file(
        2 * FLAC_BLOCK_SIZE,
        FLAC_BITS_PER_SAMPLE_16,
        [0; 16],
        &frames,
    ))
    .expect("a FLAC stream with no declared MD5 must still decode");

    assert_eq!(audio.channels, FLAC_CHANNELS);
    assert_eq!(audio.decode_warning_count, 0);
}
