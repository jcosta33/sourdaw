//! Compressor silent-advance equivalence tests.

use super::super::{Compressor, CompressorSettings};
use super::{assert_blocks_close, FRAMES, SAMPLE_RATE};

#[test]
fn compressor_silent_advance_matches_continuous_release() {
    let mut continuous = Compressor::new();
    let mut sleeping = Compressor::new();
    let mut prime_left = [0.8; FRAMES];
    let mut prime_right = [0.8; FRAMES];
    let mut sleeping_prime_left = prime_left;
    let mut sleeping_prime_right = prime_right;
    let settings = CompressorSettings {
        threshold: -24.0,
        ratio: 8.0,
        attack: 1.0,
        release: 250.0,
        mix: 1.0,
    };
    continuous.process_block(&mut prime_left, &mut prime_right, settings, SAMPLE_RATE);
    sleeping.process_block(
        &mut sleeping_prime_left,
        &mut sleeping_prime_right,
        settings,
        SAMPLE_RATE,
    );

    let mut zero_left = [0.0; FRAMES];
    let mut zero_right = [0.0; FRAMES];
    continuous.process_block(&mut zero_left, &mut zero_right, settings, SAMPLE_RATE);
    sleeping.advance_silence(FRAMES, 250.0, SAMPLE_RATE);

    let mut continuous_left = [0.4; FRAMES];
    let mut continuous_right = [0.4; FRAMES];
    let mut sleeping_left = continuous_left;
    let mut sleeping_right = continuous_right;
    continuous.process_block(
        &mut continuous_left,
        &mut continuous_right,
        settings,
        SAMPLE_RATE,
    );
    sleeping.process_block(
        &mut sleeping_left,
        &mut sleeping_right,
        settings,
        SAMPLE_RATE,
    );

    assert_blocks_close(&continuous_left, &sleeping_left, "compressor left");
    assert_blocks_close(&continuous_right, &sleeping_right, "compressor right");
}
