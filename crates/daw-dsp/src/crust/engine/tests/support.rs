use crate::crust::engine::CrustEngine;
use crate::proof::true_peak::TruePeakUpsampler;

pub(super) const SAMPLE_RATE: f32 = 48_000.0;

/// Reconstructed inter-sample peak of a rendered stereo buffer, in linear
/// units — the same BS.1770-4 measurement the limiter enforces against, so
/// a ceiling assertion here is a claim about dBTP and not about samples.
pub(super) fn true_peak_of(left: &[f32], right: &[f32]) -> f32 {
    let mut upsampler_left = TruePeakUpsampler::new();
    let mut upsampler_right = TruePeakUpsampler::new();
    let mut peak = 0.0_f32;
    for (l, r) in left.iter().zip(right.iter()) {
        let reconstructed = upsampler_left
            .push_max_abs(*l)
            .max(upsampler_right.push_max_abs(*r))
            .max(l.abs())
            .max(r.abs());
        peak = peak.max(reconstructed);
    }
    peak
}

pub(super) fn db(linear: f32) -> f32 {
    20.0 * linear.max(1e-9).log10()
}

/// Programme that clips hard without a limiter.
///
/// Deliberately two regimes, because they fail differently. The second half
/// is sustained material well over the ceiling, where the required gain
/// barely moves — that half is satisfied by almost any gain computer. The
/// first half is a *quiet* bed with isolated bursts, where the required gain
/// sits at unity between bursts and has to arrive exactly when each burst
/// leaves the delay line. A look-ahead window that is misaligned by even a
/// few samples passes the burst through at full level here, and passes the
/// sustained half regardless — which is why the sustained half alone is not
/// a test of the ceiling.
pub(super) fn overdriven_programme(frames: usize) -> (Vec<f32>, Vec<f32>) {
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    let sparse = frames / 2;
    for n in 0..frames {
        let phase = 2.0 * std::f32::consts::PI * 220.0 * n as f32 / SAMPLE_RATE;
        if n < sparse {
            let bed = 0.04 * phase.sin();
            let burst = if n % 2_400 < 12 { 3.0 } else { 0.0 };
            left.push(bed + burst);
            right.push(0.03 * (phase * 1.5).sin() - burst);
            continue;
        }
        let tone = 2.0 * phase.sin();
        let transient = if n % 4_800 < 24 { 3.5 } else { 0.0 };
        left.push(tone + transient);
        // A different partial on the right so channel linking has two
        // genuinely different detector signals to reconcile.
        right.push(1.8 * (phase * 1.5).sin() - transient);
    }
    (left, right)
}

pub(super) fn render(
    engine: &mut CrustEngine,
    left: &[f32],
    right: &[f32],
) -> (Vec<f32>, Vec<f32>) {
    let mut out_left = left.to_vec();
    let mut out_right = right.to_vec();
    for start in (0..out_left.len()).step_by(512) {
        let end = (start + 512).min(out_left.len());
        engine.process_block(&mut out_left[start..end], &mut out_right[start..end]);
    }
    (out_left, out_right)
}
