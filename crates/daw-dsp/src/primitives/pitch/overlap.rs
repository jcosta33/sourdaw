//! YIN pitch tracking algorithm.
//! Based on de Cheveigné & Kawahara (2002) "YIN, a fundamental frequency estimator for speech and music."

use super::pipeline::{finish_yin, normalize_cmnd, YinProfile};
use crate::primitives::fft::{build_twiddle_tables, fft_with_tables, generate_bit_reverse_indices};

#[derive(Clone, Copy)]
pub struct YinConfig {
    pub sample_rate: f32,
    pub frame_size: usize,
    pub f0_min: f32,
    pub f0_max: f32,
    pub cmnd_threshold: f32,
}

impl Default for YinConfig {
    fn default() -> Self {
        Self {
            sample_rate: 44100.0,
            frame_size: 2048,
            f0_min: 50.0,
            f0_max: 1000.0,
            cmnd_threshold: 0.15,
        }
    }
}

pub struct YinResult {
    pub f0_hz: Option<f32>,
    pub periodicity: f32,
    pub tau: Option<f32>,
}

pub fn yin_frame(
    x: &[f32],
    cfg: &YinConfig,
    work_buffer_d: &mut [f32],
    work_buffer_cmnd: &mut [f32],
) -> YinResult {
    let n = cfg.frame_size.min(x.len());
    let tau_min = (cfg.sample_rate / cfg.f0_max).floor() as usize;
    let tau_max = (cfg.sample_rate / cfg.f0_min).ceil() as usize;
    let tau_max = tau_max.min(n - 1);

    if n <= tau_max {
        return YinResult {
            f0_hz: None,
            periodicity: 0.0,
            tau: None,
        };
    }

    // 1) Difference function
    for tau in 1..=tau_max {
        let mut sum = 0.0;
        for t in 0..(n - tau) {
            let diff = x[t] - x[t + tau];
            sum += diff * diff;
        }
        work_buffer_d[tau] = sum;
    }

    // Overlap callers retain their required caller-owned scratch extent.
    normalize_cmnd(
        &work_buffer_d[..=tau_max],
        &mut work_buffer_cmnd[..=tau_max],
        tau_max,
    );
    finish_yin(
        work_buffer_cmnd,
        cfg.sample_rate,
        tau_min,
        tau_max,
        YinProfile::FirstThreshold {
            threshold: cfg.cmnd_threshold,
        },
    )
}

/// Preallocated FFT workspace and lookup tables for [`yin_frame_fft`].
pub struct OverlapYinScratch {
    fft_size: usize,
    fft_re: Vec<f32>,
    fft_im: Vec<f32>,
    bit_reverse: Vec<usize>,
    twiddle_cos: Vec<f32>,
    twiddle_sin: Vec<f32>,
}

impl OverlapYinScratch {
    pub fn new(frame_size: usize, max_tau: usize) -> Self {
        let fft_size = (frame_size + max_tau).max(2).next_power_of_two();
        let bit_reverse = generate_bit_reverse_indices(fft_size);
        let (twiddle_cos, twiddle_sin) = build_twiddle_tables(fft_size);
        Self {
            fft_size,
            fft_re: vec![0.0; fft_size],
            fft_im: vec![0.0; fft_size],
            bit_reverse,
            twiddle_cos,
            twiddle_sin,
        }
    }
}

/// FFT-accelerated shrinking-overlap YIN difference + CMNDF.
///
/// Computes `d(tau) = sum_{t=0}^{n - 1 - tau} (x[t] - x[t + tau])^2` in
/// `O(M log M)` via linear autocorrelation (`M >= n + tau_max`) and
/// `f64` incremental prefix/suffix energy subtraction, matching [`yin_frame`]
/// without allocating on the audio thread.
pub fn yin_frame_fft(
    x: &[f32],
    cfg: &YinConfig,
    work_buffer_d: &mut [f32],
    work_buffer_cmnd: &mut [f32],
    scratch: &mut OverlapYinScratch,
) -> YinResult {
    let n = cfg.frame_size.min(x.len());
    let tau_min = (cfg.sample_rate / cfg.f0_max).floor() as usize;
    let tau_max = (cfg.sample_rate / cfg.f0_min).ceil() as usize;
    let tau_max = tau_max.min(n.saturating_sub(1));

    if n < 2 || tau_max == 0 || n <= tau_max {
        return YinResult {
            f0_hz: None,
            periodicity: 0.0,
            tau: None,
        };
    }

    if scratch.fft_size < n + tau_max {
        return yin_frame(x, cfg, work_buffer_d, work_buffer_cmnd);
    }

    let mean = x[..n].iter().map(|&s| s as f64).sum::<f64>() / n as f64;
    let mut total_energy = 0.0_f64;
    for (dst, &sample) in scratch.fft_re[..n].iter_mut().zip(&x[..n]) {
        let centered = sample as f64 - mean;
        *dst = centered as f32;
        total_energy += centered * centered;
    }
    if total_energy <= (n as f64) * mean * mean * 1e-24 {
        work_buffer_d[1..=tau_max].fill(0.0);
        work_buffer_cmnd[..=tau_max].fill(1.0);
        return YinResult {
            f0_hz: None,
            periodicity: 0.0,
            tau: None,
        };
    }
    scratch.fft_re[n..].fill(0.0);
    scratch.fft_im.fill(0.0);

    fft_with_tables(
        &mut scratch.fft_re,
        &mut scratch.fft_im,
        &scratch.bit_reverse,
        &scratch.twiddle_cos,
        &scratch.twiddle_sin,
        false,
    );

    for (re, im) in scratch.fft_re.iter_mut().zip(scratch.fft_im.iter_mut()) {
        *re = *re * *re + *im * *im;
        *im = 0.0;
    }

    fft_with_tables(
        &mut scratch.fft_re,
        &mut scratch.fft_im,
        &scratch.bit_reverse,
        &scratch.twiddle_cos,
        &scratch.twiddle_sin,
        true,
    );

    let mut e_left = total_energy;
    let mut e_right = total_energy;
    for tau in 1..=tau_max {
        let left_drop = x[n - tau] as f64 - mean;
        let right_drop = x[tau - 1] as f64 - mean;
        e_left -= left_drop * left_drop;
        e_right -= right_drop * right_drop;
        work_buffer_d[tau] = (e_left + e_right - 2.0 * scratch.fft_re[tau] as f64).max(0.0) as f32;
    }

    normalize_cmnd(
        &work_buffer_d[..=tau_max],
        &mut work_buffer_cmnd[..=tau_max],
        tau_max,
    );
    finish_yin(
        work_buffer_cmnd,
        cfg.sample_rate,
        tau_min,
        tau_max,
        YinProfile::FirstThreshold {
            threshold: cfg.cmnd_threshold,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn assert_yin_matches_direct(input: &[f32], cfg: &YinConfig, scratch: &mut OverlapYinScratch) {
        let mut d_direct = vec![0.0_f32; cfg.frame_size];
        let mut cmnd_direct = vec![0.0_f32; cfg.frame_size];
        let mut d_fft = vec![0.0_f32; cfg.frame_size];
        let mut cmnd_fft = vec![0.0_f32; cfg.frame_size];

        let expected = yin_frame(input, cfg, &mut d_direct, &mut cmnd_direct);
        let actual = yin_frame_fft(input, cfg, &mut d_fft, &mut cmnd_fft, scratch);

        assert_eq!(
            actual.f0_hz.is_some(),
            expected.f0_hz.is_some(),
            "voicing mismatch at sr={}",
            cfg.sample_rate
        );
        if let (Some(a), Some(e)) = (actual.f0_hz, expected.f0_hz) {
            assert!(
                (a - e).abs() < 0.1,
                "f0 mismatch at sr={}: fft={a} vs direct={e}",
                cfg.sample_rate
            );
        }
        assert!(
            (actual.periodicity - expected.periodicity).abs() < 1e-3,
            "periodicity mismatch at sr={}: fft={} vs direct={}",
            cfg.sample_rate,
            actual.periodicity,
            expected.periodicity
        );
    }

    #[test]
    fn fft_overlap_yin_matches_direct_across_rates_and_edge_cases() {
        for sample_rate in [44_100.0_f32, 48_000.0, 96_000.0] {
            let cfg = YinConfig {
                sample_rate,
                ..YinConfig::default()
            };
            let tau_max = ((sample_rate / cfg.f0_min).ceil() as usize).min(cfg.frame_size - 1);
            let mut scratch = OverlapYinScratch::new(cfg.frame_size, tau_max);

            for freq in [50.0_f32, 220.0, 440.0, 900.0] {
                let pure: Vec<f32> = (0..cfg.frame_size)
                    .map(|i| (TAU * freq * i as f32 / sample_rate).sin() * 0.5)
                    .collect();
                assert_yin_matches_direct(&pure, &cfg, &mut scratch);

                let dc_biased: Vec<f32> = (0..cfg.frame_size)
                    .map(|i| (TAU * freq * i as f32 / sample_rate).sin() * 0.3 + 0.5)
                    .collect();
                assert_yin_matches_direct(&dc_biased, &cfg, &mut scratch);

                let mut seed = 0xA5A5_1234_u32;
                let harmonic_noisy: Vec<f32> = (0..cfg.frame_size)
                    .map(|i| {
                        seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                        let noise = ((seed >> 8) as f32 / 16_777_216.0 - 0.5) * 0.02;
                        let h1 = (TAU * freq * i as f32 / sample_rate).sin() * 0.45;
                        let h2 = (TAU * freq * 2.0 * i as f32 / sample_rate).sin() * 0.2;
                        h1 + h2 + noise
                    })
                    .collect();
                assert_yin_matches_direct(&harmonic_noisy, &cfg, &mut scratch);
            }

            let silence = vec![0.0_f32; cfg.frame_size];
            let mut d = vec![0.0_f32; cfg.frame_size];
            let mut cmnd = vec![0.0_f32; cfg.frame_size];
            let silent_res = yin_frame_fft(&silence, &cfg, &mut d, &mut cmnd, &mut scratch);
            assert!(silent_res.f0_hz.is_none());
            assert_eq!(silent_res.periodicity, 0.0);

            let dc = vec![0.25_f32; cfg.frame_size];
            let dc_res = yin_frame_fft(&dc, &cfg, &mut d, &mut cmnd, &mut scratch);
            assert!(
                dc_res.f0_hz.is_none(),
                "pure DC at sr={sample_rate} falsely triggered f0={:?}",
                dc_res.f0_hz
            );
            assert_eq!(dc_res.periodicity, 0.0);

            for short in [&[][..], &[0.5][..]] {
                let short_res = yin_frame_fft(short, &cfg, &mut d, &mut cmnd, &mut scratch);
                assert!(short_res.f0_hz.is_none());
                assert_eq!(short_res.periodicity, 0.0);
            }
        }
    }
}
