use daw_dsp::grinder::engine::GrinderEngine;
use daw_dsp::grinder::pedals::OverdrivePedal;
use std::f32::consts::PI;

fn pedal(rate: f32, enabled: bool) -> OverdrivePedal {
    let mut pedal = OverdrivePedal::new(rate);
    for (key, value) in [
        ("drive", 2.2),
        ("tone", 4.6),
        ("level", 5.6),
        ("enabled", if enabled { 1.0 } else { 0.0 }),
    ] {
        pedal.set_param(key, value);
    }
    pedal
}

fn assert_zero(pedal: &mut OverdrivePedal, frames: usize, rate: f32, label: &str) {
    for frame in 0..frames {
        let output = pedal.process_sample(0.0);
        assert_eq!(output, 0.0, "{rate} Hz {label}, frame {frame}");
    }
}

#[test]
fn enabled_overdrive_preserves_digital_silence_across_state_changes() {
    for rate in [44_100.0, 48_000.0, 96_000.0] {
        let mut effect = pedal(rate, true);
        assert_zero(&mut effect, 128, rate, "fresh");
        assert_zero(&mut effect, rate as usize, rate, "settled");
        effect.reset();
        assert_zero(&mut effect, 128, rate, "reset");
        for (key, value) in [("drive", 7.0), ("tone", 8.0), ("level", 8.0)] {
            effect.set_param(key, value);
            assert_zero(&mut effect, 128, rate, key);
        }
        effect.set_param("enabled", 0.0);
        assert_zero(&mut effect, 128, rate, "disabled");
        effect.set_param("enabled", 1.0);
        assert_zero(&mut effect, 128, rate, "reenabled");
    }
}

fn engine(rate: f32, prefix: &str, enabled: bool) -> GrinderEngine {
    let mut engine = GrinderEngine::new(rate);
    for (key, value) in [
        ("Drive", 2.2),
        ("Tone", 4.6),
        ("Level", 5.6),
        ("Enabled", if enabled { 1.0 } else { 0.0 }),
    ] {
        engine.set_param(&format!("{prefix}Overdrive{key}"), value);
    }
    engine
}

fn zero_block(engine: &mut GrinderEngine) -> ([f32; 128], [f32; 128]) {
    let mut left = [0.0; 128];
    let mut right = [0.0; 128];
    engine.process_block(&mut left, &mut right);
    (left, right)
}

#[test]
fn both_overdrive_positions_stay_at_disabled_engine_silence_floor() {
    for rate in [44_100.0, 48_000.0, 96_000.0] {
        for prefix in ["pre", "post"] {
            let mut on = engine(rate, prefix, true);
            let mut off = engine(rate, prefix, false);
            for block in 0..375 {
                if block == 100 {
                    on.reset();
                    off.reset();
                }
                if block == 150 {
                    for (key, value) in [("Drive", 7.0), ("Tone", 8.0)] {
                        let name = format!("{prefix}Overdrive{key}");
                        on.set_param(&name, value);
                        off.set_param(&name, value);
                    }
                }
                if block == 200 {
                    on.set_param(&format!("{prefix}OverdriveEnabled"), 0.0);
                }
                if block == 201 {
                    on.set_param(&format!("{prefix}OverdriveEnabled"), 1.0);
                }
                let (on_l, on_r) = zero_block(&mut on);
                let (off_l, off_r) = zero_block(&mut off);
                for (actual, reference) in on_l.iter().zip(off_l).chain(on_r.iter().zip(off_r)) {
                    assert!(actual.is_finite() && reference.is_finite());
                    assert!(
                        (actual - reference).abs() <= 1.0e-7,
                        "{rate} {prefix} block {block}: on={actual}, off={reference}"
                    );
                }
            }
        }
    }
}

fn report_window(samples: &[f32], rate: f32, start: usize, end: usize) -> (f32, f64, f64, f64) {
    let mut peak = 0.0_f32;
    let mut energy = 0.0_f64;
    let mut sine = 0.0_f64;
    let mut cosine = 0.0_f64;
    for (frame, &output) in samples.iter().enumerate().take(end).skip(start) {
        let phase = 2.0 * std::f64::consts::PI * 196.0 * frame as f64 / rate as f64;
        peak = peak.max(output.abs());
        energy += (output as f64).powi(2);
        sine += output as f64 * phase.sin();
        cosine += output as f64 * phase.cos();
    }
    let count = (end - start) as f64;
    (
        peak,
        (energy / count).sqrt(),
        2.0 * sine / count,
        2.0 * cosine / count,
    )
}

#[test]
fn driven_and_disabled_overdrive_controls_are_observable() {
    for rate in [44_100.0, 48_000.0, 96_000.0] {
        for amplitude in [0.02_f32, 0.5] {
            let mut on = pedal(rate, true);
            let mut unchanged_tone = pedal(rate, true);
            let mut off = pedal(rate, false);
            let mut edit_changed_output = false;
            let mut output_samples = Vec::with_capacity(rate as usize);
            let mut difference = 0.0_f32;
            for frame in 0..rate as usize {
                if frame == rate as usize / 2 {
                    on.set_param("tone", 8.0);
                }
                let input = amplitude * (2.0 * PI * 196.0 * frame as f32 / rate).sin();
                let output = on.process_sample(input);
                let unchanged_output = unchanged_tone.process_sample(input);
                assert!(output.is_finite() && unchanged_output.is_finite());
                if frame < rate as usize / 2 {
                    assert_eq!(
                        output, unchanged_output,
                        "{rate} Hz input={amplitude} frame={frame}"
                    );
                } else if frame < rate as usize / 2 + 128 && output != unchanged_output {
                    edit_changed_output = true;
                }
                assert_eq!(off.process_sample(input), input);
                output_samples.push(output);
                if frame >= rate as usize / 4 {
                    difference = difference.max((output - input).abs());
                }
            }
            let before = report_window(&output_samples, rate, rate as usize / 4, rate as usize / 2);
            let edit = report_window(
                &output_samples,
                rate,
                rate as usize / 2,
                rate as usize / 2 + 128,
            );
            let after = report_window(&output_samples, rate, 3 * rate as usize / 4, rate as usize);
            assert!(before.0 > 0.0 && after.0 > 0.0 && difference > 1.0e-5);
            assert!(
                edit_changed_output,
                "tone edit produced no change at {rate} Hz input={amplitude}"
            );
            println!("rate={rate} input={amplitude} before={before:?} edit={edit:?} after={after:?} (peak, rms, sine, cosine)");
        }
    }
}
