//! Radix-2 Cooley-Tukey FFT with precomputed bit-reversal and twiddle tables.

use std::f32::consts::PI;

/// Builds `(cos, sin)` twiddle tables of length `fft_size / 2` for `angle = 2 * PI * k / N`.
pub(crate) fn build_twiddle_tables(fft_size: usize) -> (Vec<f32>, Vec<f32>) {
    let half_n = fft_size / 2;
    let mut twiddle_cos = Vec::with_capacity(half_n);
    let mut twiddle_sin = Vec::with_capacity(half_n);
    for k in 0..half_n {
        let angle = 2.0 * PI * k as f32 / fft_size as f32;
        twiddle_cos.push(angle.cos());
        twiddle_sin.push(angle.sin());
    }
    (twiddle_cos, twiddle_sin)
}

/// Generates bit-reversed index permutations for a power-of-two FFT size.
pub(crate) fn generate_bit_reverse_indices(size: usize) -> Vec<usize> {
    let bits = size.trailing_zeros() as usize;
    let mut indices = vec![0usize; size];

    for (index, slot) in indices.iter_mut().enumerate() {
        let mut value = index;
        let mut reversed = 0usize;

        for _ in 0..bits {
            reversed = (reversed << 1) | (value & 1);
            value >>= 1;
        }

        *slot = reversed;
    }

    indices
}

/// In-place radix-2 Cooley-Tukey FFT using precomputed bit-reversal and twiddle tables.
pub(crate) fn fft_with_tables(
    real: &mut [f32],
    imag: &mut [f32],
    bit_reverse: &[usize],
    twiddle_cos: &[f32],
    twiddle_sin: &[f32],
    inverse: bool,
) {
    let n = real.len();
    assert!(n.is_power_of_two());
    assert_eq!(imag.len(), n);
    assert_eq!(bit_reverse.len(), n);
    assert_eq!(twiddle_cos.len(), n / 2);
    assert_eq!(twiddle_sin.len(), n / 2);

    for (i, &j) in bit_reverse.iter().enumerate() {
        if i < j {
            real.swap(i, j);
            imag.swap(i, j);
        }
    }

    let sign = if inverse { 1.0_f32 } else { -1.0_f32 };
    let mut stage_size = 2;
    while stage_size <= n {
        let half = stage_size / 2;
        let stride = n / stage_size;

        for k in (0..n).step_by(stage_size) {
            for j in 0..half {
                let tw_idx = j * stride;
                let wr = twiddle_cos[tw_idx];
                let wi = sign * twiddle_sin[tw_idx];

                let idx1 = k + j;
                let idx2 = k + j + half;

                let tr = wr * real[idx2] - wi * imag[idx2];
                let ti = wr * imag[idx2] + wi * real[idx2];

                real[idx2] = real[idx1] - tr;
                imag[idx2] = imag[idx1] - ti;
                real[idx1] += tr;
                imag[idx1] += ti;
            }
        }
        stage_size <<= 1;
    }

    if inverse {
        let scale = 1.0 / n as f32;
        for (re, im) in real.iter_mut().zip(imag.iter_mut()) {
            *re *= scale;
            *im *= scale;
        }
    }
}
