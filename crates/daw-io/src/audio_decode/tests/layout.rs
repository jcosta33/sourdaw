use super::support::*;
use super::*;

#[test]
fn decoded_packet_spec_lays_out_the_lanes_not_the_container_declaration() {
    // The container declares stereo (the `channel_count` default when it
    // omits the field); the decoder hands back 3-channel packets. Splitting
    // by the container count would smear the stream across two lanes and
    // report `channels: 2` downstream.
    let mut accumulator = PlanarAccumulator::default();
    let mut diagnostics = DecodeDiagnostics::default();

    append_decoded_packet(
        packet(3, vec![0.1, 1.1, 2.1, 0.2, 1.2, 2.2]),
        &mut accumulator,
        &mut diagnostics,
    )
    .expect("a well-formed packet must be accepted");

    let audio = build_planar_audio(stream(48_000, accumulator, diagnostics))
        .expect("decode must succeed");

    assert_eq!(audio.channels, 3);
    assert_eq!(
        audio.samples,
        vec![vec![0.1, 0.2], vec![1.1, 1.2], vec![2.1, 2.2]]
    );
}

#[test]
fn a_packet_that_changes_the_channel_count_aborts_the_decode() {
    let mut accumulator = InterleavedAccumulator::default();
    let mut diagnostics = DecodeDiagnostics::default();

    append_decoded_packet(
        packet(2, vec![0.1, 1.1]),
        &mut accumulator,
        &mut diagnostics,
    )
    .expect("the first packet establishes the channel count");

    let error = append_decoded_packet(packet(1, vec![0.2]), &mut accumulator, &mut diagnostics)
        .expect_err("a mid-stream channel-count change must not be absorbed silently");

    assert!(
        matches!(
            error,
            AudioDecodeError::ChannelCountChanged {
                established: 2,
                found: 1
            }
        ),
        "{error:?}"
    );
    assert_eq!(
        error.to_string(),
        "Audio stream changes channel count mid-file: 2 then 1"
    );
}

#[test]
fn a_truncated_trailing_frame_is_dropped_instead_of_skewing_the_lanes() {
    // A partial final frame would otherwise land in the leading channels
    // only, leaving lanes of unequal length that the wasm bridge would
    // zero-pad with fabricated silence. Both accumulators own the rule, so
    // both are asked to honour it.
    let mut interleaved = InterleavedAccumulator::default();
    let mut planar = PlanarAccumulator::default();
    let mut diagnostics = DecodeDiagnostics::default();

    append_decoded_packet(
        packet(2, vec![0.1, 1.1, 0.2]),
        &mut interleaved,
        &mut diagnostics,
    )
    .expect("a ragged packet must be accepted after truncation");
    append_decoded_packet(
        packet(2, vec![0.1, 1.1, 0.2]),
        &mut planar,
        &mut diagnostics,
    )
    .expect("a ragged packet must be accepted after truncation");

    let audio =
        build_interleaved_audio(stream(48_000, interleaved, DecodeDiagnostics::default()))
            .expect("decode must succeed");

    assert_eq!(audio.interleaved, vec![0.1, 1.1]);
    assert_eq!(audio.frame_count(), 1);
    assert_eq!(
        build_planar_audio(stream(48_000, planar, diagnostics))
            .expect("decode must succeed")
            .samples,
        vec![vec![0.1], vec![1.1]]
    );
}
