use super::support::{render, SAMPLE_RATE};
use crate::crust::engine::CrustEngine;

// -----------------------------------------------------------------------
// Release
// -----------------------------------------------------------------------

/// Recovery time in samples for the gain to climb back to within 1 dB of
/// unity after a single transient, read off a steady bed whose own level is
/// well under the ceiling — so the bed's output *is* the applied gain.
fn measured_recovery_samples(release_ms: f32) -> usize {
    const BED: f32 = 0.5;
    const IMPULSE_AT: usize = 4_000;

    let mut engine = CrustEngine::new(SAMPLE_RATE);
    engine.set_param("ceiling", -0.3);
    engine.set_param("lookahead", 1.0);
    engine.set_param("release_auto", 0.0);
    engine.set_param("release", release_ms);

    let frames = 200_000;
    let mut left = vec![BED; frames];
    let mut right = vec![BED; frames];
    left[IMPULSE_AT] = 6.0;
    right[IMPULSE_AT] = 6.0;

    let (out_left, _) = render(&mut engine, &left, &right);

    let latency = engine.latency_samples();
    let onset = IMPULSE_AT + latency;
    let recovered = 10.0_f32.powf(-1.0 / 20.0);
    for (index, &sample) in out_left.iter().enumerate().take(frames).skip(onset + 1) {
        if sample / BED >= recovered {
            return index - onset;
        }
    }
    frames
}

/// The release control has to mean its own units. A one-pole recovering
/// from gain `g0` to within 1 dB of unity takes
/// `tau * sr * ln((1 - g0) / (1 - 10^(-1/20)))` samples, so the two
/// settings must land in that ratio — not merely "slower" and "faster".
#[test]
fn recovery_time_scales_with_the_release_parameter() {
    let fast = measured_recovery_samples(50.0);
    let slow = measured_recovery_samples(400.0);

    let ratio = slow as f32 / fast as f32;
    assert!(
        (7.2..=8.8).contains(&ratio),
        "400 ms took {slow} samples and 50 ms took {fast}: ratio {ratio:.2}, expected ~8"
    );

    // Absolute check as well, so both could not drift together: a 50 ms
    // one-pole from the ~0.16 gain a 6.0 impulse forces against a −0.3 dBTP
    // ceiling reaches −1 dB in roughly 2.0 time constants.
    let expected_fast = 0.050 * SAMPLE_RATE * ((1.0_f32 - 0.16) / (1.0 - 0.8913)).ln();
    assert!(
        (fast as f32 / expected_fast - 1.0).abs() < 0.15,
        "50 ms release recovered in {fast} samples, analytic prediction {expected_fast:.0}"
    );
}

/// A release setting the panel leaves at 0 must not become a 0 ms release —
/// that is a per-sample gain step, which is distortion, not a fast limiter.
#[test]
fn a_zero_release_falls_back_to_the_program_dependent_branch() {
    let mut engine = CrustEngine::new(SAMPLE_RATE);
    engine.set_param("release_auto", 0.0);
    engine.set_param("release", 0.0);

    let recovery = {
        let mut probe = CrustEngine::new(SAMPLE_RATE);
        probe.set_param("release_auto", 0.0);
        probe.set_param("release", 0.0);
        probe.set_param("ceiling", -0.3);
        probe.set_param("lookahead", 1.0);
        let frames = 40_000;
        let mut left = vec![0.5_f32; frames];
        let mut right = vec![0.5_f32; frames];
        left[4_000] = 6.0;
        right[4_000] = 6.0;
        let (out, _) = render(&mut probe, &left, &right);
        let onset = 4_000 + probe.latency_samples();
        out[(onset + 1)..]
            .iter()
            .position(|sample| sample / 0.5 >= 0.8913)
            .unwrap_or(frames)
    };

    engine.set_param("release", 0.0);
    assert!(
        recovery > 480,
        "a 0 ms release recovered in {recovery} samples — that is a gain step, not a release"
    );
}
