//! Gluten's level and reduction readouts stay live while the device is bypassed.
//!
//! #9367: the bypass branch returned before `meter_input_db`, `meter_output_db`
//! and the reduction, crest and phase readings were updated, so the panel froze
//! at its last pre-bypass block and stayed there after Stop. While bypassed, the
//! input and output levels describe the signal passing through, the reduction
//! reads 0 dB, and crest and phase describe the bypassed output.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests assert by unwrapping"
)]

use daw_dsp::gluten::engine::GlutenEngine;

const SAMPLE_RATE: f32 = 48_000.0;
const BLOCK: usize = 128;
/// Exactly one cycle per block: the sampled peak is the amplitude and the RMS
/// is amplitude / sqrt(2), so the crest factor is 3.01 dB.
const CYCLE_HZ: f32 = 375.0;
const SILENCE_DB: f32 = -100.0;
const LEVEL_TOLERANCE_DB: f32 = 0.05;

fn tone(amplitude: f32, phase_inverted: bool) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(BLOCK);
    let mut right = Vec::with_capacity(BLOCK);
    for n in 0..BLOCK {
        let t = n as f32 / SAMPLE_RATE;
        let sample = amplitude * (std::f32::consts::TAU * CYCLE_HZ * t).sin();
        left.push(sample);
        right.push(if phase_inverted { -sample } else { sample });
    }
    (left, right)
}

fn assert_near(actual: f32, expected: f32, tolerance: f32, label: &str) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{label}: expected {expected}, got {actual}"
    );
}

fn compressed_engine() -> GlutenEngine {
    let mut engine = GlutenEngine::new(SAMPLE_RATE);
    engine.set_param("threshold", -30.0);
    engine.set_param("ratio", 8.0);
    engine.set_param("attack", 1.0);
    engine.set_param("release", 200.0);
    engine.set_param("makeup", 0.0);
    engine
}

/// Drive the compressor with a tone until it is reducing and its meters have
/// left the initial silence. Returns the input and output loudness trackers
/// replayed from the same warm-up blocks, so a test can derive the
/// gain-matched bypass compensation from the tracker rather than the audio.
fn warm_up_compressing(engine: &mut GlutenEngine) -> (f32, f32) {
    let loudness_coeff = (-1.0 / (0.4 * SAMPLE_RATE)).exp();
    let mut input_loudness = 0.0_f32;
    let mut output_loudness = 0.0_f32;

    for _ in 0..40 {
        let (mut left, mut right) = tone(0.25, false);
        let dry_left = left.clone();
        let dry_right = right.clone();
        engine.process_block(&mut left, &mut right);
        for i in 0..BLOCK {
            let in_sq = (dry_left[i] * dry_left[i] + dry_right[i] * dry_right[i]) * 0.5;
            let out_sq = (left[i] * left[i] + right[i] * right[i]) * 0.5;
            input_loudness = loudness_coeff * input_loudness + (1.0 - loudness_coeff) * in_sq;
            output_loudness = loudness_coeff * output_loudness + (1.0 - loudness_coeff) * out_sq;
        }
    }
    assert!(
        engine.current_gr_db() < -1.0,
        "warm-up should engage the compressor, got {} dB reduction",
        engine.current_gr_db()
    );
    assert!(
        engine.current_input_db() > SILENCE_DB,
        "warm-up should publish an input level, got {} dB",
        engine.current_input_db()
    );
    (input_loudness, output_loudness)
}

#[test]
fn bypass_readouts_follow_the_signal_through_the_device() {
    let mut engine = compressed_engine();
    warm_up_compressing(&mut engine);

    engine.set_param("bypass", 1.0);

    // One 0.05 sample per channel gives peak 0.05 and RMS 0.05 / sqrt(128),
    // so the crest is 10*log10(128) dB, far from the compressed warm-up's.
    let mut left = vec![0.0_f32; BLOCK];
    let mut right = vec![0.0_f32; BLOCK];
    left[0] = 0.05;
    right[0] = 0.05;
    engine.process_block(&mut left, &mut right);

    let expected_db = 20.0 * 0.05_f32.log10();
    assert_near(
        engine.current_input_db(),
        expected_db,
        LEVEL_TOLERANCE_DB,
        "bypassed input",
    );
    assert_near(
        engine.current_output_db(),
        expected_db,
        LEVEL_TOLERANCE_DB,
        "bypassed output",
    );
    assert_eq!(engine.current_gr_db(), 0.0, "bypassed reduction reads 0 dB");
    let expected_crest = 10.0 * (BLOCK as f32).log10();
    assert_near(
        engine.current_crest(),
        expected_crest,
        LEVEL_TOLERANCE_DB,
        "bypassed crest",
    );
    assert_near(
        engine.current_phase_corr(),
        1.0,
        0.01,
        "bypassed in-phase correlation",
    );
}

#[test]
fn bypassed_readouts_go_to_silence_after_the_input_stops() {
    let mut engine = compressed_engine();
    warm_up_compressing(&mut engine);
    engine.set_param("bypass", 1.0);

    let (mut left, mut right) = tone(0.05, false);
    engine.process_block(&mut left, &mut right);

    let mut silence_left = vec![0.0_f32; BLOCK];
    let mut silence_right = vec![0.0_f32; BLOCK];
    engine.process_block(&mut silence_left, &mut silence_right);

    assert_eq!(engine.current_input_db(), SILENCE_DB, "stopped input");
    assert_eq!(engine.current_output_db(), SILENCE_DB, "stopped output");
    assert_eq!(engine.current_gr_db(), 0.0, "stopped reduction reads 0 dB");
}

#[test]
fn bypassed_phase_correlation_follows_the_out_of_phase_signal() {
    let mut engine = compressed_engine();
    warm_up_compressing(&mut engine);
    assert!(
        engine.current_phase_corr() > 0.99,
        "warm-up is in phase, got {}",
        engine.current_phase_corr()
    );

    engine.set_param("bypass", 1.0);
    let (mut left, mut right) = tone(0.05, true);
    engine.process_block(&mut left, &mut right);

    assert!(
        engine.current_phase_corr() < -0.99,
        "bypassed out-of-phase correlation, got {}",
        engine.current_phase_corr()
    );
}

#[test]
fn unmatched_bypass_passes_the_input_through_untouched() {
    let mut engine = compressed_engine();
    warm_up_compressing(&mut engine);
    engine.set_param("bypass", 1.0);

    let (mut left, mut right) = tone(0.05, false);
    let dry_left = left.clone();
    let dry_right = right.clone();
    engine.process_block(&mut left, &mut right);

    assert_eq!(left, dry_left, "unmatched bypass left channel");
    assert_eq!(right, dry_right, "unmatched bypass right channel");
}

#[test]
fn gain_matched_bypass_keeps_its_compensation_and_meters_the_result() {
    let mut engine = compressed_engine();
    engine.set_param("gain_match_bypass", 1.0);
    let (input_loudness, output_loudness) = warm_up_compressing(&mut engine);
    engine.set_param("bypass", 1.0);

    let (mut left, mut right) = tone(0.05, false);
    let dry_left = left.clone();
    engine.process_block(&mut left, &mut right);

    let expected_gain = (input_loudness / output_loudness).sqrt().clamp(0.1, 10.0);
    assert!(
        expected_gain > 1.05,
        "warm-up should leave the compressor quieter than its input, got expected gain {expected_gain}"
    );
    let gain = left[BLOCK / 4] / dry_left[BLOCK / 4];
    assert!(
        (0.1..=10.0).contains(&gain),
        "gain-matched bypass stays inside its compensation clamp, got {gain}"
    );
    assert_near(
        gain,
        expected_gain,
        1e-3,
        "gain-matched bypass compensation from the loudness tracker",
    );
    for n in 0..BLOCK {
        assert_near(
            left[n],
            dry_left[n] * gain,
            1e-5 * dry_left[n].abs().max(1e-6),
            "gain-matched bypass sample shape",
        );
    }
    let input_db = 20.0 * 0.05_f32.log10();
    assert_near(
        engine.current_input_db(),
        input_db,
        LEVEL_TOLERANCE_DB,
        "gain-matched bypassed input",
    );
    assert_near(
        engine.current_output_db(),
        input_db + 20.0 * gain.log10(),
        LEVEL_TOLERANCE_DB,
        "gain-matched bypassed output",
    );
    assert_eq!(engine.current_gr_db(), 0.0, "gain-matched bypass reduction");

    // The loudness tracker is the compression path's state: bypass must not move
    // it, so the same block renders with the same compensation.
    let (mut left, mut right) = tone(0.2, false);
    let dry_left = left.clone();
    engine.process_block(&mut left, &mut right);
    assert_near(
        left[BLOCK / 4] / dry_left[BLOCK / 4],
        gain,
        1e-4,
        "gain-matched bypass compensation across blocks",
    );
}
