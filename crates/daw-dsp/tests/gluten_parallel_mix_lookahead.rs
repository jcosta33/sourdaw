//! Gluten's parallel mix keeps the dry and compressed paths aligned under lookahead.

use daw_dsp::gluten::engine::GlutenEngine;

const SAMPLE_RATE: f32 = 48_000.0;
const LOOKAHEAD_MS: f32 = 10.0;
const DELAY: usize = 480;
const PRE_ROLL: usize = 24_000;
const TRANSIENT: usize = 4_096;
const BLOCK: usize = 128;
const TOLERANCE: f32 = 3e-5;

fn input(frame: usize) -> (f32, f32) {
    if !(PRE_ROLL..PRE_ROLL + TRANSIENT).contains(&frame) {
        return (0.0, 0.0);
    }

    let t = (frame - PRE_ROLL) as f32 / SAMPLE_RATE;
    let phase = std::f32::consts::TAU * t;
    ((phase * 1_000.0).cos() * 0.7, (phase * 713.0).cos() * -0.4)
}

fn render(mix: f32, stimulus: impl Fn(usize) -> (f32, f32)) -> Vec<(f32, f32)> {
    let mut engine = GlutenEngine::new(SAMPLE_RATE);
    engine.set_param("threshold", -30.0);
    engine.set_param("ratio", 8.0);
    engine.set_param("attack", 1.0);
    engine.set_param("makeup", 0.0);
    engine.set_param("lookahead", LOOKAHEAD_MS);
    engine.set_param("mix", mix);

    let frames = PRE_ROLL + TRANSIENT + DELAY + BLOCK;
    let mut output = Vec::with_capacity(frames);
    for start in (0..frames).step_by(BLOCK) {
        let count = BLOCK.min(frames - start);
        let mut left = [0.0; BLOCK];
        let mut right = [0.0; BLOCK];
        for n in 0..count {
            (left[n], right[n]) = stimulus(start + n);
        }
        engine.process_block(&mut left[..count], &mut right[..count]);
        output.extend((0..count).map(|n| (left[n], right[n])));
    }
    output
}

#[test]
fn parallel_mix_blends_sample_aligned_dry_and_compressed_stereo_with_lookahead() {
    let dry = render(0.0, input);
    let half = render(0.5, input);
    let wet = render(1.0, input);
    let onset = PRE_ROLL + DELAY;

    for channel in 0..2 {
        let sample = |pair: (f32, f32)| if channel == 0 { pair.0 } else { pair.1 };
        for (label, output) in [("dry", &dry), ("wet", &wet)] {
            let first = output.iter().position(|&pair| sample(pair).abs() > 1e-6);
            assert_eq!(first, Some(onset), "{label}, channel {channel}");
        }

        let mut compression_difference = 0.0_f32;
        for frame in 0..dry.len() {
            let expected_dry = frame.checked_sub(DELAY).map_or(0.0, |n| sample(input(n)));
            let actual_dry = sample(dry[frame]);
            let actual_wet = sample(wet[frame]);
            let midpoint = (actual_dry + actual_wet) * 0.5;
            assert!(
                (actual_dry - expected_dry).abs() <= TOLERANCE,
                "dry channel {channel}, frame {frame}: {actual_dry} vs {expected_dry}"
            );
            assert!(
                (sample(half[frame]) - midpoint).abs() <= TOLERANCE,
                "half mix channel {channel}, frame {frame}: {} vs {midpoint}",
                sample(half[frame])
            );
            compression_difference = compression_difference.max((actual_dry - actual_wet).abs());
        }
        assert!(
            compression_difference > 0.1,
            "channel {channel}: compression changed the signal by only {compression_difference}"
        );

        let mut dry_energy = 0.0_f32;
        let mut wet_energy = 0.0_f32;
        let mut cross_product = 0.0_f32;
        for frame in onset + TRANSIENT - 1_024..onset + TRANSIENT {
            let dry_sample = sample(dry[frame]);
            let wet_sample = sample(wet[frame]);
            dry_energy += dry_sample * dry_sample;
            wet_energy += wet_sample * wet_sample;
            cross_product += dry_sample * wet_sample;
        }
        assert!(
            dry_energy > 1.0,
            "channel {channel}: insufficient dry signal"
        );
        assert!(
            wet_energy > dry_energy * 0.001 && wet_energy < dry_energy * 0.81,
            "channel {channel}: expected sustained attenuation, dry energy {dry_energy}, wet energy {wet_energy}"
        );
        assert!(
            cross_product > 0.8 * (dry_energy * wet_energy).sqrt(),
            "channel {channel}: wet signal must positively correlate with aligned dry"
        );
    }
}

#[test]
fn wet_lookahead_preserves_stereo_channel_identity() {
    for active_channel in 0..2 {
        let wet = render(1.0, |frame| {
            let (left, right) = input(frame);
            if active_channel == 0 {
                (left, 0.0)
            } else {
                (0.0, right)
            }
        });

        let mut active_peak = 0.0_f32;
        for (left, right) in wet {
            let (active, inactive) = if active_channel == 0 {
                (left, right)
            } else {
                (right, left)
            };
            assert!(
                inactive.abs() <= TOLERANCE,
                "inactive channel {active_channel}"
            );
            active_peak = active_peak.max(active.abs());
        }
        assert!(
            active_peak > 0.01,
            "active channel {active_channel} is silent"
        );
    }
}
