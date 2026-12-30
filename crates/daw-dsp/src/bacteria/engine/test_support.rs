/// Deterministic pseudo-white noise (LCG) in [-1, 1).
pub(super) fn noise_block(len: usize, seed: &mut u32) -> Vec<f32> {
    (0..len)
        .map(|_| {
            *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (*seed >> 8) as f32 / (1u32 << 24) as f32 * 2.0 - 1.0
        })
        .collect()
}

pub(super) fn rms(samples: &[f32]) -> f32 {
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len() as f32).sqrt()
}

/// Where an impulse response's energy actually sits, in samples.
///
/// The abs-weighted centroid, which is how `oversample.rs` pins the
/// oversampling chain's own delay. A peak index would answer the same for a
/// pure delay and lie about every stage that smears, which is most of them.
pub(super) fn impulse_centroid(response: &[f32]) -> f32 {
    let mut numerator = 0.0_f32;
    let mut denominator = 0.0_f32;
    for (n, &sample) in response.iter().enumerate() {
        numerator += n as f32 * sample.abs();
        denominator += sample.abs();
    }
    numerator / denominator
}

pub(super) const SAMPLE_RATE: f32 = 48_000.0;

/// `globalRouting` values, mirroring `ROUTING_MODE_INDEX` in
/// `bacteriaParamBridge/helpers.ts`. `serial` is the shipped patch default.
pub(super) const ROUTING_SERIAL: f32 = 0.0;
pub(super) const ROUTING_PARALLEL: f32 = 1.0;
