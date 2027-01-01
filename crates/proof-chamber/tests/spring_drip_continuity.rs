use proof_chamber::ProofChamberInstance;

const BLOCK: usize = 128;

fn impulse_right(rate: f32, predelay: f32, mix: f32, amplitude: f32) -> Vec<f32> {
    let mut engine = ProofChamberInstance::new(rate);
    engine.set_param("algorithm", 3.0);
    engine.set_param("mix", mix);
    engine.set_param("predelay", predelay);
    let silence = [0.0; BLOCK];
    for _ in 0..400 {
        engine.process(&silence, &silence, BLOCK as u32);
    }
    let mut output = Vec::new();
    for block in 0..((rate * 0.13) as usize / BLOCK + 1) {
        let mut input = silence;
        if block == 0 {
            input[0] = amplitude;
        }
        engine.process(&input, &input, BLOCK as u32);
        let right = engine.get_right_ptr();
        // SAFETY: get_right_ptr returns BLOCK initialized samples, valid until the next process call.
        let right = unsafe { std::slice::from_raw_parts(right, BLOCK) };
        output.extend_from_slice(right);
    }
    output
}

#[test]
fn spring_preserves_predelayed_impulse_accent_and_dry_path() {
    for rate in [44_100.0_f32, 48_000.0] {
        for predelay in [15.0_f32, 100.0] {
            let output = impulse_right(rate, predelay, 1.0, 1.0);
            let quiet = impulse_right(rate, predelay, 1.0, 0.0001);
            let onset = (rate * predelay / 1000.0) as usize;
            assert!(output.iter().chain(&quiet).all(|sample| sample.is_finite()));
            // The smoothed mix leaves a tiny dry residue at the input frame.
            assert!(output[0].abs() < 0.0001);
            assert!(quiet[0].abs() < 0.0001 * 0.0001);
            assert!(output[1..onset]
                .iter()
                .chain(&quiet[1..onset])
                .all(|sample| *sample == 0.0));
            for (normal, small) in output[onset..onset + (rate * 0.01) as usize]
                .iter()
                .zip(&quiet[onset..onset + (rate * 0.01) as usize])
            {
                assert!((small - normal * 0.0001).abs() < 1e-7);
            }
            assert!(
                output[onset].abs() > 0.0001,
                "missing accent at {rate} Hz, {predelay} ms"
            );
            let peak = output[onset..onset + (rate * 0.01) as usize]
                .iter()
                .map(|sample| sample.abs())
                .fold(0.0_f32, f32::max);
            assert!(peak > 0.12 && peak < 0.35, "unexpected accent peak {peak}");
        }
        let dry = impulse_right(rate, 15.0, 0.0, 1.0);
        assert!((dry[0] - 1.0).abs() < 0.0001);
        assert!(dry[1..].iter().all(|sample| sample.abs() < 0.0001));
    }
}

#[test]
fn spring_retriggers_after_silence_and_reset_matches_fresh() {
    for rate in [44_100.0_f32, 48_000.0] {
        let mut engine = ProofChamberInstance::new(rate);
        engine.set_param("algorithm", 3.0);
        engine.set_param("mix", 1.0);
        engine.set_param("predelay", 15.0);
        let silence = [0.0; BLOCK];
        for _ in 0..400 {
            engine.process(&silence, &silence, BLOCK as u32);
        }
        let mut peaks = Vec::new();
        for _ in 0..2 {
            let mut impulse = silence;
            impulse[0] = 1.0;
            let mut peak = 0.0_f32;
            for block in 0..40 {
                let input = if block == 0 { &impulse } else { &silence };
                engine.process(input, input, BLOCK as u32);
                let right = engine.get_right_ptr();
                // SAFETY: get_right_ptr returns BLOCK initialized samples, valid until the next process call.
                let right = unsafe { std::slice::from_raw_parts(right, BLOCK) };
                for sample in right {
                    peak = peak.max(sample.abs());
                }
            }
            peaks.push(peak);
            if peaks.len() == 1 {
                for _ in 0..400 {
                    engine.process(&silence, &silence, BLOCK as u32);
                }
            }
        }
        assert!(
            peaks[0] > 0.12 && peaks[1] > peaks[0] * 0.8,
            "missing retrigger: {peaks:?}"
        );
        let mut impulse = silence;
        impulse[0] = 1.0;
        engine.process(&impulse, &impulse, BLOCK as u32);
        let mut active_peak = 0.0_f32;
        for _ in 0..((rate * 0.016) as usize / BLOCK + 1) {
            engine.process(&silence, &silence, BLOCK as u32);
            let right = engine.get_right_ptr();
            // SAFETY: get_right_ptr returns BLOCK initialized samples, valid until the next process call.
            let right = unsafe { std::slice::from_raw_parts(right, BLOCK) };
            for sample in right {
                active_peak = active_peak.max(sample.abs());
            }
        }
        assert!(active_peak > 0.01);
        engine.reset();
        engine.set_param("mix", 1.0);
        engine.set_param("predelay", 15.0);
        let mut fresh = ProofChamberInstance::new(rate);
        fresh.set_param("algorithm", 3.0);
        fresh.set_param("mix", 1.0);
        fresh.set_param("predelay", 15.0);
        let mut impulse = silence;
        impulse[0] = 1.0;
        for block in 0..45 {
            let input = if block == 5 { &impulse } else { &silence };
            engine.process(input, input, BLOCK as u32);
            fresh.process(input, input, BLOCK as u32);
            let actual = engine.get_right_ptr();
            let expected = fresh.get_right_ptr();
            // SAFETY: get_right_ptr returns BLOCK initialized samples, valid until engine's next process call.
            let actual = unsafe { std::slice::from_raw_parts(actual, BLOCK) };
            // SAFETY: get_right_ptr returns BLOCK initialized samples, valid until fresh's next process call.
            let expected = unsafe { std::slice::from_raw_parts(expected, BLOCK) };
            for (actual, expected) in actual.iter().zip(expected) {
                assert_eq!(actual, expected);
            }
        }
    }
}

#[test]
fn spring_sustained_tones_have_no_large_wet_steps() {
    let mut measurements = Vec::new();
    for rate in [44_100.0_f32, 48_000.0] {
        for predelay in [15.0, 100.0] {
            let mut engine = ProofChamberInstance::new(rate);
            engine.set_param("algorithm", 3.0);
            engine.set_param("mix", 1.0);
            engine.set_param("predelay", predelay);
            let silence = [0.0; BLOCK];
            for _ in 0..400 {
                engine.process(&silence, &silence, BLOCK as u32);
            }
            let mut left_output = Vec::new();
            let mut right_output = Vec::new();
            let mut mono_output = Vec::new();
            let frames = (rate * 4.0) as usize;
            for start in (0..frames).step_by(BLOCK) {
                let input = std::array::from_fn::<_, BLOCK, _>(|i| {
                    let time = (start + i) as f64 / f64::from(rate);
                    (0.25 * (std::f64::consts::TAU * 197.0 * time).sin()
                        + 0.125 * (std::f64::consts::TAU * 269.0 * time + 0.43).sin())
                        as f32
                });
                let left = engine.process(&input, &input, BLOCK as u32);
                let right = engine.get_right_ptr();
                // SAFETY: process returns BLOCK initialized samples, valid until the next process call.
                let left = unsafe { std::slice::from_raw_parts(left, BLOCK) };
                // SAFETY: get_right_ptr returns BLOCK initialized samples, valid until the next process call.
                let right = unsafe { std::slice::from_raw_parts(right, BLOCK) };
                for (&left_sample, &right_sample) in left.iter().zip(right) {
                    assert!(left_sample.is_finite() && right_sample.is_finite());
                    left_output.push(left_sample);
                    right_output.push(right_sample);
                    mono_output.push((left_sample + right_sample) * 0.5);
                }
            }
            let start = (rate * 0.2) as usize;
            let end = (rate * 3.9) as usize;
            for (channel, output) in [
                ("left", &left_output),
                ("right", &right_output),
                ("mono", &mono_output),
            ] {
                let window = &output[start..end];
                let peak = window
                    .windows(3)
                    .map(|w| (w[2] - 2.0 * w[1] + w[0]).abs())
                    .fold(0.0_f32, f32::max);
                let rms = (window
                    .iter()
                    .map(|sample| f64::from(*sample).powi(2))
                    .sum::<f64>()
                    / window.len() as f64)
                    .sqrt();
                measurements.push((rate, predelay, channel, peak, rms));
            }
        }
    }
    assert!(
        measurements
            .iter()
            .all(|(_, _, channel, peak, rms)| *peak < 0.010 && (*channel == "mono" || *rms > 0.08)),
        "peak second differences and RMS: {measurements:?}"
    );
}
