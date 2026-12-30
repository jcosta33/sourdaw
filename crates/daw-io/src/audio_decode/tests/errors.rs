use super::support::*;
use super::*;

use std::io::{Error as IoError, ErrorKind};
use symphonia::core::audio::Channels;
use symphonia::core::codecs::audio::AudioCodecParameters;

#[test]
fn zero_sample_rate_is_rejected_before_duration_calculation() {
    let error = decode_audio_file_bytes(pcm_wav_with_sample_rate(0))
        .expect_err("zero sample rate must be rejected");

    assert!(
        matches!(error, AudioDecodeError::ZeroSampleRate),
        "{error:?}"
    );
    assert_eq!(error.to_string(), "Audio track declares zero sample rate");
}

#[test]
fn zero_channel_metadata_is_rejected_before_deinterleave() {
    let mut params = AudioCodecParameters::new();
    params.channels = Some(Channels::None);

    let error = channel_count(&params).expect_err("zero channels must be rejected");

    assert!(
        matches!(error, AudioDecodeError::ZeroTrackChannels),
        "{error:?}"
    );
    assert_eq!(error.to_string(), "Audio track declares zero channels");
}

#[test]
fn recoverable_packet_errors_are_reported_without_aborting_later_packets() {
    let mut accumulator = PlanarAccumulator::default();
    let mut diagnostics = DecodeDiagnostics::default();
    let packets = [
        packet(2, vec![0.1, 1.1]),
        Err(SymphoniaError::DecodeError("corrupt frame")),
        Err(SymphoniaError::IoError(IoError::new(
            ErrorKind::UnexpectedEof,
            "truncated frame",
        ))),
        packet(2, vec![0.2, 1.2]),
    ];

    for packet in packets {
        append_decoded_packet(packet, &mut accumulator, &mut diagnostics)
            .expect("recoverable packet errors must not abort decoding");
    }

    let audio = build_planar_audio(stream(48_000, accumulator, diagnostics))
        .expect("surviving frames must decode");
    assert_eq!(audio.samples, vec![vec![0.1, 0.2], vec![1.1, 1.2]]);
    assert_eq!(
        audio.decode_warnings,
        vec!["malformed stream: corrupt frame", "truncated frame",]
    );
    assert_eq!(audio.decode_warning_count, 2);
}

#[test]
fn retained_decode_warnings_are_bounded() {
    let mut accumulator = InterleavedAccumulator::default();
    let mut diagnostics = DecodeDiagnostics::default();

    for _ in 0..100 {
        append_decoded_packet(
            Err(SymphoniaError::DecodeError("corrupt frame")),
            &mut accumulator,
            &mut diagnostics,
        )
        .expect("recoverable packet errors must not abort decoding");
    }

    assert_eq!(diagnostics.warning_count, 100);
    assert_eq!(diagnostics.warnings.len(), MAX_RETAINED_DECODE_WARNINGS);
}

#[test]
fn recoverable_packet_errors_abort_at_the_work_budget() {
    let mut accumulator = InterleavedAccumulator::default();
    let mut diagnostics = DecodeDiagnostics::default();

    for _ in 0..MAX_RECOVERABLE_PACKET_ERRORS {
        append_decoded_packet(
            Err(SymphoniaError::DecodeError("corrupt frame")),
            &mut accumulator,
            &mut diagnostics,
        )
        .expect("errors within the recovery budget remain recoverable");
    }

    let error = append_decoded_packet(
        Err(SymphoniaError::DecodeError("corrupt frame")),
        &mut accumulator,
        &mut diagnostics,
    )
    .expect_err("the first packet beyond the recovery budget must abort");

    assert!(
        matches!(error, AudioDecodeError::TooManyRecoverablePacketErrors),
        "{error:?}"
    );
    assert_eq!(
        error.to_string(),
        "Audio decode aborted after 256 recoverable packet errors"
    );
}

#[test]
fn decode_fails_when_no_audio_frames_survive() {
    let result = build_interleaved_audio(stream(
        48_000,
        InterleavedAccumulator {
            layout: ChannelLayout { channels: Some(2) },
            samples: Vec::new(),
        },
        DecodeDiagnostics {
            warning_count: 2,
            warnings: vec!["first".to_string(), "second".to_string()],
        },
    ));

    let error = result.expect_err("an all-corrupt file must fail");
    assert!(
        matches!(
            error,
            AudioDecodeError::NoDecodableFramesAfterCorruption { skipped: 2 }
        ),
        "{error:?}"
    );
    assert_eq!(
        error.to_string(),
        "Audio file contains no decodable frames after skipping 2 corrupt packets"
    );
}

#[test]
fn decode_fails_when_the_stream_holds_no_frames_at_all() {
    let error = build_interleaved_audio(stream(
        48_000,
        InterleavedAccumulator::default(),
        DecodeDiagnostics::default(),
    ))
    .expect_err("an empty stream must fail");

    assert!(
        matches!(error, AudioDecodeError::NoDecodableFrames),
        "{error:?}"
    );
    assert_eq!(error.to_string(), "Audio file contains no decodable frames");
}

#[test]
fn source_carrying_errors_display_the_wrapped_cause_after_their_prefix() {
    assert_eq!(
        AudioDecodeError::OpenFailed(IoError::new(ErrorKind::NotFound, "missing")).to_string(),
        "Failed to open file: missing"
    );
    assert_eq!(
        AudioDecodeError::ReadFailed(SymphoniaError::ResetRequired).to_string(),
        "Read error: decoder needs to be reset"
    );
    assert_eq!(
        AudioDecodeError::NoAudioTrack.to_string(),
        "No audio track found"
    );
}

#[test]
fn unrecoverable_packet_error_still_aborts_decode() {
    let mut accumulator = InterleavedAccumulator::default();
    let mut diagnostics = DecodeDiagnostics::default();

    let error = append_decoded_packet(
        Err(SymphoniaError::ResetRequired),
        &mut accumulator,
        &mut diagnostics,
    )
    .expect_err("reset-required is not a recoverable packet error");

    assert!(
        matches!(
            error,
            AudioDecodeError::DecodeFailed(SymphoniaError::ResetRequired)
        ),
        "{error:?}"
    );
    assert_eq!(error.to_string(), "Decode error: decoder needs to be reset");
    assert_eq!(diagnostics.warning_count, 0);
    assert!(diagnostics.warnings.is_empty());
}
