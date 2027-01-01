use super::{TruePeakLimiter, TRUE_PEAK_GROUP_DELAY};

const SAMPLE_RATE: f32 = 48_000.0;

/// The alignment claim, at the one stage that makes it — no safety stage
/// behind it to hide a mistake.
///
/// An isolated burst on a near-silent bed is the case a look-ahead window
/// gets wrong: between bursts the required gain is unity, so the gain has to
/// arrive exactly as the burst leaves the delay line. A window that does not
/// span `D - G + 1` computes the gain from a peak in the wrong place and the
/// burst walks straight through at full level. Sustained over-ceiling
/// material would pass either way, which is why this bed is quiet.
#[test]
fn an_isolated_burst_is_limited_at_the_moment_it_leaves_the_delay_line() {
    const BURST_AT: usize = 3_000;
    let ceiling_db = -1.0_f32;
    let ceiling = 10.0_f32.powf(ceiling_db / 20.0);

    let mut limiter = TruePeakLimiter::new(SAMPLE_RATE);
    limiter.set_true_peak(true);
    limiter.set_ceiling_db(ceiling_db);
    limiter.set_lookahead_ms(2.0);
    limiter.set_release_auto(false);
    // A fast release on purpose. With a slow one the gain is still deeply
    // reduced 90 samples after the detector saw the burst, so a misaligned
    // window is masked by inertia rather than caught. At 5 ms the gain is
    // most of the way back before the burst emerges, and only a window that
    // actually holds the peak across the delay keeps the ceiling.
    limiter.set_release_ms(5.0);

    let mut worst = 0.0_f32;
    for n in 0..8_000 {
        let bed = 0.02 * (2.0 * std::f32::consts::PI * 220.0 * n as f32 / SAMPLE_RATE).sin();
        let burst = if (BURST_AT..BURST_AT + 12).contains(&n) {
            3.0
        } else {
            0.0
        };
        let (left, right) = limiter.process_sample(bed + burst, bed + burst);
        worst = worst.max(left.abs()).max(right.abs());
    }

    assert!(
        worst <= ceiling * 1.001,
        "the burst left the delay line at {worst:.4} against a ceiling of {ceiling:.4} — \
         the look-ahead window is not covering the sample it is protecting"
    );
}

#[test]
fn look_ahead_is_raised_to_the_detector_group_delay_when_true_peak_is_on() {
    let mut limiter = TruePeakLimiter::new(SAMPLE_RATE);
    limiter.set_true_peak(true);
    limiter.set_lookahead_ms(0.0);

    assert_eq!(limiter.latency_samples(), TRUE_PEAK_GROUP_DELAY);
}

#[test]
fn sample_peak_mode_can_run_with_no_delay_at_all() {
    let mut limiter = TruePeakLimiter::new(SAMPLE_RATE);
    limiter.set_true_peak(false);
    limiter.set_lookahead_ms(0.0);

    assert_eq!(limiter.latency_samples(), 0);
}

/// The attack cannot outrun the ramp budget `D - G`, because a ramp that
/// finished after the peak emerged would breach the ceiling.
#[test]
fn attack_is_clamped_to_the_look_ahead_ramp_budget() {
    let mut limiter = TruePeakLimiter::new(SAMPLE_RATE);
    limiter.set_true_peak(true);
    limiter.set_lookahead_ms(1.0); // 48 samples
    limiter.set_attack_ms(100.0); // would be 4800 samples

    assert_eq!(limiter.attack_samples(), 48 - TRUE_PEAK_GROUP_DELAY);
}

/// Shortening the look-ahead must re-clamp an attack that was legal at the
/// longer setting. Without this the ramp budget silently goes negative.
#[test]
fn shortening_the_look_ahead_re_clamps_a_previously_legal_attack() {
    let mut limiter = TruePeakLimiter::new(SAMPLE_RATE);
    limiter.set_lookahead_ms(5.0);
    limiter.set_attack_ms(2.0);
    assert_eq!(limiter.attack_samples(), 96);

    limiter.set_lookahead_ms(1.0);

    assert_eq!(limiter.attack_samples(), 48 - TRUE_PEAK_GROUP_DELAY);
}

#[test]
fn attack_ramp_matches_panel_fixtures() {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Case {
        sample_rate: f32,
        lookahead: f32,
        true_peak: bool,
        attack: f32,
        samples: usize,
    }

    let cases: Vec<Case> = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/crust_attack_ramp.json"
    )))
    .expect("valid attack ramp fixtures");

    for case in cases {
        let mut limiter = TruePeakLimiter::new(case.sample_rate);
        limiter.set_true_peak(case.true_peak);
        limiter.set_lookahead_ms(case.lookahead);
        limiter.set_attack_ms(case.attack);

        assert_eq!(limiter.attack_samples(), case.samples);
    }
}
