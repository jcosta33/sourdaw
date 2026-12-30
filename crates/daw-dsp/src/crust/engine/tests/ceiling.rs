use super::support::{db, overdriven_programme, render, true_peak_of, SAMPLE_RATE};
use crate::crust::engine::CrustEngine;

// -----------------------------------------------------------------------
// The ceiling
// -----------------------------------------------------------------------

/// The whole product claim: whatever goes in, nothing comes out above the
/// ceiling. Asserted as a true-peak measurement, not a sample maximum,
/// because the ceiling is advertised in dBTP.
/// A non-finite sample from upstream must not reach the output.
///
/// The ceiling does not catch this by itself. A NaN is invisible to the
/// detector — `f32::max` and `>` both discard it — so the gain computer
/// applies unity and the delay line emits it verbatim. An infinity is
/// converted *into* a NaN by the limiter's own arithmetic:
/// `required_gain` is `ceiling / inf == 0.0`, and `inf * 0.0` is NaN.
///
/// This is the last device before the master output, so a NaN that survives
/// here survives to the speakers.
#[test]
fn a_non_finite_sample_from_upstream_never_reaches_the_output() {
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut engine = CrustEngine::new(SAMPLE_RATE);
        let mut left = vec![0.05_f32; 256];
        let mut right = vec![0.05_f32; 256];
        left[64] = bad;
        right[64] = bad;

        // Long enough to push the bad sample out past the look-ahead delay.
        for _ in 0..8 {
            engine.process_block(&mut left, &mut right);
        }

        let escaped = left
            .iter()
            .chain(right.iter())
            .filter(|s| !s.is_finite())
            .count();
        assert_eq!(
            escaped, 0,
            "{bad} reached the output {escaped} times — the master bus carries it \
             from here to the speakers, and nothing downstream removes it"
        );
    }
}

#[test]
fn output_never_exceeds_the_ceiling_on_material_that_clips_without_it() {
    let (left, right) = overdriven_programme(48_000);

    for ceiling_db in [-0.1_f32, -0.3, -1.0, -3.0] {
        let mut engine = CrustEngine::new(SAMPLE_RATE);
        engine.set_param("ceiling", ceiling_db);
        engine.set_param("lookahead", 2.0);
        engine.set_param("true_peak", 1.0);
        engine.set_param("gain", 6.0);

        let (out_left, out_right) = render(&mut engine, &left, &right);
        let measured = db(true_peak_of(&out_left, &out_right));

        assert!(
            measured <= ceiling_db + 0.05,
            "ceiling {ceiling_db:.1} dBTP breached: output measured {measured:.3} dBTP"
        );
    }
}

/// The other half of that claim: the input really would have breached it,
/// so the test above is measuring the limiter and not a quiet signal.
#[test]
fn the_same_programme_breaches_the_ceiling_when_the_device_is_bypassed() {
    let (left, right) = overdriven_programme(48_000);
    let mut engine = CrustEngine::new(SAMPLE_RATE);
    engine.set_param("ceiling", -0.3);
    engine.set_param("bypass", 1.0);

    let (out_left, out_right) = render(&mut engine, &left, &right);

    assert!(
        db(true_peak_of(&out_left, &out_right)) > 6.0,
        "the stimulus does not clip, so the ceiling guard proves nothing"
    );
}

/// The ceiling has to survive every routing mode, because M/S decode and a
/// multiband sum can each put a signal back over a ceiling its own stage
/// respected. This is what the final wideband stage is for.
#[test]
fn the_ceiling_holds_in_mid_side_and_multiband_modes() {
    let (left, right) = overdriven_programme(24_000);
    let ceiling_db = -1.0_f32;

    for (stereo_mode, multiband, label) in [
        (1.0_f32, 0.0_f32, "mid/side"),
        (0.0, 1.0, "3-band"),
        (0.0, 2.0, "5-band"),
        (1.0, 2.0, "mid/side 5-band"),
    ] {
        let mut engine = CrustEngine::new(SAMPLE_RATE);
        engine.set_param("ceiling", ceiling_db);
        engine.set_param("stereo_mode", stereo_mode);
        engine.set_param("multi_band", multiband);
        engine.set_param("lookahead", 3.0);

        let (out_left, out_right) = render(&mut engine, &left, &right);
        let measured = db(true_peak_of(&out_left, &out_right));

        assert!(
            measured <= ceiling_db + 0.05,
            "{label} breached {ceiling_db:.1} dBTP: measured {measured:.3} dBTP"
        );
    }
}

/// Saturation runs *before* the limiter precisely so that it cannot undo
/// it. Drive it hard and the ceiling must still hold.
#[test]
fn saturation_cannot_push_the_output_back_over_the_ceiling() {
    let (left, right) = overdriven_programme(24_000);
    let ceiling_db = -0.3_f32;
    let mut engine = CrustEngine::new(SAMPLE_RATE);
    engine.set_param("ceiling", ceiling_db);
    engine.set_param("sat_enabled", 1.0);
    engine.set_param("sat_algorithm", 4.0); // fold — the least polite curve
    engine.set_param("sat_drive", 18.0);
    engine.set_param("sat_mix", 100.0);

    let (out_left, out_right) = render(&mut engine, &left, &right);
    let measured = db(true_peak_of(&out_left, &out_right));

    assert!(
        measured <= ceiling_db + 0.05,
        "saturation breached {ceiling_db:.1} dBTP: measured {measured:.3} dBTP"
    );
}
