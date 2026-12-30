//! Native Proof output after an enabled exciter receives silence.

use super::*;
use crate::scheduler::devices::effects::proof::ProofBody;

const BURST_FRAMES: usize = 4096;
const SILENCE_FRAMES: usize = 8192;
const SETTLED_FRAMES: usize = 1024;
const SILENCE_LIMIT: f32 = 0.0001;

#[derive(Debug)]
struct Levels {
    peak: f32,
    rms: f32,
    dc: f32,
}

fn levels(samples: &[f32]) -> Levels {
    let peak = proof_peak(samples);
    let count = samples.len() as f64;
    let energy: f64 = samples
        .iter()
        .map(|sample| f64::from(*sample).powi(2))
        .sum();
    let sum: f64 = samples.iter().map(|sample| f64::from(*sample)).sum();
    Levels {
        peak,
        rms: (energy / count).sqrt() as f32,
        dc: (sum / count) as f32,
    }
}

fn exciter_body(saturation_type: f32, bypass: bool) -> Box<ProofBody> {
    proof_body(&[
        ("eq_bypass", 1.0),
        ("dyneq_bypass", 1.0),
        ("dyn_bypass", 1.0),
        ("img_bypass", 1.0),
        ("lim_bypass", 1.0),
        ("dither_mode", 0.0),
        ("exc_bypass", if bypass { 1.0 } else { 0.0 }),
        ("exc_band1_type", saturation_type),
        ("exc_band1_drive", 0.5),
        ("exc_band1_blend", 1.0),
        ("exc_band1_enabled", 1.0),
    ])
}

fn render_stereo(
    body: &mut ProofBody,
    mut left: Vec<f32>,
    mut right: Vec<f32>,
) -> (Vec<f32>, Vec<f32>) {
    body.process(&mut left, &mut right);
    (left, right)
}

fn settled_levels(channels: &(Vec<f32>, Vec<f32>)) -> [Levels; 2] {
    let tail = |samples: &[f32]| levels(&samples[samples.len() - SETTLED_FRAMES..]);
    [tail(&channels.0), tail(&channels.1)]
}

#[test]
fn tape_and_warm_exciter_settle_to_silence_at_native_output() {
    let mut results = Vec::new();
    let mut mode_bursts = Vec::new();
    for (name, saturation_type) in [("Tape", 0.0), ("Warm", 3.0)] {
        let silence = vec![0.0; SILENCE_FRAMES];
        let mut bypassed = exciter_body(saturation_type, true);
        let bypass_silence = render_stereo(&mut bypassed, silence.clone(), silence.clone());
        for channel in [&bypass_silence.0, &bypass_silence.1] {
            assert!(
                proof_peak(channel) < SILENCE_LIMIT,
                "{name} bypass produces noise"
            );
        }

        let mut active = exciter_body(saturation_type, false);
        let zero = render_stereo(&mut active, silence.clone(), silence);

        let mut left = proof_burst_material(BURST_FRAMES);
        let mut right: Vec<f32> = left.iter().map(|sample| -0.6 * sample).collect();
        left.resize(BURST_FRAMES + SILENCE_FRAMES, 0.0);
        right.resize(BURST_FRAMES + SILENCE_FRAMES, 0.0);
        let mut bypassed = exciter_body(saturation_type, true);
        let dry = render_stereo(&mut bypassed, left.clone(), right.clone());
        let mut disabled = exciter_body(saturation_type, false);
        disabled.set_param("exc_band1_enabled", 0.0);
        let disabled = render_stereo(&mut disabled, left.clone(), right.clone());
        let mut active = exciter_body(saturation_type, false);
        let burst = render_stereo(&mut active, left, right);
        let difference = burst.0[..BURST_FRAMES]
            .iter()
            .zip(&dry.0[..BURST_FRAMES])
            .map(|(wet, dry)| (wet - dry).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            difference > 0.001,
            "{name} exciter did not change the burst"
        );
        let band_difference = burst.0[..BURST_FRAMES]
            .iter()
            .zip(&disabled.0[..BURST_FRAMES])
            .map(|(enabled, disabled)| (enabled - disabled).abs())
            .fold(0.0_f32, f32::max);
        assert!(
            band_difference > 0.001,
            "{name} band did not change the burst"
        );
        mode_bursts.push(burst.0[..BURST_FRAMES].to_vec());
        let burst_levels = [
            levels(&burst.0[..BURST_FRAMES]),
            levels(&burst.1[..BURST_FRAMES]),
        ];
        results.push((
            name,
            settled_levels(&zero),
            settled_levels(&burst),
            burst_levels,
        ));
    }

    let mode_difference = mode_bursts[0]
        .iter()
        .zip(&mode_bursts[1])
        .map(|(tape, warm)| (tape - warm).abs())
        .fold(0.0_f32, f32::max);
    assert!(
        mode_difference > 0.001,
        "Tape and Warm must produce distinct burst responses, difference {mode_difference}"
    );

    for (_, zero, tail, _) in &results {
        for measured in zero.iter().chain(tail.iter()) {
            assert!(
                measured.peak < SILENCE_LIMIT
                    && measured.rms < SILENCE_LIMIT
                    && measured.dc.abs() < SILENCE_LIMIT,
                "expected silence after {SILENCE_FRAMES} frames at {PROOF_RATE} Hz; \
                 final {SETTLED_FRAMES} frames, zero, tail and burst levels {results:?}"
            );
        }
    }
}
