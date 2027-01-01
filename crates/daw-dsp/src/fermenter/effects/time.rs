//! Stereo delay, chorus, phaser, and width processors.

use crate::primitives::flush_denormal;

/// Longest distance the delay tap may travel per sample, in samples of delay
/// per sample of audio (issue #4648). A tap moving Δ samples/sample plays the
/// buffer at rate 1 − Δ, so 0.5 keeps a time change inside a pitch bend of
/// [0.5, 1.5] — at most an octave down on lengthening, a fifth up on
/// shortening, never a freeze or a reversal. Past about an octave a sweep
/// stops reading as tape and starts reading as a defect. Being a
/// samples-per-sample bound, the ceiling is pitch rather than wall-clock: a
/// glide takes as long as the distance needs, and the same move takes the
/// same seconds at every sample rate.
///
/// Deliberately not the crate's one-pole smoother (`SmoothedParam`, the
/// voice's portamento): its first step is proportional to the remaining
/// distance, and for a read position the step *is* the playback rate, so
/// gliding 200→800 ms at a 30 ms time constant would move the tap ~126
/// samples on the first sample — playback rate ≈ −125, a violent reverse
/// sweep — while capping that first step at 0.5 would need a multi-second
/// time constant. A crossfade between the old and new taps was the
/// alternative; it buys click-freedom without the bend, at two taps and an
/// equal-power ramp per channel, where tape-echo convention is to bend.
const MAX_TAP_SLEW: f32 = 0.5;

/// Stereo ping-pong delay effect.
pub struct StereoDelay {
    buffer_l: Vec<f32>,
    buffer_r: Vec<f32>,
    write_pos: usize,
    sample_rate: f32,
    /// Effective delay length the taps read, glided toward the block's
    /// target at `MAX_TAP_SLEW` (issue #4648). Feeds `read_interp`, whose
    /// fractional interpolation covers the sub-sample remainder, so the
    /// glide and the fractional read compose instead of each smoothing a
    /// different part of the same jump.
    current_delay_samples: f32,
    /// The glide starts from the first target it is handed, not from the
    /// zero seed: `new()` does not know the opening time, and sweeping up
    /// from 0 would postpone the first echo by the whole ramp.
    glide_seeded: bool,
}

impl StereoDelay {
    pub fn new(sample_rate: f32) -> Self {
        // Max 2 seconds at the given sample rate
        let max_samples = (sample_rate * 2.0) as usize;
        Self {
            buffer_l: vec![0.0; max_samples],
            buffer_r: vec![0.0; max_samples],
            write_pos: 0,
            sample_rate,
            current_delay_samples: 0.0,
            glide_seeded: false,
        }
    }

    /// Longest interval before buffered energy can reappear; not the total decay time.
    pub fn max_tail_gap_samples(&self, time_ms: f32) -> u64 {
        let target = time_ms.clamp(10.0, 2000.0) * 0.001 * self.sample_rate;
        // While a time change is still gliding, the tap reads lengths between
        // the old setting and this one, so the longer of the two governs.
        let delay_samples = target.max(self.current_delay_samples);
        delay_samples.ceil() as u64 + 1
    }

    /// Read from a delay buffer with linear interpolation for fractional delay.
    #[inline]
    fn read_interp(buffer: &[f32], write_pos: usize, delay_samples: f32) -> f32 {
        let len = buffer.len();
        let idx_f = delay_samples;
        let idx_i = idx_f as usize;
        let frac = idx_f - idx_i as f32;

        let i0 = (write_pos + len - idx_i) % len;
        let i1 = (write_pos + len - idx_i - 1) % len;

        buffer[i0] * (1.0 - frac) + buffer[i1] * frac
    }

    /// Process a stereo block with ping-pong delay.
    /// `time_ms`: 10-2000, `feedback`: 0-0.95, `mix`: 0-1.
    pub fn process_block(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        time_ms: f32,
        feedback: f32,
        mix: f32,
    ) {
        let time_ms = time_ms.clamp(10.0, 2000.0);
        let feedback = feedback.clamp(0.0, 0.95);
        let mix = mix.clamp(0.0, 1.0);
        let max_delay = self.buffer_l.len() as f32 - 1.0;
        let target_delay = (time_ms * 0.001 * self.sample_rate).min(max_delay).max(1.0);
        if !self.glide_seeded {
            self.current_delay_samples = target_delay;
            self.glide_seeded = true;
        }
        let dry = 1.0 - mix;

        let block_size = left.len().min(right.len());
        for i in 0..block_size {
            // Glide the effective length toward the target (law: MAX_TAP_SLEW).
            // The remaining distance is always a difference of two clamped
            // lengths, so the gliding length stays inside [1, max_delay].
            let remaining = target_delay - self.current_delay_samples;
            self.current_delay_samples = if remaining.abs() <= MAX_TAP_SLEW {
                // Snap the sub-slew remainder: a ≤0.5-sample move is one more
                // bounded step, and settling exactly prevents an endless
                // sub-sample dither.
                target_delay
            } else {
                self.current_delay_samples + remaining.signum() * MAX_TAP_SLEW
            };

            let dl = Self::read_interp(&self.buffer_l, self.write_pos, self.current_delay_samples);
            let dr = Self::read_interp(&self.buffer_r, self.write_pos, self.current_delay_samples);

            // Ping-pong: left input feeds right delay, right input feeds left delay
            self.buffer_l[self.write_pos] = left[i] + dr * feedback;
            self.buffer_r[self.write_pos] = right[i] + dl * feedback;

            left[i] = left[i] * dry + dl * mix;
            right[i] = right[i] * dry + dr * mix;

            self.write_pos = (self.write_pos + 1) % self.buffer_l.len();
        }
    }
}

/// Stereo chorus effect with modulated delay lines.
pub struct StereoChorus {
    buffer_l: Vec<f32>,
    buffer_r: Vec<f32>,
    write_pos: usize,
    lfo_phase_l: f32,
    lfo_phase_r: f32,
    sample_rate: f32,
}

impl StereoChorus {
    pub fn new(sample_rate: f32) -> Self {
        // Need enough buffer for max modulated delay: ~20ms
        let buf_size = (sample_rate * 0.05) as usize; // 50ms safety margin
        Self {
            buffer_l: vec![0.0; buf_size],
            buffer_r: vec![0.0; buf_size],
            write_pos: 0,
            lfo_phase_l: 0.0,
            lfo_phase_r: 0.25, // 90-degree offset for stereo
            sample_rate,
        }
    }

    /// Longest interval before buffered energy can reappear; not the total decay time.
    pub fn max_tail_gap_samples(&self) -> u64 {
        self.buffer_l.len() as u64
    }

    /// Advance free-running modulation and the empty delay line without rendering audio.
    pub fn advance_silence(&mut self, frames: usize, rate: f32) {
        let phase_inc = rate.clamp(0.1, 5.0) / self.sample_rate;
        for _ in 0..frames {
            self.buffer_l[self.write_pos] = 0.0;
            self.buffer_r[self.write_pos] = 0.0;
            self.lfo_phase_l = (self.lfo_phase_l + phase_inc) % 1.0;
            self.lfo_phase_r = (self.lfo_phase_r + phase_inc) % 1.0;
            self.write_pos = (self.write_pos + 1) % self.buffer_l.len();
        }
    }

    /// Read from buffer with linear interpolation.
    #[inline]
    fn read_interp(buffer: &[f32], write_pos: usize, delay_samples: f32) -> f32 {
        let len = buffer.len();
        let idx_f = delay_samples;
        let idx_i = idx_f as usize;
        let frac = idx_f - idx_i as f32;

        let i0 = (write_pos + len - idx_i) % len;
        let i1 = (write_pos + len - idx_i - 1) % len;

        buffer[i0] * (1.0 - frac) + buffer[i1] * frac
    }

    /// Process stereo block.
    /// `rate`: 0.1-5 Hz, `depth`: 0-1, `mix`: 0-1.
    pub fn process_block(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        rate: f32,
        depth: f32,
        mix: f32,
    ) {
        let rate = rate.clamp(0.1, 5.0);
        let depth = depth.clamp(0.0, 1.0);
        let mix = mix.clamp(0.0, 1.0);
        let dry = 1.0 - mix;

        // Base delay: 10ms, modulation range: up to 5ms
        let base_delay_samples = 0.010 * self.sample_rate;
        let mod_depth_samples = 0.005 * self.sample_rate * depth;
        let phase_inc = rate / self.sample_rate;
        let max_delay = self.buffer_l.len() as f32 - 2.0;

        let block_size = left.len().min(right.len());
        for i in 0..block_size {
            // LFO values (sine)
            let lfo_l = (self.lfo_phase_l * std::f32::consts::TAU).sin();
            let lfo_r = (self.lfo_phase_r * std::f32::consts::TAU).sin();

            // Modulated delay times
            let delay_l = (base_delay_samples + lfo_l * mod_depth_samples).clamp(1.0, max_delay);
            let delay_r = (base_delay_samples + lfo_r * mod_depth_samples).clamp(1.0, max_delay);

            // Write dry signal into delay buffer
            self.buffer_l[self.write_pos] = left[i];
            self.buffer_r[self.write_pos] = right[i];

            // Read modulated delay
            let wet_l = Self::read_interp(&self.buffer_l, self.write_pos, delay_l);
            let wet_r = Self::read_interp(&self.buffer_r, self.write_pos, delay_r);

            left[i] = left[i] * dry + wet_l * mix;
            right[i] = right[i] * dry + wet_r * mix;

            // Advance LFO phases
            self.lfo_phase_l += phase_inc;
            if self.lfo_phase_l >= 1.0 {
                self.lfo_phase_l -= 1.0;
            }
            self.lfo_phase_r += phase_inc;
            if self.lfo_phase_r >= 1.0 {
                self.lfo_phase_r -= 1.0;
            }

            self.write_pos = (self.write_pos + 1) % self.buffer_l.len();
        }
    }
}

/// 4-stage allpass phaser with swept notch frequencies.
pub struct StereoPhaser {
    allpass_l: [f32; 4], // allpass states for left
    allpass_r: [f32; 4], // allpass states for right
    lfo_phase: f32,
    sample_rate: f32,
}

impl StereoPhaser {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            allpass_l: [0.0; 4],
            allpass_r: [0.0; 4],
            lfo_phase: 0.0,
            sample_rate,
        }
    }

    pub fn process_block(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        rate: f32,  // LFO rate 0.1-5 Hz
        depth: f32, // 0-1
        mix: f32,   // 0-1 wet/dry
    ) {
        for i in 0..left.len() {
            // LFO sweeps the allpass frequency
            self.lfo_phase += rate / self.sample_rate;
            if self.lfo_phase >= 1.0 {
                self.lfo_phase -= 1.0;
            }
            let lfo = (self.lfo_phase * core::f32::consts::TAU).sin();

            // Map LFO to allpass coefficient range
            // Sweep between ~200Hz and ~4000Hz
            let min_freq = 200.0 + (1.0 - depth) * 800.0;
            let max_freq = 2000.0 + depth * 6000.0;
            let freq = min_freq + (lfo + 1.0) * 0.5 * (max_freq - min_freq);
            let coeff = (core::f32::consts::PI * freq / self.sample_rate).tan();
            let a1 = (coeff - 1.0) / (coeff + 1.0);

            // Process left channel through 4 allpass stages
            let dry_l = left[i];
            let mut wet_l = left[i];
            for s in 0..4 {
                let y = a1 * wet_l + self.allpass_l[s];
                self.allpass_l[s] = flush_denormal(wet_l - a1 * y);
                wet_l = y;
            }
            left[i] = dry_l * (1.0 - mix) + wet_l * mix;

            // Process right channel (slightly offset LFO for stereo)
            let dry_r = right[i];
            let mut wet_r = right[i];
            let lfo_r = ((self.lfo_phase + 0.25) * core::f32::consts::TAU).sin();
            let freq_r = min_freq + (lfo_r + 1.0) * 0.5 * (max_freq - min_freq);
            let coeff_r = (core::f32::consts::PI * freq_r / self.sample_rate).tan();
            let a1_r = (coeff_r - 1.0) / (coeff_r + 1.0);
            for s in 0..4 {
                let y = a1_r * wet_r + self.allpass_r[s];
                self.allpass_r[s] = flush_denormal(wet_r - a1_r * y);
                wet_r = y;
            }
            right[i] = dry_r * (1.0 - mix) + wet_r * mix;
        }
    }

    /// Apply the same zero-input recurrence as continuous rendering without output buffers.
    pub fn advance_silence(&mut self, frames: usize, rate: f32, depth: f32) {
        for _ in 0..frames {
            self.lfo_phase = (self.lfo_phase + rate / self.sample_rate) % 1.0;
            let lfo = (self.lfo_phase * core::f32::consts::TAU).sin();
            let min_freq = 200.0 + (1.0 - depth) * 800.0;
            let max_freq = 2000.0 + depth * 6000.0;
            let freq = min_freq + (lfo + 1.0) * 0.5 * (max_freq - min_freq);
            let coeff = (core::f32::consts::PI * freq / self.sample_rate).tan();
            let a1 = (coeff - 1.0) / (coeff + 1.0);
            let mut wet_l = 0.0;
            for state in &mut self.allpass_l {
                let output = a1 * wet_l + *state;
                *state = flush_denormal(wet_l - a1 * output);
                wet_l = output;
            }

            let lfo_r = ((self.lfo_phase + 0.25) * core::f32::consts::TAU).sin();
            let freq_r = min_freq + (lfo_r + 1.0) * 0.5 * (max_freq - min_freq);
            let coeff_r = (core::f32::consts::PI * freq_r / self.sample_rate).tan();
            let a1_r = (coeff_r - 1.0) / (coeff_r + 1.0);
            let mut wet_r = 0.0;
            for state in &mut self.allpass_r {
                let output = a1_r * wet_r + *state;
                *state = flush_denormal(wet_r - a1_r * output);
                wet_r = output;
            }
        }
    }
}

/// Stereo width processor using Mid/Side encoding.
pub struct StereoWidth;

impl StereoWidth {
    /// Process a block. width: 0=mono, 1=unchanged, 2=extra wide
    pub fn process_block(left: &mut [f32], right: &mut [f32], width: f32) {
        if (width - 1.0).abs() < 0.001 {
            return;
        } // unity = no-op
        let w = width.clamp(0.0, 2.0);
        for i in 0..left.len() {
            let mid = (left[i] + right[i]) * 0.5;
            let side = (left[i] - right[i]) * 0.5;
            left[i] = mid + side * w;
            right[i] = mid - side * w;
        }
    }
}
