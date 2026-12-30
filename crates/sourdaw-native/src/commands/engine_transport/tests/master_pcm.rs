use crate::state::AppState;

use super::super::engine_master_pcm_chunk;
use super::super::pcm::encode_master_pcm_chunk;

#[test]
fn encodes_planar_little_endian_frames_after_an_eight_byte_header() {
    let left = [0.25f32, -0.5, 0.125];
    let right = [-0.75f32, 1.5, -1.0];
    let bytes = encode_master_pcm_chunk(&left, &right, 44_100.0).unwrap();

    assert_eq!(bytes.len(), 8 + 6 * 4);
    assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 3);
    assert_eq!(
        f32::from_le_bytes(bytes[4..8].try_into().unwrap()),
        44_100.0
    );
    for (index, expected) in left.iter().enumerate() {
        let start = 8 + index * 4;
        let actual = f32::from_le_bytes(bytes[start..start + 4].try_into().unwrap());
        assert_eq!(&actual, expected);
    }
    for (index, expected) in right.iter().enumerate() {
        let start = 8 + left.len() * 4 + index * 4;
        let actual = f32::from_le_bytes(bytes[start..start + 4].try_into().unwrap());
        assert_eq!(&actual, expected);
    }
}

#[test]
fn zero_frame_chunk_still_carries_the_header_and_rate() {
    let bytes = encode_master_pcm_chunk(&[], &[], 48_000.0).unwrap();

    assert_eq!(bytes.len(), 8);
    assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), 0);
    assert_eq!(
        f32::from_le_bytes(bytes[4..8].try_into().unwrap()),
        48_000.0
    );
}

#[test]
fn reset_and_read_commands_without_engine_return_empty_payloads() {
    let state = AppState::default();
    let reset_bytes = crate::block_on_test(engine_master_pcm_chunk(1, true, &state)).unwrap();
    let read_bytes = crate::block_on_test(engine_master_pcm_chunk(1, false, &state)).unwrap();
    assert!(reset_bytes.is_empty());
    assert!(read_bytes.is_empty());
}
