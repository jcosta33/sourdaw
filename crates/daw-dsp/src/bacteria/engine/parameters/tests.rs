use super::super::super::crossover::FIR_DELAY;
use super::super::test_support::{noise_block, rms, ROUTING_PARALLEL, SAMPLE_RATE};
use super::super::*;
use super::*;
use std::f32::consts::PI;

/// The parameter id `BACTERIA_DESCRIPTOR` advertises for per-band gain.
///
/// Mirrored here as a literal because a Rust crate cannot read the
/// TypeScript descriptor. `descriptorEngineParamWeld.spec.ts` is what keeps
/// the two in step mechanically; this constant is what makes the engine
/// side of the contract measurable.
const DESCRIPTOR_BAND_GAIN_ID: &str = "gain";

/// The descriptor declares per-band gain in dB over -24..+24 and marks it
/// automatable, so a lane drawn at -12 dB has to arrive as -12 dB of
/// attenuation — not merely as "some change".
///
/// The descriptor advertised `bandGain`; the engine's arm is `gain`, and
/// `BandChain::set_param`'s catch-all hands an unknown name to every
/// sub-processor, each of which also ignores it. So the write returned
/// successfully, changed nothing, and the drawn curve still persisted into
/// the project file.
#[test]
fn descriptor_band_gain_id_attenuates_by_the_declared_db() {
    let block = 8192usize;
    let mut seed = 19u32;
    let input_l = noise_block(block, &mut seed);
    let input_r = noise_block(block, &mut seed);

    let mut unity = BacteriaEngine::new(48_000.0);
    let mut unity_l = input_l.clone();
    let mut unity_r = input_r.clone();
    unity.process_block(&mut unity_l, &mut unity_r);

    let mut attenuated = BacteriaEngine::new(48_000.0);
    attenuated.set_param(DESCRIPTOR_BAND_GAIN_ID, -12.0);
    let mut att_l = input_l.clone();
    let mut att_r = input_r.clone();
    attenuated.process_block(&mut att_l, &mut att_r);

    // Skip the 5 ms gain smoother (240 samples at 48 kHz) and the
    // crossover warmup; measure where the target has been reached.
    let tail = 2048..block;
    let ratio = rms(&att_l[tail.clone()]) / rms(&unity_l[tail]);
    let expected = 10.0_f32.powf(-12.0 / 20.0);

    assert!(
        (ratio - expected).abs() < 0.01,
        "-12 dB on `{DESCRIPTOR_BAND_GAIN_ID}` must scale the band by {expected:.4}x, got {ratio:.4}x"
    );
}

/// bandCount must reach the crossover: with 2 bands engaged, the high band
/// receives signal (band_levels[1] rises above zero for broadband input).
#[test]
fn band_count_param_engages_multiband_split() {
    let mut engine = BacteriaEngine::new(48_000.0);
    engine.set_param("globalRouting", ROUTING_PARALLEL);
    engine.set_param("crossoverFreq1", 1000.0);
    engine.set_param("bandCount", 2.0);

    let mut seed = 42u32;
    let mut left = noise_block(2048, &mut seed);
    let mut right = noise_block(2048, &mut seed);
    engine.process_block(&mut left, &mut right);

    assert!(
        engine.band_levels()[1] > 0.0,
        "band 1 received no signal — multiband not engaged: {:?}",
        engine.band_levels()
    );
}

/// Signal-in/signal-out: a 2-band split with the high band muted must
/// produce measurably different output from a 1-band passthrough of the
/// same input. Pre-fix, bandCount is swallowed by the band-prefix guard,
/// both engines run single-band, and the outputs are identical.
#[test]
fn two_band_split_differs_from_one_band_output() {
    let block = 4096usize;
    let mut seed = 7u32;
    let input_l = noise_block(block, &mut seed);
    let input_r = noise_block(block, &mut seed);

    // Engine A: default single band.
    let mut engine_a = BacteriaEngine::new(48_000.0);
    let mut a_l = input_l.clone();
    let mut a_r = input_r.clone();
    engine_a.process_block(&mut a_l, &mut a_r);

    // Engine B: two bands, high band muted -> highs must disappear.
    let mut engine_b = BacteriaEngine::new(48_000.0);
    engine_b.set_param("globalRouting", ROUTING_PARALLEL);
    engine_b.set_param("crossoverFreq1", 1000.0);
    engine_b.set_param("bandCount", 2.0);
    engine_b.set_param("band1_mute", 1.0);
    let mut b_l = input_l.clone();
    let mut b_r = input_r.clone();
    engine_b.process_block(&mut b_l, &mut b_r);

    // Compare over the settled tail (skip crossover/LR4 warmup).
    let tail = 1024..block;
    let diff: Vec<f32> = a_l[tail.clone()]
        .iter()
        .zip(b_l[tail.clone()].iter())
        .map(|(a, b)| a - b)
        .collect();
    let diff_rms = rms(&diff);
    let input_rms = rms(&input_l[tail]);
    assert!(
        diff_rms > 0.25 * input_rms,
        "2-band (high muted) output matches 1-band output — bandCount did not engage: diff_rms={diff_rms} input_rms={input_rms}"
    );
}

// ---- crossover ordering ---------------------------------------------

/// The corners feed a cascade — corner `i` splits what corner `i-1` passed
/// upward — so an inverted pair does not make an unusual split, it makes a
/// broken one: the band between them low-passes a higher high-pass and
/// carries nothing, while its content stays folded into a neighbour and
/// the panel goes on displaying the corners the user asked for.
///
/// Every write order is checked, because this setter is the path a
/// preset load and an automation lane take as well as a knob drag.
#[test]
fn crossover_corners_stay_ordered_however_they_are_written() {
    let writes = [
        // A single corner dragged above the ones over it.
        vec![("crossoverFreq1", 15_000.0_f32)],
        // And below the ones under it.
        vec![("crossoverFreq5", 30.0_f32)],
        // A pair inverted against each other, both orders.
        vec![("crossoverFreq2", 9_000.0), ("crossoverFreq3", 300.0)],
        vec![("crossoverFreq3", 300.0), ("crossoverFreq2", 9_000.0)],
        // The whole set written backwards.
        vec![
            ("crossoverFreq1", 12_000.0),
            ("crossoverFreq2", 6_000.0),
            ("crossoverFreq3", 2_500.0),
            ("crossoverFreq4", 800.0),
            ("crossoverFreq5", 200.0),
        ],
    ];

    for sequence in writes {
        let mut engine = BacteriaEngine::new(SAMPLE_RATE);
        engine.set_param("bandCount", 6.0);
        for (name, value) in &sequence {
            engine.set_param(name, *value);
        }

        let corners = engine.crossover_freqs;
        assert!(
            corners.windows(2).all(|pair| pair[0] <= pair[1]),
            "{sequence:?} left the corners inverted: {corners:?}"
        );

        // The value written last is the one the caller most recently
        // asked for, so it is the one that must survive intact.
        let (last_name, last_value) = sequence.last().expect("sequence is not empty");
        let index = last_name["crossoverFreq".len()..]
            .parse::<usize>()
            .expect("crossover name carries its index")
            - 1;
        assert_eq!(
            corners[index], *last_value,
            "{last_name} was written as {last_value} and stored as {}",
            corners[index]
        );
    }
}

/// Ordering is restored by yielding the neighbours rather than clamping
/// the value just written, and this is why: corners reach the engine one
/// at a time in descriptor order, so a preset moving the whole set
/// *downward* would have every corner blocked by the old, higher one below
/// it and land nowhere near what it asked for.
#[test]
fn a_preset_lowering_every_corner_lands_on_the_values_it_asked_for() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("bandCount", 6.0);

    let wanted = [80.0_f32, 300.0, 900.0, 2_000.0, 4_500.0];
    for (index, value) in wanted.iter().enumerate() {
        engine.set_param(&format!("crossoverFreq{}", index + 1), *value);
    }

    assert_eq!(
        engine.crossover_freqs, wanted,
        "an ascending write of a lower corner set was blocked by the old corners"
    );
}

/// Corners are also held inside the range the descriptor declares, since
/// `CrossoverEngine::set_bands` clamps on the way into the biquads and a
/// stored corner outside it would disagree with the filter it configured.
#[test]
fn crossover_corners_are_held_inside_the_declared_range() {
    let mut engine = BacteriaEngine::new(SAMPLE_RATE);
    engine.set_param("crossoverFreq1", -5_000.0);
    assert_eq!(engine.crossover_freqs[0], MIN_CROSSOVER_HZ);

    engine.set_param("crossoverFreq5", 96_000.0);
    assert_eq!(engine.crossover_freqs[4], MAX_CROSSOVER_HZ);
}

// ── Crossover slope and mode must change the sound (#2400) ─────────────

/// Render the low band alone (band 1 muted) at 2 kHz through a 1 kHz
/// split and return the output RMS. All effect stages are off, so the
/// figure is the crossover's own response.
fn low_band_rms_at_two_khz(slope: f32) -> f32 {
    let mut engine = BacteriaEngine::new(48_000.0);
    engine.set_param("globalRouting", ROUTING_PARALLEL);
    engine.set_param("bandCount", 2.0);
    engine.set_param("crossoverFreq1", 1000.0);
    engine.set_param("band1_mute", 1.0);
    engine.set_param("crossoverSlope", slope);

    let mut left = [0.0_f32; 128];
    let mut right = [0.0_f32; 128];
    let total_blocks = 48_000 * 3 / 5 / 128; // 0.6 s: settle, then measure
    let measure_from_block = 48_000 / 5 / 128;
    let mut energy = 0.0_f64;
    let mut count = 0_usize;
    for block in 0..total_blocks {
        left.fill(0.0);
        right.fill(0.0);
        for (j, slot) in left.iter_mut().enumerate() {
            let n = (block * 128 + j) as f32;
            *slot = (2.0 * PI * 2000.0 * n / 48_000.0).sin();
        }
        right.copy_from_slice(&left);
        engine.process_block(&mut left, &mut right);
        if block >= measure_from_block {
            energy += left.iter().map(|s| (*s as f64) * (*s as f64)).sum::<f64>();
            count += left.len();
        }
    }
    (energy / count.max(1) as f64).sqrt() as f32
}

/// The shipped defect stored `crossoverSlope` without acting on it: every
/// chip rendered the same LR4 split. The chips must select genuinely
/// different rolloffs, ordered by their declared dB per octave.
#[test]
fn crossover_slope_chips_change_the_actual_split() {
    let flat = low_band_rms_at_two_khz(0.0);
    let medium = low_band_rms_at_two_khz(1.0);
    let steep = low_band_rms_at_two_khz(3.0);

    assert!(
        medium < flat * 0.3 && flat > 0.0,
        "the 24 dB chip must roll off harder than the 12 dB chip              (rms {medium} against {flat})"
    );
    assert!(
        steep < medium * 0.3,
        "the 48 dB chip must roll off harder than the 24 dB chip              (rms {steep} against {medium})"
    );
    assert!(
        flat > 1e-4,
        "fixture: the 12 dB split must pass content ({flat})"
    );
}

/// Linear-phase mode must report its delay to the host and actually
/// deliver it: the summed-band impulse response sits at the reported
/// sample, not at zero.
#[test]
fn linear_phase_mode_reports_and_delivers_its_latency() {
    let mut engine = BacteriaEngine::new(48_000.0);
    engine.set_param("globalRouting", ROUTING_PARALLEL);
    engine.set_param("bandCount", 2.0);
    engine.set_param("crossoverFreq1", 1000.0);
    assert_eq!(engine.latency_samples(), 0, "minimum phase reports none");

    engine.set_param("crossoverMode", 1.0);
    assert_eq!(
        engine.latency_samples(),
        FIR_DELAY as u32,
        "one active point must report FIR_DELAY samples"
    );

    let mut left = [0.0_f32; 128];
    let mut right = [0.0_f32; 128];
    left[0] = 1.0;
    right[0] = 1.0;
    engine.process_block(&mut left, &mut right);
    // The device output (dry tap included) carries the impulse at the
    // reported delay.
    let peak = left
        .iter()
        .enumerate()
        .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
        .map(|(index, _)| index)
        .unwrap();
    assert_eq!(
        peak, FIR_DELAY,
        "the impulse must leave at the reported delay, found at {peak}"
    );
    assert!(
        left[..FIR_DELAY].iter().all(|s| s.abs() < 1e-4),
        "no output may appear before the reported delay"
    );

    engine.set_param("crossoverMode", 0.0);
    assert_eq!(
        engine.latency_samples(),
        0,
        "returning to minimum phase must drop the report"
    );
}

#[test]
fn linear_crossover_revision_is_not_a_mutable_parameter() {
    let mut changed = BacteriaEngine::new(48_000.0);
    let mut untouched = BacteriaEngine::new(48_000.0);
    let mut corrected =
        BacteriaEngine::with_linear_revision(48_000.0, LinearCrossoverRevision::Corrected);
    for engine in [&mut changed, &mut untouched, &mut corrected] {
        engine.set_param("bandCount", 2.0);
        engine.set_param("crossoverFreq1", 19_726.0);
        engine.set_param("crossoverMode", 1.0);
        engine.set_param("globalRouting", 1.0);
        engine.set_param("band0_solo", 1.0);
    }
    changed.set_param("linearCrossoverRevision", 2.0);
    let mut left = [0.0_f32; 512];
    for (frame, sample) in left.iter_mut().enumerate() {
        *sample = 0.75 * (2.0 * PI * 1000.0 * frame as f32 / 48_000.0).sin();
    }
    let mut right = left;
    let mut untouched_left = left;
    let mut untouched_right = right;
    let mut corrected_left = left;
    let mut corrected_right = right;
    changed.process_block(&mut left, &mut right);
    untouched.process_block(&mut untouched_left, &mut untouched_right);
    corrected.process_block(&mut corrected_left, &mut corrected_right);
    assert_eq!(left, untouched_left);
    assert_eq!(right, untouched_right);
    assert!(corrected_left.iter().any(|sample| sample.abs() > 0.01));
    assert!(left
        .iter()
        .zip(corrected_left)
        .any(|(legacy, corrected)| (legacy - corrected).abs() > 0.01));
}
