use super::support::{db, overdriven_programme, render, SAMPLE_RATE};
use crate::crust::engine::CrustEngine;

#[test]
fn loudness_reset_starts_fresh_quiet_history_without_resetting_another_engine() {
    let tone = |amplitude: f32, seconds: usize| -> Vec<f32> {
        (0..SAMPLE_RATE as usize * seconds)
            .map(|frame| {
                amplitude
                    * (2.0 * std::f32::consts::PI * 1_000.0 * frame as f32 / SAMPLE_RATE).sin()
            })
            .collect()
    };
    let mut reset = CrustEngine::new(SAMPLE_RATE);
    let mut control = CrustEngine::new(SAMPLE_RATE);
    for engine in [&mut reset, &mut control] {
        engine.set_param("lookahead", 5.0);
        engine.set_param("gain", 6.0);
        engine.set_param("ceiling", -6.0);
    }

    for amplitude in [0.8, 0.08, 0.008] {
        let input = tone(amplitude, 6);
        assert_eq!(
            render(&mut reset, &input, &input),
            render(&mut control, &input, &input)
        );
    }
    let before = reset.meters();
    assert!(
        before.lra > 1.0,
        "programme did not establish a loudness range"
    );
    let latency = reset.latency_samples();

    reset.set_param("reset_loudness", 1.0);

    let cleared = reset.meters();
    assert_eq!(cleared.lufs_integrated, -100.0);
    assert_eq!(cleared.lra, 0.0);
    assert_eq!(cleared.true_peak_max, before.true_peak_max);
    assert_eq!(cleared.lufs_momentary, before.lufs_momentary);
    assert_eq!(cleared.lufs_short_term, before.lufs_short_term);
    assert_eq!(reset.latency_samples(), latency);
    assert_eq!(control.meters().lufs_integrated, before.lufs_integrated);
    assert_eq!(control.meters().lra, before.lra);

    let quiet = tone(0.008, 4);
    assert_eq!(
        render(&mut reset, &quiet, &quiet),
        render(&mut control, &quiet, &quiet)
    );
    let fresh = reset.meters();
    assert!((fresh.lufs_integrated - fresh.lufs_short_term).abs() < 0.1);
    assert!(
        fresh.lra < 0.1,
        "steady quiet audio retained pre-reset range"
    );
    assert!(control.meters().lufs_integrated - fresh.lufs_integrated > 10.0);

    reset.set_param("reset_loudness", 1.0);
    reset.set_param("reset_loudness", 1.0);
    assert_eq!(reset.meters().lufs_integrated, -100.0);
    assert_eq!(reset.meters().lra, 0.0);
    render(&mut reset, &quiet, &quiet);
    assert!((reset.meters().lufs_integrated - fresh.lufs_integrated).abs() < 0.1);
}

#[test]
fn loudness_reset_preserves_active_processing_delay_and_bypass() {
    let mut reset = CrustEngine::new(SAMPLE_RATE);
    let mut control = CrustEngine::new(SAMPLE_RATE);
    for engine in [&mut reset, &mut control] {
        engine.set_param("lookahead", 5.0);
        engine.set_param("gain", 12.0);
        engine.set_param("ceiling", -6.0);
        engine.set_param("sat_enabled", 1.0);
        engine.set_param("sat_drive", 9.0);
        engine.set_param("sat_mix", 60.0);
        engine.set_param("sc_hpf_enabled", 1.0);
    }
    let (left, right) = overdriven_programme(12_288);
    assert_eq!(
        render(&mut reset, &left, &right),
        render(&mut control, &left, &right)
    );
    assert!(reset.meters().gr_db < -1.0);
    let latency = reset.latency_samples();
    assert!(latency > 0);

    reset.set_param("reset_loudness", 1.0);

    let processed = render(&mut reset, &left, &right);
    assert_eq!(processed, render(&mut control, &left, &right));
    assert_eq!(reset.latency_samples(), latency);
    for engine in [&mut reset, &mut control] {
        engine.set_param("bypass", 1.0);
    }
    reset.set_param("reset_loudness", 1.0);
    let bypassed = render(&mut reset, &left, &right);
    assert_eq!(bypassed, render(&mut control, &left, &right));
    let processed_peak = processed
        .0
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
    let bypassed_peak = bypassed
        .0
        .iter()
        .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
    assert!(bypassed_peak > processed_peak * 2.0);
    assert_eq!(reset.latency_samples(), latency);
}

// -----------------------------------------------------------------------
// Meters and modes
// -----------------------------------------------------------------------

/// The TP indicator earns its place in exactly the case the limiter cannot
/// cover: with true-peak detection switched off, the inter-sample content
/// the sample-domain detector never saw still shows up on the output meter.
/// It must light, and the panel's reset must clear it.
#[test]
fn the_true_peak_meter_flags_the_overshoot_a_sample_domain_detector_leaves() {
    let frames = 4_096;
    let signal: Vec<f32> = (0..frames)
        .map(|n| {
            let phase = 2.0 * std::f32::consts::PI * 12_000.0 * n as f32 / SAMPLE_RATE;
            (phase + std::f32::consts::FRAC_PI_4).sin()
        })
        .collect();

    let mut engine = CrustEngine::new(SAMPLE_RATE);
    engine.set_param("ceiling", -2.5);
    engine.set_param("true_peak", 0.0);
    render(&mut engine, &signal, &signal);

    let flagged = engine.meters();
    assert!(flagged.true_peak_exceeded);
    assert!(
        flagged.true_peak_max > -2.5,
        "held true peak read {:.2} dBTP, which is not an overshoot",
        flagged.true_peak_max
    );

    engine.reset_true_peak();

    let cleared = engine.meters();
    assert!(!cleared.true_peak_exceeded);
    assert_eq!(cleared.true_peak_max, -100.0);
}

/// Delta listening must hand back what the device removed. With the device
/// doing nothing, the difference is silence.
#[test]
fn delta_listen_returns_the_difference_and_not_the_programme() {
    let frames = 4_096;
    let signal: Vec<f32> = (0..frames)
        .map(|n| 0.2 * (2.0 * std::f32::consts::PI * 440.0 * n as f32 / SAMPLE_RATE).sin())
        .collect();

    let mut engine = CrustEngine::new(SAMPLE_RATE);
    engine.set_param("ceiling", -0.3);
    engine.set_param("delta_listen", 1.0);

    let (out_left, _) = render(&mut engine, &signal, &signal);
    let settled = out_left[2_048..]
        .iter()
        .fold(0.0_f32, |a, s| a.max(s.abs()));

    assert!(
        settled < 1e-4,
        "an idle limiter removed nothing, so delta must be silent; measured {settled:.5}"
    );
}

/// Unity gain exists so a bypass comparison is level-fair: it must remove
/// exactly the input gain, not approximately.
#[test]
fn unity_gain_removes_the_input_gain_it_was_given() {
    let frames = 2_048;
    let signal: Vec<f32> = (0..frames)
        .map(|n| 0.05 * (2.0 * std::f32::consts::PI * 440.0 * n as f32 / SAMPLE_RATE).sin())
        .collect();

    let mut engine = CrustEngine::new(SAMPLE_RATE);
    engine.set_param("gain", 12.0);
    engine.set_param("unity_gain", 1.0);
    let (trimmed, _) = render(&mut engine, &signal, &signal);

    let mut reference = CrustEngine::new(SAMPLE_RATE);
    let (untouched, _) = render(&mut reference, &signal, &signal);

    let trimmed_peak = trimmed[1_024..].iter().fold(0.0_f32, |a, s| a.max(s.abs()));
    let reference_peak = untouched[1_024..]
        .iter()
        .fold(0.0_f32, |a, s| a.max(s.abs()));

    assert!(
        (db(trimmed_peak) - db(reference_peak)).abs() < 0.05,
        "unity gain left {:.3} dB of the 12 dB push in place",
        db(trimmed_peak) - db(reference_peak)
    );
}
