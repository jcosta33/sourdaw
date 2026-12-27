//! Chorus and phaser silent-advance equivalence tests.

use super::super::{StereoChorus, StereoPhaser};
use super::{assert_blocks_close, FRAMES, SAMPLE_RATE};

#[test]
fn chorus_silent_advance_matches_continuous_zero_input() {
    let mut continuous = StereoChorus::new(SAMPLE_RATE);
    let mut sleeping = StereoChorus::new(SAMPLE_RATE);
    let mut zero_left = [0.0; FRAMES];
    let mut zero_right = [0.0; FRAMES];

    continuous.process_block(&mut zero_left, &mut zero_right, 2.75, 0.8, 0.6);
    sleeping.advance_silence(FRAMES, 2.75);

    let mut continuous_left = [0.0; FRAMES];
    let mut continuous_right = [0.0; FRAMES];
    let mut sleeping_left = [0.0; FRAMES];
    let mut sleeping_right = [0.0; FRAMES];
    continuous_left[0] = 1.0;
    continuous_right[0] = 1.0;
    sleeping_left[0] = 1.0;
    sleeping_right[0] = 1.0;
    continuous.process_block(&mut continuous_left, &mut continuous_right, 2.75, 0.8, 0.6);
    sleeping.process_block(&mut sleeping_left, &mut sleeping_right, 2.75, 0.8, 0.6);

    assert_blocks_close(&continuous_left, &sleeping_left, "chorus left");
    assert_blocks_close(&continuous_right, &sleeping_right, "chorus right");
}

#[test]
fn phaser_silent_advance_matches_continuous_zero_input() {
    let mut continuous = StereoPhaser::new(SAMPLE_RATE);
    let mut sleeping = StereoPhaser::new(SAMPLE_RATE);
    let mut continuous_prime_left = [0.0; FRAMES];
    let mut continuous_prime_right = [0.0; FRAMES];
    let mut sleeping_prime_left = [0.0; FRAMES];
    let mut sleeping_prime_right = [0.0; FRAMES];
    continuous_prime_left[0] = 1.0;
    continuous_prime_right[0] = 0.5;
    sleeping_prime_left[0] = 1.0;
    sleeping_prime_right[0] = 0.5;
    continuous.process_block(
        &mut continuous_prime_left,
        &mut continuous_prime_right,
        3.0,
        0.7,
        0.5,
    );
    sleeping.process_block(
        &mut sleeping_prime_left,
        &mut sleeping_prime_right,
        3.0,
        0.7,
        0.5,
    );
    let mut zero_left = [0.0; FRAMES];
    let mut zero_right = [0.0; FRAMES];

    continuous.process_block(&mut zero_left, &mut zero_right, 3.0, 0.7, 0.5);
    sleeping.advance_silence(FRAMES, 3.0, 0.7);

    let mut continuous_left = [0.0; FRAMES];
    let mut continuous_right = [0.0; FRAMES];
    let mut sleeping_left = [0.0; FRAMES];
    let mut sleeping_right = [0.0; FRAMES];
    continuous_left[0] = 1.0;
    continuous_right[0] = 1.0;
    sleeping_left[0] = 1.0;
    sleeping_right[0] = 1.0;
    continuous.process_block(&mut continuous_left, &mut continuous_right, 3.0, 0.7, 0.5);
    sleeping.process_block(&mut sleeping_left, &mut sleeping_right, 3.0, 0.7, 0.5);

    assert_blocks_close(&continuous_left, &sleeping_left, "phaser left");
    assert_blocks_close(&continuous_right, &sleeping_right, "phaser right");
}
