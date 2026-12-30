use super::support::{db, render, true_peak_of, SAMPLE_RATE};
use crate::crust::engine::CrustEngine;

// -----------------------------------------------------------------------
// True-peak detection
// -----------------------------------------------------------------------

/// The textbook inter-sample peak: a full-scale sine at fs/4 offset 45°
/// puts every *sample* at ±0.7071 (−3.01 dBFS) while the reconstructed
/// waveform still touches 0 dBFS. Against a −2.5 dBTP ceiling a sample-peak
/// detector sees nothing to do and lets a 2.5 dB overshoot through; the
/// BS.1770 detector has to catch it.
#[test]
fn true_peak_detection_catches_an_inter_sample_peak_a_sample_detector_misses() {
    let frames = 8_000;
    let ceiling_db = -2.5_f32;
    let signal: Vec<f32> = (0..frames)
        .map(|n| {
            let phase = 2.0 * std::f32::consts::PI * 12_000.0 * n as f32 / SAMPLE_RATE;
            (phase + std::f32::consts::FRAC_PI_4).sin()
        })
        .collect();

    let sample_peak = signal.iter().fold(0.0_f32, |acc, s| acc.max(s.abs()));
    assert!(
        db(sample_peak) < ceiling_db,
        "stimulus must sit under the ceiling in the sample domain, measured {:.2} dBFS",
        db(sample_peak)
    );

    let mut sample_domain = CrustEngine::new(SAMPLE_RATE);
    sample_domain.set_param("ceiling", ceiling_db);
    sample_domain.set_param("true_peak", 0.0);
    sample_domain.set_param("lookahead", 2.0);
    let (naive_left, naive_right) = render(&mut sample_domain, &signal, &signal);
    let naive_db = db(true_peak_of(&naive_left, &naive_right));

    let mut true_peak = CrustEngine::new(SAMPLE_RATE);
    true_peak.set_param("ceiling", ceiling_db);
    true_peak.set_param("true_peak", 1.0);
    true_peak.set_param("lookahead", 2.0);
    let (limited_left, limited_right) = render(&mut true_peak, &signal, &signal);
    let limited_db = db(true_peak_of(&limited_left, &limited_right));

    assert!(
        naive_db > ceiling_db + 2.0,
        "sample-peak detection should have missed this by ~3 dB, measured {naive_db:.2} dBTP"
    );
    assert!(
        limited_db <= ceiling_db + 0.05,
        "true-peak detection let {limited_db:.3} dBTP through a {ceiling_db:.1} dBTP ceiling"
    );
}

// -----------------------------------------------------------------------
// Latency
// -----------------------------------------------------------------------

/// An unreported look-ahead delay is its own defect: the host compensates
/// by the number this returns, so it has to be the number the signal is
/// actually delayed by. Measured as the position of an impulse small enough
/// that no gain reduction moves it.
#[test]
fn reported_latency_equals_the_delay_the_signal_actually_takes() {
    for (lookahead_ms, true_peak) in [
        (0.0_f32, 1.0_f32),
        (0.5, 1.0),
        (2.0, 1.0),
        (10.0, 1.0),
        (0.0, 0.0),
        (2.0, 0.0),
    ] {
        let mut engine = CrustEngine::new(SAMPLE_RATE);
        engine.set_param("true_peak", true_peak);
        engine.set_param("lookahead", lookahead_ms);
        engine.set_param("ceiling", -0.3);

        let reported = engine.latency_samples();

        let frames = 4_096;
        let mut left = vec![0.0_f32; frames];
        let mut right = vec![0.0_f32; frames];
        left[0] = 0.25;
        right[0] = 0.25;
        let (out_left, _) = render(&mut engine, &left, &right);

        let delivered = out_left
            .iter()
            .position(|sample| sample.abs() > 1e-6)
            .unwrap_or(usize::MAX);

        assert_eq!(
            delivered, reported,
            "look-ahead {lookahead_ms} ms (true peak {true_peak}) reports {reported} \
             samples of latency but delivers the impulse at {delivered}"
        );
        assert!(
            (out_left[delivered] - 0.25).abs() < 1e-4,
            "the probe impulse must pass unattenuated, got {}",
            out_left[delivered]
        );
    }
}
