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

fn render(mix: f32) -> Vec<(f32, f32)> {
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
            (left[n], right[n]) = input(start + n);
        }
        engine.process_block(&mut left[..count], &mut right[..count]);
        output.extend((0..count).map(|n| (left[n], right[n])));
    }
    output
}

#[test]
fn parallel_mix_blends_sample_aligned_dry_and_compressed_stereo_with_lookahead() {
    let dry = render(0.0);
    let half = render(0.5);
    let wet = render(1.0);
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
    }
}
