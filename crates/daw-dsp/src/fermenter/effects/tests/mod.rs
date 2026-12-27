//! Shared helpers and subject modules for effects tests.

mod nonlinear;
mod reverb;
mod time;

const SAMPLE_RATE: f32 = 48_000.0;
const FRAMES: usize = 128;

fn assert_blocks_close(left: &[f32], right: &[f32], label: &str) {
    let max_error = left
        .iter()
        .zip(right)
        .map(|(left, right)| (left - right).abs())
        .fold(0.0f32, f32::max);
    assert!(max_error <= 1.0e-6, "{label} diverged by {max_error}");
}
